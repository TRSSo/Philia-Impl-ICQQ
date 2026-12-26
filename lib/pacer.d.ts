export interface OutboundPacerOptions {
	/** 每个目标（user:<id> / group:<id>）两次发送之间的最小间隔（毫秒，0 表示不限速） */
	minIntervalMs?: number;
	/** 随机抖动比例（默认 0.2，即 ±20%） */
	jitterRatio?: number;
	/** 全局每分钟最大发送次数（令牌桶，0 表示不限制） */
	globalRatePerMin?: number;
	/** 单个目标等待队列最大深度（超出则拒绝以提供背压） */
	maxQueueDepth?: number;
	/** 仅针对瞬时网络/发包超时的最大重试次数（默认 0，不重试风控/禁言/参数错误） */
	timeoutRetries?: number;
	/** 超时重试指数退避基础延迟（毫秒） */
	retryBaseDelayMs?: number;
	/** 可注入的时间函数（便于测试） */
	now?: () => number;
	/** 可注入的延迟函数（便于测试） */
	sleep?: (ms: number) => Promise<void>;
	/** 可注入的随机数函数（返回 [0, 1)，便于测试） */
	random?: () => number;
}
export declare function isTransientTimeoutError(err: unknown): boolean;
export declare class OutboundPacer {
	private options;
	private queues;
	private tokens;
	private lastRefillAt;
	private now;
	private sleep;
	private random;
	constructor(options?: OutboundPacerOptions);
	updateOptions(options: Partial<OutboundPacerOptions>): void;
	get minIntervalMs(): number;
	get jitterRatio(): number;
	get globalRatePerMin(): number;
	get maxQueueDepth(): number;
	get timeoutRetries(): number;
	get retryBaseDelayMs(): number;
	getQueueDepth(targetKey: string): number;
	private computeIntervalWithJitter;
	private acquireGlobalToken;
	private executeWithRetry;
	schedule<T>(targetKey: string, fn: () => Promise<T>): Promise<T>;
}
