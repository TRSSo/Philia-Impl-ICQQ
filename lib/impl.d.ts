import icqq from "icqq";
import * as Common from "philia/project/project/common.js";
import * as Philia from "philia/project/project/philia.js";
import { type PhiliaOptionItem, type TSchema } from "philia/project/schema";
import EventHandle from "philia/protocol/common/event.js";
import { API, Event } from "#convert";
export declare const DEFAULT_SLIDER_PROXY = "https://GT.928100.xyz/captcha/slider";
export interface IConfig extends Common.IConfig {
	name: string;
	uin: number;
	passwd?: string;
	config?: icqq.Config;
	slider?: string | URL;
}
export declare function getPlatformOptions(): PhiliaOptionItem[];
export declare class Project extends Common.Project {
	config: IConfig;
	client: icqq.Client;
	philia: Philia.Project;
	handle: API;
	event: Event;
	event_handle: EventHandle;
	constructor(config: IConfig, clientOverride?: icqq.Client);
	static getConfigSchema(name?: string): TSchema;
	static createConfig(name?: string): Promise<IConfig>;
	static editConfig(config: IConfig): Promise<IConfig>;
	verifyConfig(): void;
	start(): Promise<void>;
	stop(): Promise<[PromiseSettledResult<void>, PromiseSettledResult<unknown>]>;
}
export default Project;
