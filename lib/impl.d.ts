import icqq from "icqq";
import * as Common from "philia/project/project/common.js";
import * as Philia from "philia/project/project/philia.js";
import { type PhiliaOptionItem, type TSchema } from "philia/project/schema";
import EventHandle from "philia/protocol/common/event.js";
import { API, Event } from "#convert";
import { OutboundPacer } from "./pacer.js";
export { isTransientTimeoutError, OutboundPacer, type OutboundPacerOptions } from "./pacer.js";
export declare const DEFAULT_SLIDER_PROXY = "https://GT.928100.xyz/captcha/slider";
export declare const DEFAULT_CACHE_TTL_HOURS = 24;
export declare const DEFAULT_RELOGIN_MAX_RETRIES = 5;
export declare const DEFAULT_RELOGIN_BASE_DELAY_MS = 2000;
export type ProtocolPreset = "custom" | "apad" | "android" | "watch" | "ipad" | "macos";
export declare const PROTOCOL_PRESETS: Record<Exclude<ProtocolPreset, "custom">, {
	label: string;
	platform: number;
	ver: string;
}>;
export interface IConfig extends Common.IConfig {
	name: string;
	uin: number;
	passwd?: string;
	data_dir?: string;
	session_bundle_base64?: string;
	protocol_preset?: ProtocolPreset;
	allow_markdown?: boolean;
	allow_button?: boolean;
	send_min_interval_ms?: number;
	send_global_rate_per_min?: number;
	send_max_queue_depth?: number;
	send_timeout_retries?: number;
	config?: icqq.Config;
	slider?: string | URL;
	sign_api_addrs?: string[];
	cache_ttl_hours?: number;
	relogin_max_retries?: number;
	relogin_base_delay_ms?: number;
}
export interface SessionBundleFile {
	name: string;
	sha256: string;
	contentBase64: string;
}
export interface SessionBundle {
	version: 1;
	uin: number;
	instanceId: string;
	createdAt: string;
	warning: string;
	files: SessionBundleFile[];
	manifestSha256: string;
}
export interface SignVersionInfo {
	version?: string;
	protocol?: string;
	raw?: Record<string, unknown>;
}
export interface SignProbeResult {
	url: string;
	latencyMs: number;
	status?: number;
	ok: boolean;
	error?: string;
	versionInfo?: SignVersionInfo;
}
export declare function resolveSafeDataDir(uin: number, rawDataDir?: string): string;
export declare function probeSignEndpoints(endpoints: string[], timeoutMs?: number, fetchFn?: typeof fetch): Promise<{
	selected?: string;
	selectedResult?: SignProbeResult;
	results: SignProbeResult[];
}>;
export declare function cleanupExpiredCache(baseDir: string, ttlHours: number, nowMs?: number, force?: boolean): Promise<string[]>;
export declare function getPlatformOptions(): PhiliaOptionItem[];
export declare class Project extends Common.Project {
	config: IConfig;
	client: icqq.Client;
	philia: Philia.Project;
	handle: API;
	event: Event;
	event_handle: EventHandle;
	pacer: OutboundPacer;
	dataDir: string;
	fetchFn: typeof fetch;
	signProbeTimeoutMs: number;
	constructor(config: IConfig, clientOverride?: icqq.Client);
	static getConfigSchema(name?: string): TSchema;
	static createConfig(name?: string): Promise<IConfig>;
	static editConfig(config: IConfig): Promise<IConfig>;
	verifyConfig(): void;
	exportSessionBundle(targetPath?: string): Promise<SessionBundle>;
	importSessionBundle(bundleInput: SessionBundle | string, targetDir?: string): Promise<string[]>;
	restoreSessionBundleIfNeeded(): Promise<string[]>;
	selectSignEndpoint(): Promise<string | undefined>;
	cleanupTempCache(baseDir?: string, force?: boolean): Promise<string[]>;
	start(): Promise<void>;
	stop(): Promise<[PromiseSettledResult<void>, PromiseSettledResult<unknown>]>;
}
export default Project;
