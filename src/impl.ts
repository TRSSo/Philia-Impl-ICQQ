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

export const DEFAULT_SLIDER_PROXY = "https://GT.928100.xyz/captcha/slider"

export interface IConfig extends Common.IConfig {
  name: string
  uin: number
  passwd?: string
  config?: icqq.Config
  slider?: string | URL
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
    options.push({ value: maybeCustom, label: `Custom 自定义 (${maybeCustom})` })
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

  constructor(config: IConfig, clientOverride?: icqq.Client) {
    super(config)
    this.client =
      clientOverride ??
      new icqq.Client({ data_dir: `Data/${this.config.uin}`, ...this.config.config })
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

  start() {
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
