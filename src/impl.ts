import { createHash } from "node:crypto"
import { chmod, mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises"
import Path from "node:path"
import icqq from "icqq"
import type { HandleMap } from "philia/connect/common/type.js"
import { makeLogger } from "philia/logger"
import * as Common from "philia/project/project/common.js"
import * as Philia from "philia/project/project/philia.js"
import {
  createLoggerConfigSchema,
  createPhiliaRpcSchema,
  type PhiliaJsonSchema,
  type PhiliaOptionItem,
  type TSchema,
  toPlainJsonSchema,
} from "philia/project/schema"
import { renderCreateWizard, renderSettingsMenu } from "philia/project/schema/tui.js"
import EventHandle from "philia/protocol/common/event.js"
import { API, Event } from "#convert"
import { OutboundPacer } from "./pacer.js"

export { isTransientTimeoutError, OutboundPacer, type OutboundPacerOptions } from "./pacer.js"

export const DEFAULT_SLIDER_PROXY = "https://GT.928100.xyz/captcha/slider"
export const DEFAULT_CACHE_TTL_HOURS = 24
export const DEFAULT_RELOGIN_MAX_RETRIES = 5
export const DEFAULT_RELOGIN_BASE_DELAY_MS = 2000

export type ProtocolPreset = "custom" | "apad" | "android" | "watch" | "ipad" | "macos"

export const PROTOCOL_PRESETS: Record<
  Exclude<ProtocolPreset, "custom">,
  { label: string; platform: number; ver: string }
> = {
  apad: { label: "aPad 平板 (推荐)", platform: icqq.Platform.aPad ?? 2, ver: "9.0.90" },
  android: { label: "Android 手机", platform: icqq.Platform.Android ?? 1, ver: "9.0.90" },
  watch: { label: "Watch 手表", platform: icqq.Platform.Watch ?? 3, ver: "2.0.8" },
  ipad: { label: "iPad 平板", platform: icqq.Platform.iPad ?? 5, ver: "9.0.90" },
  macos: { label: "macOS 桌面端", platform: icqq.Platform.iMac ?? 4, ver: "6.9.20" },
}

export interface IConfig extends Common.IConfig {
  name: string
  uin: number
  passwd?: string
  data_dir?: string
  session_bundle_base64?: string
  protocol_preset?: ProtocolPreset
  allow_markdown?: boolean
  allow_button?: boolean
  send_min_interval_ms?: number
  send_global_rate_per_min?: number
  send_max_queue_depth?: number
  send_timeout_retries?: number
  config?: icqq.Config
  slider?: string | URL
  sign_api_addrs?: string[]
  cache_ttl_hours?: number
  relogin_max_retries?: number
  relogin_base_delay_ms?: number
}

export interface SessionBundleFile {
  name: string
  sha256: string
  contentBase64: string
}

export interface SessionBundle {
  version: 1
  uin: number
  instanceId: string
  createdAt: string
  warning: string
  files: SessionBundleFile[]
  manifestSha256: string
}

export interface SignVersionInfo {
  version?: string
  protocol?: string
  raw?: Record<string, unknown>
}

export interface SignProbeResult {
  url: string
  latencyMs: number
  status?: number
  ok: boolean
  error?: string
  versionInfo?: SignVersionInfo
}

export function resolveSafeDataDir(uin: number, rawDataDir?: string): string {
  const trimmed = typeof rawDataDir === "string" ? rawDataDir.trim() : ""
  if (!trimmed) return Path.join("Data", String(uin))
  if (Path.isAbsolute(trimmed)) return Path.normalize(trimmed)
  const cwd = Path.resolve(process.cwd())
  const resolved = Path.resolve(cwd, trimmed)
  const rel = Path.relative(cwd, resolved)
  if (rel.startsWith("..") || Path.isAbsolute(rel)) {
    throw TypeError(`data_dir 不能包含越界路径: ${trimmed}`)
  }
  return rel || Path.join("Data", String(uin))
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function isSessionFilename(filename: string): boolean {
  const lower = filename.toLowerCase()
  return (
    lower === "device.json" ||
    lower === "token" ||
    lower.endsWith("_token") ||
    lower.includes("token") ||
    lower.includes("qimei") ||
    lower.includes("t544")
  )
}

function parseSignVersionPayload(body: unknown): SignVersionInfo | undefined {
  if (!body || typeof body !== "object") return undefined
  const rec = body as Record<string, unknown>
  const nested =
    rec.data && typeof rec.data === "object" ? (rec.data as Record<string, unknown>) : undefined
  const versionCandidate =
    rec.version ?? rec.qq_version ?? rec.ver ?? nested?.version ?? nested?.qq_version ?? nested?.ver
  const protocolCandidate =
    rec.protocol ?? rec.protocol_version ?? nested?.protocol ?? nested?.protocol_version
  const version = typeof versionCandidate === "string" ? versionCandidate.trim() : undefined
  const protocol = typeof protocolCandidate === "string" ? protocolCandidate.trim() : undefined
  if (!version && !protocol) return undefined
  return { version, protocol, raw: rec }
}

export async function probeSignEndpoints(
  endpoints: string[],
  timeoutMs = 3000,
  fetchFn: typeof fetch = fetch,
): Promise<{ selected?: string; selectedResult?: SignProbeResult; results: SignProbeResult[] }> {
  const candidates = endpoints.map(u => String(u).trim()).filter(Boolean)
  if (!candidates.length) return { results: [] }

  const results = await Promise.all(
    candidates.map(async (url): Promise<SignProbeResult> => {
      const start = performance.now()
      try {
        const res = await fetchFn(url, {
          method: "GET",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            "User-Agent": "Philia-Impl-ICQQ/0.0.1",
          },
        })
        const latencyMs = Math.max(0, Math.round(performance.now() - start))
        const ok = res.status < 500 && res.status !== 401 && res.status !== 403
        let versionInfo: SignVersionInfo | undefined
        if (ok && typeof res.headers?.get === "function" && typeof res.text === "function") {
          const contentType = res.headers.get("content-type") ?? ""
          if (contentType.toLowerCase().includes("json")) {
            try {
              const text = await res.text()
              if (text) versionInfo = parseSignVersionPayload(JSON.parse(text))
            } catch {
              // Non-JSON or unreadable response body is fine for reachability probes
            }
          }
        }
        return { url, latencyMs, status: res.status, ok, ...(versionInfo ? { versionInfo } : {}) }
      } catch (err) {
        const latencyMs = Math.max(0, Math.round(performance.now() - start))
        return {
          url,
          latencyMs,
          ok: false,
          error: (err as Error)?.message ?? String(err),
        }
      }
    }),
  )

  const healthy = results
    .filter(r => r.ok)
    .sort((a, b) => {
      const aIs2xx = a.status !== undefined && a.status >= 200 && a.status < 300 ? 0 : 1
      const bIs2xx = b.status !== undefined && b.status >= 200 && b.status < 300 ? 0 : 1
      if (aIs2xx !== bIs2xx) return aIs2xx - bIs2xx
      return a.latencyMs - b.latencyMs
    })
  return {
    selected: healthy[0]?.url,
    selectedResult: healthy[0],
    results,
  }
}

export async function cleanupExpiredCache(
  baseDir: string,
  ttlHours: number,
  nowMs = Date.now(),
  force = false,
): Promise<string[]> {
  if (!force && (!Number.isFinite(ttlHours) || ttlHours <= 0)) return []
  const cutoff = force ? Number.POSITIVE_INFINITY : nowMs - ttlHours * 60 * 60 * 1000
  const removed: string[] = []
  const tempDirs = ["temp", "cache", "image", "record", "video"]

  for (const sub of tempDirs) {
    const targetDir = Path.join(baseDir, sub)
    let entries: string[]
    try {
      entries = await readdir(targetDir)
    } catch {
      continue
    }
    for (const entry of entries) {
      const fullPath = Path.join(targetDir, entry)
      try {
        const info = await stat(fullPath)
        if (info.isFile() && info.mtimeMs < cutoff) {
          await unlink(fullPath)
          removed.push(fullPath)
        }
      } catch {
        // Ignore transient fs errors on individual temp entries
      }
    }
  }
  return removed
}

export function getPlatformOptions(): PhiliaOptionItem[] {
  const options: PhiliaOptionItem[] = [
    { value: icqq.Platform.Android ?? 1, label: "Android 手机 (1)" },
    { value: icqq.Platform.aPad ?? 2, label: "aPad 平板 (2)" },
    { value: icqq.Platform.Watch ?? 3, label: "Watch 手表 (3)" },
    { value: icqq.Platform.iMac ?? 4, label: "iMac 桌面端 (4)" },
    { value: icqq.Platform.iPad ?? 5, label: "iPad 平板 (5)" },
    { value: icqq.Platform.Tim ?? 6, label: "TIM 办公版 (6)" },
  ]
  const maybeCustom = (icqq.Platform as unknown as Record<string, number | undefined>).Custom
  if (typeof maybeCustom === "number") {
    options.push({
      value: maybeCustom,
      label: `Custom 自定义 (${maybeCustom})`,
    })
  }
  return options
}

export class Project extends Common.Project {
  declare config: IConfig
  client: icqq.Client
  philia: Philia.Project
  handle: API
  event: Event
  event_handle: EventHandle
  pacer: OutboundPacer
  dataDir: string
  fetchFn: typeof fetch = fetch
  signProbeTimeoutMs = 3000

  constructor(config: IConfig, clientOverride?: icqq.Client) {
    super(config)
    this.dataDir = resolveSafeDataDir(
      this.config.uin,
      this.config.data_dir ?? this.config.config?.data_dir,
    )
    this.pacer = new OutboundPacer({
      minIntervalMs: this.config.send_min_interval_ms ?? 0,
      globalRatePerMin: this.config.send_global_rate_per_min ?? 0,
      maxQueueDepth: this.config.send_max_queue_depth ?? 64,
      timeoutRetries: this.config.send_timeout_retries ?? 0,
    })
    this.client =
      clientOverride ??
      new icqq.Client({
        data_dir: this.dataDir,
        ...this.config.config,
      })
    this.client.logger = makeLogger("ICQQ")
    this.event = new Event(this)
    this.handle = new API(this)
    this.philia = new Philia.Project(this.config.philia, this.handle as unknown as HandleMap)
    this.event_handle = new EventHandle(this.philia)
  }

  static override getConfigSchema(name = "ICQQ"): TSchema {
    const platformOptions = getPlatformOptions()
    const allowedPlatforms = platformOptions.map(o => o.value)
    const schema: PhiliaJsonSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      title: `${name} 协议端配置`,
      required: ["id", "name", "uin", "philia"],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          format: "ulid",
          title: "项目实例 ID",
          "x-philia": {
            title: "项目实例 ID",
            autoGenerate: "ulid",
            readonly: true,
            widget: "hidden",
            order: 1,
          },
        },
        name: {
          type: "string",
          minLength: 1,
          default: name,
          title: "协议端名称",
          "x-philia": {
            title: "协议端名称",
            readonly: true,
            skipInWizard: true,
            order: 2,
          },
        },
        uin: {
          type: "integer",
          minimum: 10000,
          maximum: 4294967295,
          title: "机器人 QQ 号",
          description: "用于登录 ICQQ 的 QQ 账号（10000 - 4294967295）",
          "x-philia": {
            title: "机器人 QQ 号",
            prompt: "请输入机器人 QQ 号:",
            placeholder: "例如 10001",
            widget: "number",
            group: "账号与登录",
            order: 10,
          },
        },
        passwd: {
          type: "string",
          default: "",
          title: "QQ 登录密码",
          description: "留空则使用二维码扫码登录（支持 WebUI 网页直接展示二维码或 TUI 终端扫码）",
          "x-philia": {
            title: "QQ 登录密码",
            prompt: "请输入 QQ 密码 (留空使用扫码登录):",
            placeholder: "留空使用二维码扫码登录",
            widget: "password",
            secret: true,
            omitIfEmpty: true,
            group: "账号与登录",
            order: 11,
          },
        },
        slider: {
          type: "string",
          format: "http-url",
          default: DEFAULT_SLIDER_PROXY,
          title: "滑动验证辅助服务地址",
          description: "可选；留空或手动处理时可在 WebUI / TUI 通知弹窗直接粘贴滑块验证 ticket",
          "x-philia": {
            title: "滑动验证辅助服务地址",
            prompt: "请输入滑动验证代理 URL (可留空手动粘贴 ticket):",
            placeholder: DEFAULT_SLIDER_PROXY,
            widget: "url",
            omitIfEmpty: true,
            skipInWizard: true,
            group: "账号与登录",
            order: 12,
          },
        },
        sign_api_addrs: {
          type: "array",
          items: { type: "string", format: "http-url" },
          title: "QSign 备用签名地址列表",
          description: "登录前并发探测并自动选择延迟最低的可用签名端点",
          "x-philia": {
            title: "QSign 备用签名地址列表",
            widget: "tags",
            skipInWizard: true,
            group: "账号与登录",
            order: 13,
          },
        },
        cache_ttl_hours: {
          type: "number",
          minimum: 0,
          default: DEFAULT_CACHE_TTL_HOURS,
          title: "临时媒体缓存保留时长（小时）",
          description: "启动时自动清理 Data/<uin> 下超过该时长的临时媒体文件（设为 0 禁用）",
          "x-philia": {
            title: "临时媒体缓存保留时长（小时）",
            widget: "number",
            skipInWizard: true,
            group: "账号与登录",
            order: 14,
          },
        },
        relogin_max_retries: {
          type: "integer",
          minimum: 0,
          default: DEFAULT_RELOGIN_MAX_RETRIES,
          title: "临时掉线自动重连最大次数",
          "x-philia": {
            title: "临时掉线自动重连最大次数",
            widget: "number",
            skipInWizard: true,
            group: "账号与登录",
            order: 15,
          },
        },
        relogin_base_delay_ms: {
          type: "integer",
          minimum: 100,
          default: DEFAULT_RELOGIN_BASE_DELAY_MS,
          title: "自动重连指数退避基础延迟（毫秒）",
          "x-philia": {
            title: "自动重连指数退避基础延迟（毫秒）",
            widget: "number",
            skipInWizard: true,
            group: "账号与登录",
            order: 16,
          },
        },
        data_dir: {
          type: "string",
          title: "设备数据目录 (data_dir)",
          description: "默认使用 Data/<uin>；支持挂载容器持久化卷路径（禁止相对路径越界）",
          "x-philia": {
            title: "设备数据目录 (data_dir)",
            placeholder: "留空使用 Data/<uin>",
            widget: "text",
            omitIfEmpty: true,
            skipInWizard: true,
            group: "容器与设备身份",
            order: 17,
          },
        },
        session_bundle_base64: {
          type: "string",
          title: "会话备份恢复包 (Base64)",
          description: "可选；当 data_dir 中不存在 device.json 时自动校验 SHA-256 并恢复会话文件",
          "x-philia": {
            title: "会话备份恢复包 (Base64)",
            widget: "password",
            secret: true,
            omitIfEmpty: true,
            skipInWizard: true,
            group: "容器与设备身份",
            order: 18,
          },
        },
        protocol_preset: {
          type: "string",
          enum: ["custom", "apad", "android", "watch", "ipad", "macos"],
          default: "custom",
          title: "协议预设 (protocol_preset)",
          description: "提供建议的 platform 与协议版本默认值（显式设置 config.ver 时以显式值为准）",
          "x-philia": {
            title: "协议预设 (protocol_preset)",
            widget: "select",
            options: [
              { value: "custom", label: "自定义 (custom)" },
              { value: "apad", label: PROTOCOL_PRESETS.apad.label },
              { value: "android", label: PROTOCOL_PRESETS.android.label },
              { value: "watch", label: PROTOCOL_PRESETS.watch.label },
              { value: "ipad", label: PROTOCOL_PRESETS.ipad.label },
              { value: "macos", label: PROTOCOL_PRESETS.macos.label },
            ],
            skipInWizard: true,
            group: "ICQQ 协议参数",
            order: 19,
          },
        },
        allow_markdown: {
          type: "boolean",
          default: false,
          title: "启用原生 Markdown 出站",
          description: "关闭时自动降级为纯文本以兼容普通 QQ 账号",
          "x-philia": {
            title: "启用原生 Markdown 出站",
            widget: "checkbox",
            skipInWizard: true,
            group: "发送与风控",
            order: 40,
          },
        },
        allow_button: {
          type: "boolean",
          default: false,
          title: "启用原生按钮出站",
          description: "将 Philia button 消息段反向映射为 ICQQ button 元素",
          "x-philia": {
            title: "启用原生按钮出站",
            widget: "checkbox",
            skipInWizard: true,
            group: "发送与风控",
            order: 41,
          },
        },
        send_min_interval_ms: {
          type: "integer",
          minimum: 0,
          default: 0,
          title: "同目标最小发送间隔（毫秒）",
          description: "0 表示不限速；开启后自动叠加 ±20% 随机抖动",
          "x-philia": {
            title: "同目标最小发送间隔（毫秒）",
            widget: "number",
            skipInWizard: true,
            group: "发送与风控",
            order: 42,
          },
        },
        send_global_rate_per_min: {
          type: "integer",
          minimum: 0,
          default: 0,
          title: "全局每分钟最大发送数",
          description: "令牌桶全局限速；0 表示不限制",
          "x-philia": {
            title: "全局每分钟最大发送数",
            widget: "number",
            skipInWizard: true,
            group: "发送与风控",
            order: 43,
          },
        },
        send_max_queue_depth: {
          type: "integer",
          minimum: 1,
          default: 64,
          title: "单目标发送队列最大深度",
          "x-philia": {
            title: "单目标发送队列最大深度",
            widget: "number",
            skipInWizard: true,
            group: "发送与风控",
            order: 44,
          },
        },
        send_timeout_retries: {
          type: "integer",
          minimum: 0,
          default: 0,
          title: "网络超时发送重试次数",
          description: "仅重试瞬时网络/发包超时，绝不重试风控、禁言或参数错误",
          "x-philia": {
            title: "网络超时发送重试次数",
            widget: "number",
            skipInWizard: true,
            group: "发送与风控",
            order: 45,
          },
        },
        config: {
          type: "object",
          title: "ICQQ 协议参数",
          default: {},
          "x-philia": {
            title: "ICQQ 协议参数",
            group: "ICQQ 协议参数",
            order: 20,
          },
          properties: {
            platform: {
              type: "integer",
              enum: allowedPlatforms,
              default: icqq.Platform.aPad ?? 2,
              title: "登录设备类型",
              "x-philia": {
                title: "登录设备类型",
                prompt: "请选择登录设备类型",
                widget: "select",
                options: platformOptions,
                group: "ICQQ 协议参数",
                order: 21,
              },
            },
            sign_api_addr: {
              type: "string",
              format: "http-url",
              title: "QSign 签名服务器地址",
              description: "新版 QQ 协议登录推荐配置可用的签名服务 URL",
              "x-philia": {
                title: "QSign 签名服务器地址",
                prompt: "请输入签名服务器地址 (可留空):",
                placeholder: "http://127.0.0.1:8080/sign",
                widget: "url",
                omitIfEmpty: true,
                group: "ICQQ 协议参数",
                order: 22,
              },
            },
            ver: {
              type: "string",
              title: "指定 QQ 协议版本 (ver)",
              "x-philia": {
                title: "指定 QQ 协议版本 (ver)",
                placeholder: "留空使用设备默认版本",
                widget: "text",
                omitIfEmpty: true,
                skipInWizard: true,
                group: "ICQQ 协议参数",
                order: 23,
              },
            },
            ignore_self: {
              type: "boolean",
              default: true,
              title: "过滤自身发送的消息",
              "x-philia": {
                title: "过滤自身发送的消息",
                widget: "checkbox",
                skipInWizard: true,
                group: "ICQQ 协议参数",
                order: 24,
              },
            },
            resend: {
              type: "boolean",
              default: true,
              title: "风控时自动分片重发",
              "x-philia": {
                title: "风控时自动分片重发",
                widget: "checkbox",
                skipInWizard: true,
                group: "ICQQ 协议参数",
                order: 25,
              },
            },
            cache_group_member: {
              type: "boolean",
              default: true,
              title: "缓存群成员列表",
              "x-philia": {
                title: "缓存群成员列表",
                widget: "checkbox",
                skipInWizard: true,
                group: "ICQQ 协议参数",
                order: 26,
              },
            },
            auto_server: {
              type: "boolean",
              default: true,
              title: "自动选择最优服务器",
              "x-philia": {
                title: "自动选择最优服务器",
                widget: "checkbox",
                skipInWizard: true,
                group: "ICQQ 协议参数",
                order: 27,
              },
            },
            reconn_interval: {
              type: "number",
              minimum: 0,
              default: 5,
              title: "断线重连间隔（秒）",
              "x-philia": {
                title: "断线重连间隔（秒）",
                widget: "number",
                skipInWizard: true,
                group: "ICQQ 协议参数",
                order: 28,
              },
            },
            ffmpeg_path: {
              type: "string",
              title: "FFmpeg 路径",
              "x-philia": {
                title: "FFmpeg 路径",
                placeholder: "ffmpeg",
                widget: "text",
                omitIfEmpty: true,
                skipInWizard: true,
                group: "音视频与高级参数",
                order: 29,
              },
            },
            ffprobe_path: {
              type: "string",
              title: "FFprobe 路径",
              "x-philia": {
                title: "FFprobe 路径",
                placeholder: "ffprobe",
                widget: "text",
                omitIfEmpty: true,
                skipInWizard: true,
                group: "音视频与高级参数",
                order: 30,
              },
            },
          },
        },
        philia: toPlainJsonSchema(createPhiliaRpcSchema("App")),
        logger: toPlainJsonSchema(createLoggerConfigSchema()),
      },
      "x-philia": {
        title: `${name} 协议端配置`,
      },
    }
    return schema as unknown as TSchema
  }

  static override async createConfig(name = "ICQQ"): Promise<IConfig> {
    return renderCreateWizard<IConfig>(Project.getConfigSchema(name), {
      resolveSource: Philia.Project.resolveDynamicSource,
      initialValues: {
        name,
        slider: DEFAULT_SLIDER_PROXY,
        config: { platform: icqq.Platform.aPad ?? 2 },
      },
    })
  }

  static async editConfig(config: IConfig): Promise<IConfig> {
    return (
      (await renderSettingsMenu<IConfig>(Project.getConfigSchema(config.name || "ICQQ"), config, {
        resolveSource: Philia.Project.resolveDynamicSource,
      })) ?? config
    )
  }

  verifyConfig() {
    const raw = this.config as IConfig & { uid?: number; password?: string }
    if (raw.uin === undefined && typeof raw.uid === "number") raw.uin = raw.uid
    if (raw.passwd === undefined && typeof raw.password === "string") raw.passwd = raw.password
    this.config.config ??= {}

    if (
      typeof this.config.uin !== "number" ||
      !Number.isInteger(this.config.uin) ||
      this.config.uin < 10000 ||
      this.config.uin >= 2 ** 32
    ) {
      throw TypeError("请输入正确的QQ号")
    }

    this.dataDir = resolveSafeDataDir(
      this.config.uin,
      this.config.data_dir ?? this.config.config?.data_dir,
    )
    this.config.config.data_dir = this.dataDir

    if (this.config.protocol_preset && this.config.protocol_preset !== "custom") {
      const preset = PROTOCOL_PRESETS[this.config.protocol_preset]
      if (preset) {
        if (this.config.config.platform === undefined) {
          this.config.config.platform = preset.platform
        }
        if (!this.config.config.ver || !String(this.config.config.ver).trim()) {
          this.config.config.ver = preset.ver
        }
      }
    }

    if (this.config.slider !== undefined && String(this.config.slider).trim() !== "") {
      try {
        const parsed = new URL(String(this.config.slider))
        parsed.searchParams.set("key", String(this.config.uin))
        this.config.slider = parsed
      } catch (err) {
        throw TypeError("滑动验证代理地址格式错误", { cause: err })
      }
    } else {
      this.config.slider = undefined
    }
  }

  async exportSessionBundle(targetPath?: string): Promise<SessionBundle> {
    const dir = this.dataDir || resolveSafeDataDir(this.config.uin, this.config.data_dir)
    const entries = await readdir(dir).catch(() => [] as string[])
    const files: SessionBundleFile[] = []
    for (const entry of entries.sort()) {
      if (!isSessionFilename(entry)) continue
      const fullPath = Path.join(dir, entry)
      const info = await stat(fullPath).catch(() => undefined)
      if (!info?.isFile()) continue
      const content = await readFile(fullPath)
      files.push({
        name: entry,
        sha256: sha256Hex(content),
        contentBase64: content.toString("base64"),
      })
    }
    const manifestPayload = JSON.stringify({
      version: 1,
      uin: this.config.uin,
      files: files.map(f => ({ name: f.name, sha256: f.sha256 })),
    })
    const bundle: SessionBundle = {
      version: 1,
      uin: this.config.uin,
      instanceId: this.config.id,
      createdAt: new Date().toISOString(),
      warning: "请勿在多个容器/实例中同时使用同一份会话备份登录，否则将触发互踢或风控。",
      files,
      manifestSha256: sha256Hex(manifestPayload),
    }
    if (targetPath) {
      await mkdir(Path.dirname(targetPath), { recursive: true })
      await writeFile(targetPath, JSON.stringify(bundle, null, 2), { mode: 0o600 })
      await chmod(targetPath, 0o600).catch(() => undefined)
    }
    return bundle
  }

  async importSessionBundle(
    bundleInput: SessionBundle | string,
    targetDir?: string,
  ): Promise<string[]> {
    let parsed: SessionBundle
    if (typeof bundleInput === "string") {
      const trimmed = bundleInput.trim()
      if (trimmed.startsWith("{")) {
        parsed = JSON.parse(trimmed) as SessionBundle
      } else {
        const decoded = Buffer.from(trimmed, "base64").toString("utf8")
        parsed = JSON.parse(decoded) as SessionBundle
      }
    } else {
      parsed = bundleInput
    }

    if (parsed?.version !== 1 || !Array.isArray(parsed.files)) {
      throw TypeError("无效的会话备份包格式")
    }
    if (parsed.uin !== this.config.uin) {
      throw TypeError(`会话备份包 UIN 不匹配 (bundle=${parsed.uin}, config=${this.config.uin})`)
    }

    const manifestPayload = JSON.stringify({
      version: 1,
      uin: parsed.uin,
      files: parsed.files.map(f => ({ name: f.name, sha256: f.sha256 })),
    })
    const expectedManifest = sha256Hex(manifestPayload)
    if (parsed.manifestSha256 !== expectedManifest) {
      throw Error("会话备份包清单校验失败 (manifestSha256 mismatch)")
    }

    const dir =
      targetDir ?? (this.dataDir || resolveSafeDataDir(this.config.uin, this.config.data_dir))
    await mkdir(dir, { recursive: true })
    const written: string[] = []
    for (const file of parsed.files) {
      const safeName = Path.basename(file.name)
      if (!safeName || safeName !== file.name || safeName === "." || safeName === "..") {
        throw TypeError(`会话备份包包含非法文件名: ${file.name}`)
      }
      const bytes = Buffer.from(file.contentBase64, "base64")
      const actualHash = sha256Hex(bytes)
      if (actualHash !== file.sha256) {
        throw Error(`会话文件校验失败: ${safeName} (sha256 mismatch)`)
      }
      const dest = Path.join(dir, safeName)
      await writeFile(dest, bytes, { mode: 0o600 })
      await chmod(dest, 0o600).catch(() => undefined)
      written.push(dest)
    }

    this.logger.warn(
      parsed.warning || "已导入会话备份，请确保没有其他容器/实例正在并发使用同一份设备身份。",
    )
    return written
  }

  async restoreSessionBundleIfNeeded(): Promise<string[]> {
    const raw = this.config.session_bundle_base64
    if (!raw?.trim()) return []
    const devicePath = Path.join(this.dataDir, "device.json")
    const exists = await stat(devicePath)
      .then(s => s.isFile())
      .catch(() => false)
    if (exists) return []
    return this.importSessionBundle(raw, this.dataDir)
  }

  async selectSignEndpoint(): Promise<string | undefined> {
    const list: string[] = []
    if (Array.isArray(this.config.sign_api_addrs)) {
      list.push(...this.config.sign_api_addrs)
    }
    if (
      typeof this.config.config?.sign_api_addr === "string" &&
      this.config.config.sign_api_addr.trim()
    ) {
      list.push(this.config.config.sign_api_addr.trim())
    }
    const unique = Array.from(new Set(list.map(u => String(u).trim()).filter(Boolean)))
    if (!unique.length) return undefined

    const { selected, selectedResult, results } = await probeSignEndpoints(
      unique,
      this.signProbeTimeoutMs,
      this.fetchFn,
    )
    if (selected) {
      this.config.config ??= {}
      this.config.config.sign_api_addr = selected
      const clientCfg = (this.client as unknown as { config?: { sign_api_addr?: string } }).config
      if (clientCfg) clientCfg.sign_api_addr = selected
      this.logger.info(`已选择可用签名端点: ${selected}`)
      const remoteVer = selectedResult?.versionInfo?.version
      const localVer =
        this.config.config?.ver ||
        (this.client.apk as { ver?: string; version?: string } | undefined)?.ver ||
        (this.client.apk as { ver?: string; version?: string } | undefined)?.version
      if (remoteVer && localVer && remoteVer !== localVer) {
        this.logger.warn(`QSign 协议版本可能不匹配: 服务端=${remoteVer}, 本地配置=${localVer}`)
      }
      return selected
    }

    const detail = results
      .map(r => `${r.url} (${r.status ? `HTTP ${r.status}` : (r.error ?? "失败")})`)
      .join("；")
    this.logger.warn(`所有 QSign 签名端点探测失败: ${detail}`)
    this.manager?.notice.publish({
      name: "QSign 签名端点不可用",
      desc: `所有配置的签名端点探测均失败，将继续尝试登录但可能触发风控。详情：${detail}`,
      kind: "info",
      priority: "urgent",
      payload: { kind: "info", level: "warn" },
    })
    return undefined
  }

  async cleanupTempCache(baseDir = this.dataDir, force = false): Promise<string[]> {
    const ttl = this.config.cache_ttl_hours ?? DEFAULT_CACHE_TTL_HOURS
    return cleanupExpiredCache(baseDir, ttl, Date.now(), force)
  }

  async start() {
    await this.restoreSessionBundleIfNeeded().catch(err =>
      this.logger.warn("恢复会话备份失败", err),
    )
    await this.cleanupTempCache().catch(err => this.logger.warn("清理临时媒体缓存失败", err))
    await this.selectSignEndpoint().catch(err => this.logger.warn("探测签名端点失败", err))
    const password =
      typeof this.config.passwd === "string" && this.config.passwd.length > 0
        ? this.config.passwd
        : undefined
    return this.client.login(this.config.uin, password)
  }

  stop() {
    this.event.dispose("实例已停止")
    return Promise.allSettled([this.client.logout(), this.philia.stop()])
  }
}

export default Project
