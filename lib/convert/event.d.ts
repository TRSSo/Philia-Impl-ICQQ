import type icqq from "icqq";
import type * as Philia from "philia/protocol/type";
import type { Project as Impl } from "#impl.js";
export type ExtendedIcqqEventMap = icqq.EventMap & {
	"system.login.auth": (event: {
		url: string;
	}) => void;
};
export type EventMap = Pick<ExtendedIcqqEventMap, (typeof ICQQtoPhilia.event)[number]>;
export type EventParam<T extends keyof EventMap> = Parameters<Extract<EventMap[T], (...args: any[]) => any>>[0];
export default class ICQQtoPhilia implements EventMap {
	impl: Impl;
	static event: readonly ["system.login.qrcode", "system.login.slider", "system.login.device", "system.login.auth", "system.login.error", "system.offline", "system.online", "message.private", "message.group", "request.friend", "request.group"];
	/** 可在测试中调小轮询间隔与最大轮询次数 */
	pollIntervalMs: number;
	maxQrPolls: number;
	reloginAttempt: number;
	private reloginTimer?;
	private activeLoginNotices;
	private qrPollAbort?;
	constructor(impl: Impl);
	private trackLoginNotice;
	clearReloginTimer(): void;
	clearLoginNotices(reason?: string): void;
	dispose(reason?: string): void;
	private isTerminalOffline;
	private triggerRelogin;
	"system.login.qrcode"(event: EventParam<"system.login.qrcode">): Promise<void>;
	handleLoginDevice(choiceRaw: string): Promise<"已发送短信验证码" | "正在继续登录">;
	"system.login.slider"(event: EventParam<"system.login.slider">): void;
	private publishManualSliderFallback;
	handleLoginSlider(event: EventParam<"system.login.slider">, msg: string): Promise<void>;
	"system.login.device"(event: EventParam<"system.login.device">): void;
	"system.login.auth"(event: EventParam<"system.login.auth">): void;
	"system.login.error"(event: EventParam<"system.login.error">): void;
	"system.offline"(event: EventParam<"system.offline">): Promise<unknown> | undefined;
	"system.online"(): Promise<PromiseSettledResult<void>[] | import("../../../../lib/connect/socket/server.js").Server | import("../../../../lib/connect/websocket/server.js").Server>;
	PrivateMessage(data: icqq.PrivateMessage): Promise<Philia.Event.UserMessage>;
	"message.private"(event: EventParam<"message.private">): Promise<void>;
	GroupMessage(data: icqq.GroupMessage): Promise<Philia.Event.GroupMessage>;
	"message.group"(event: EventParam<"message.group">): Promise<void>;
	Message(data: icqq.PrivateMessage | icqq.GroupMessage): Promise<Philia.Event.GroupMessage | Philia.Event.UserMessage>;
	ForwardMessage(data: icqq.ForwardMessage): Promise<Philia.Message.Forward>;
	FriendRequest(data: EventParam<"request.friend">): Promise<Philia.Event.UserRequest>;
	"request.friend"(event: EventParam<"request.friend">): Promise<void>;
	GroupRequest(data: EventParam<"request.group">): Promise<Philia.Event.GroupRequest>;
	"request.group"(event: EventParam<"request.group">): Promise<void>;
}
