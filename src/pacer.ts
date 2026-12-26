export interface OutboundPacerOptions {
  /** 每个目标（user:<id> / group:<id>）两次发送之间的最小间隔（毫秒，0 表示不限速） */
  minIntervalMs?: number
  /** 随机抖动比例（默认 0.2，即 ±20%） */
  jitterRatio?: number
  /** 全局每分钟最大发送次数（令牌桶，0 表示不限制） */
  globalRatePerMin?: number
  /** 单个目标等待队列最大深度（超出则拒绝以提供背压） */
  maxQueueDepth?: number
  /** 仅针对瞬时网络/发包超时的最大重试次数（默认 0，不重试风控/禁言/参数错误） */
  timeoutRetries?: number
  /** 超时重试指数退避基础延迟（毫秒） */
  retryBaseDelayMs?: number
  /** 可注入的时间函数（便于测试） */
  now?: () => number
  /** 可注入的延迟函数（便于测试） */
  sleep?: (ms: number) => Promise<void>
  /** 可注入的随机数函数（返回 [0, 1)，便于测试） */
  random?: () => number
}

interface TargetQueue {
  tail: Promise<void>
  depth: number
  lastSentAt: number
}

const DEFAULT_MAX_QUEUE_DEPTH = 64
const DEFAULT_JITTER_RATIO = 0.2
const DEFAULT_RETRY_BASE_DELAY_MS = 500

const TERMINAL_SEND_ERROR_RE =
  /风控|禁言|踢|封禁|冻结|安全|限制|权限|非法|无效|空消息|参数|敏感|违规|黑名单|muted|banned|frozen|kick|risk|spam|forbidden|unauthorized|invalid|empty|validation/i

const TRANSIENT_TIMEOUT_ERROR_RE =
  /timeout|timed out|etimedout|econnreset|econnrefused|epipe|ehostunreach|enetunreach|socket hang up|超时|网络异常|发送超时|packet timeout/i

export function isTransientTimeoutError(err: unknown): boolean {
  const message =
    err instanceof Error
      ? `${err.name} ${err.message}`
      : typeof err === "string"
        ? err
        : String(err)
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : ""
  const combined = `${code} ${message}`
  if (TERMINAL_SEND_ERROR_RE.test(combined)) return false
  return TRANSIENT_TIMEOUT_ERROR_RE.test(combined)
}

export class OutboundPacer {
  private queues = new Map<string, TargetQueue>()
  private tokens = 0
  private lastRefillAt = 0
  private now: () => number
  private sleep: (ms: number) => Promise<void>
  private random: () => number

  constructor(private options: OutboundPacerOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    this.random = options.random ?? Math.random
    this.lastRefillAt = this.now()
    const rate = this.globalRatePerMin
    this.tokens = Math.max(rate, 0)
  }

  updateOptions(options: Partial<OutboundPacerOptions>) {
    this.options = { ...this.options, ...options }
    if (options.globalRatePerMin !== undefined) {
      this.tokens = Math.max(options.globalRatePerMin, 0)
      this.lastRefillAt = this.now()
    }
  }

  get minIntervalMs(): number {
    return Math.max(0, Number(this.options.minIntervalMs ?? 0))
  }

  get jitterRatio(): number {
    const r = Number(this.options.jitterRatio ?? DEFAULT_JITTER_RATIO)
    return Number.isFinite(r) ? Math.max(0, Math.min(1, r)) : DEFAULT_JITTER_RATIO
  }

  get globalRatePerMin(): number {
    return Math.max(0, Number(this.options.globalRatePerMin ?? 0))
  }

  get maxQueueDepth(): number {
    const d = Number(this.options.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH)
    return Number.isFinite(d) && d > 0 ? Math.floor(d) : DEFAULT_MAX_QUEUE_DEPTH
  }

  get timeoutRetries(): number {
    const r = Number(this.options.timeoutRetries ?? 0)
    return Number.isFinite(r) && r > 0 ? Math.floor(r) : 0
  }

  get retryBaseDelayMs(): number {
    const d = Number(this.options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS)
    return Number.isFinite(d) && d > 0 ? d : DEFAULT_RETRY_BASE_DELAY_MS
  }

  getQueueDepth(targetKey: string): number {
    return this.queues.get(targetKey)?.depth ?? 0
  }

  private computeIntervalWithJitter(baseMs: number): number {
    if (baseMs <= 0) return 0
    const jitter = (this.random() * 2 - 1) * this.jitterRatio
    return Math.max(0, Math.round(baseMs * (1 + jitter)))
  }

  private async acquireGlobalToken(): Promise<void> {
    const rate = this.globalRatePerMin
    if (rate <= 0) return

    const refillPerMs = rate / 60_000
    for (;;) {
      const now = this.now()
      const elapsed = Math.max(0, now - this.lastRefillAt)
      if (elapsed > 0) {
        this.tokens = Math.min(rate, this.tokens + elapsed * refillPerMs)
        this.lastRefillAt = now
      }
      if (this.tokens >= 1) {
        this.tokens -= 1
        return
      }
      const waitMs = Math.max(1, Math.ceil((1 - this.tokens) / refillPerMs))
      await this.sleep(waitMs)
    }
  }

  private async executeWithRetry<T>(fn: () => Promise<T>): Promise<T> {
    const maxRetries = this.timeoutRetries
    let attempt = 0
    for (;;) {
      try {
        return await fn()
      } catch (err) {
        if (attempt >= maxRetries || !isTransientTimeoutError(err)) {
          throw err
        }
        attempt += 1
        const delayMs = this.retryBaseDelayMs * 2 ** (attempt - 1)
        await this.sleep(delayMs)
      }
    }
  }

  async schedule<T>(targetKey: string, fn: () => Promise<T>): Promise<T> {
    let queue = this.queues.get(targetKey)
    if (!queue) {
      queue = { tail: Promise.resolve(), depth: 0, lastSentAt: 0 }
      this.queues.set(targetKey, queue)
    }

    if (queue.depth >= this.maxQueueDepth) {
      const err = new Error(`发送队列已满 (${targetKey}, max=${this.maxQueueDepth})`)
      ;(err as Error & { code?: string }).code = "QUEUE_OVERFLOW"
      throw err
    }

    queue.depth += 1
    const run = async (): Promise<T> => {
      try {
        const minInterval = this.minIntervalMs
        if (minInterval > 0 && queue!.lastSentAt > 0) {
          const targetDelay = this.computeIntervalWithJitter(minInterval)
          const elapsed = this.now() - queue!.lastSentAt
          const waitMs = targetDelay - elapsed
          if (waitMs > 0) await this.sleep(waitMs)
        }
        await this.acquireGlobalToken()
        const result = await this.executeWithRetry(fn)
        queue!.lastSentAt = this.now()
        return result
      } finally {
        queue!.depth -= 1
        if (queue!.depth === 0 && this.queues.get(targetKey) === queue && this.minIntervalMs <= 0) {
          this.queues.delete(targetKey)
        }
      }
    }

    const resultPromise = queue.tail.then(run, run)
    queue.tail = resultPromise.then(
      () => undefined,
      () => undefined,
    )
    return resultPromise
  }
}
