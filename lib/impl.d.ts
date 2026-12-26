import icqq from "icqq";
import * as Common from "philia/project/project/common.js";
import * as Philia from "philia/project/project/philia.js";
import { type PhiliaOptionItem, type TSchema } from "philia/project/schema";
import EventHandle from "philia/protocol/common/event.js";
import { API, Event } from "#convert";
export declare const DEFAULT_SLIDER_PROXY = "https://GT.928100.xyz/captcha/slider";
export declare const DEFAULT_CACHE_TTL_HOURS = 24;
export declare const DEFAULT_RELOGIN_MAX_RETRIES = 5;
export declare const DEFAULT_RELOGIN_BASE_DELAY_MS = 2000;
export interface IConfig extends Common.IConfig {
	name: string;
	uin: number;
	passwd?: string;
	config?: icqq.Config;
	slider?: string | URL;
	sign_api_addrs?: string[];
	cache_ttl_hours?: number;
	relogin_max_retries?: number;
	relogin_base_delay_ms?: number;
}
export interface SignProbeResult {
	url: string;
	latencyMs: number;
	status?: number;
	ok: boolean;
	error?: string;
}
export declare function probeSignEndpoints(endpoints: string[], timeoutMs?: number, fetchFn?: typeof fetch): Promise<{
	selected?: string;
	results: SignProbeResult[];
}>;
export declare function cleanupExpiredCache(baseDir: string, ttlHours: number, nowMs?: number): Promise<string[]>;
export declare function getPlatformOptions(): PhiliaOptionItem[];
export declare class Project extends Common.Project {
	config: IConfig;
	client: icqq.Client;
	philia: Philia.Project;
	handle: API;
	event: Event;
	event_handle: EventHandle;
	fetchFn: typeof fetch;
	signProbeTimeoutMs: number;
	constructor(config: IConfig, clientOverride?: icqq.Client);
	static getConfigSchema(name?: string): TSchema;
	static createConfig(name?: string): Promise<IConfig>;
	static editConfig(config: IConfig): Promise<IConfig>;
	verifyConfig(): void;
	selectSignEndpoint(): Promise<string | undefined>;
	cleanupTempCache(baseDir?: string): Promise<string[]>;
	start(): Promise<void>;
	stop(): Promise<[PromiseSettledResult<void>, PromiseSettledResult<unknown>]>;
}
export default Project;
