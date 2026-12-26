import { setTimeout as delay } from "node:timers/promises"
import type icqq from "icqq"
import type * as Philia from "philia/protocol/type"
import type { Project as Impl } from "#impl.js"
import * as Message from "./message.js"

export type ExtendedIcqqEventMap = icqq.EventMap & {
  "system.login.auth": (event: { url: string }) => void
}
export type EventMap = Pick<ExtendedIcqqEventMap, (typeof ICQQtoPhilia.event)[number]>
export type EventParam<T extends keyof EventMap> = Parameters<
  Extract<EventMap[T], (...args: any[]) => any>
>[0]

export default class ICQQtoPhilia implements EventMap {
  static event = [
    "system.login.qrcode",
    "system.login.slider",
    "system.login.device",
    "system.login.auth",
    "system.login.error",
    "system.offline",
    "system.online",
    "message.private",
    "message.group",
    "request.friend",
    "request.group",
  ] as const

  /** 可在测试中调小轮询间隔与最大轮询次数 */
  pollIntervalMs = 3000
  maxQrPolls = 80
  reloginAttempt = 0
  private reloginTimer?: NodeJS.Timeout
  private activeLoginNotices = new Set<string>()
  private qrPollAbort?: AbortController

  constructor(public impl: Impl) {
    const emitter = impl.client as unknown as NodeJS.EventEmitter
    for (const i of ICQQtoPhilia.event) emitter.on(i, this[i].bind(this))
  }

  private trackLoginNotice(id: string | undefined): string | undefined {
    if (id) this.activeLoginNotices.add(id)
    return id
  }

  clearReloginTimer() {
    if (this.reloginTimer) {
      clearTimeout(this.reloginTimer)
      this.reloginTimer = undefined
    }
  }

  clearLoginNotices(reason = "登录流程已结束") {
    if (this.qrPollAbort) {
      this.qrPollAbort.abort()
      this.qrPollAbort = undefined
    }
    for (const id of this.activeLoginNotices) {
      this.impl.manager?.notice.cancel(id, reason)
    }
    this.activeLoginNotices.clear()
  }

  dispose(reason = "实例已停止") {
    this.clearReloginTimer()
    this.clearLoginNotices(reason)
  }

  private isTerminalOffline(message: string): boolean {
    return /下线|踢|异地|其他设备|密码|冻结|封禁|安全|风控|限制|登录失效|kick|frozen|banned|password|security|restrict/i.test(
      message,
    )
  }

  private async triggerRelogin() {
    await this.impl
      .selectSignEndpoint()
      .catch(err => this.impl.logger.warn("重连前探测签名端点失败", err))
    const password =
      typeof this.impl.config.passwd === "string" && this.impl.config.passwd.length > 0
        ? this.impl.config.passwd
        : undefined
    return this.impl.client.login(this.impl.config.uin, password)
  }

  async "system.login.qrcode"(event: EventParam<"system.login.qrcode">) {
    this.clearLoginNotices("正在刷新登录二维码")
    const abort = new AbortController()
    this.qrPollAbort = abort

    const imageBuf = Buffer.isBuffer(event.image)
      ? event.image
      : Buffer.from(event.image as Uint8Array)
    const imageDataUrl = `data:image/png;base64,${imageBuf.toString("base64")}`
    const basePayload = {
      kind: "qr" as const,
      content: imageDataUrl,
      imageDataUrl,
      statusText: "请使用手机 QQ 扫描二维码登录（后台自动检测扫码状态）",
      refreshable: true,
    }

    const qrNoticeId = this.trackLoginNotice(
      this.impl.manager?.notice.publish({
        name: "QQ 扫码登录",
        desc: `账号 ${this.impl.config.uin} 请求二维码扫码登录，请使用手机 QQ 扫描二维码并在手机端确认。`,
        kind: "qr",
        priority: "urgent",
        input: true,
        dismissible: true,
        retryOnError: true,
        maxAttempts: 10,
        expiresAt: Date.now() + this.maxQrPolls * Math.max(this.pollIntervalMs, 1000),
        payload: basePayload,
        handle: async (actionData?: string) => {
          if (actionData === "refresh") {
            abort.abort()
            void this.triggerRelogin()
            return "正在重新请求二维码"
          }
          const { retcode } = await this.impl.client.queryQrcodeResult()
          if (retcode === 0) {
            abort.abort()
            this.activeLoginNotices.delete(qrNoticeId!)
            void this.impl.client.qrcodeLogin()
            return "扫码确认成功，正在登录"
          }
          if (retcode === 17 || retcode === 54) {
            abort.abort()
            void this.triggerRelogin()
            return "二维码已失效，正在重新获取"
          }
          throw Error(
            retcode === 53
              ? "已检测到扫码，请先在手机 QQ 点击“确认登录”后再提交"
              : "尚未检测到手机端扫码，请先使用手机 QQ 扫描二维码",
          )
        },
      }),
    )

    let markedScanned = false
    for (let i = 0; i < this.maxQrPolls; i++) {
      try {
        await delay(this.pollIntervalMs, undefined, { signal: abort.signal })
      } catch {
        return
      }
      if (abort.signal.aborted) return

      let retcode: number
      try {
        ;({ retcode } = await this.impl.client.queryQrcodeResult())
      } catch (err) {
        this.impl.logger.warn("查询二维码状态失败", err)
        continue
      }
      if (abort.signal.aborted) return

      switch (retcode) {
        case 0:
          if (qrNoticeId) {
            this.impl.manager?.notice.cancel(qrNoticeId, "扫码确认成功，正在登录")
            this.activeLoginNotices.delete(qrNoticeId)
          }
          return this.impl.client.qrcodeLogin()
        case 53:
          if (!markedScanned && qrNoticeId) {
            markedScanned = true
            this.impl.manager?.notice.update(qrNoticeId, {
              desc: `账号 ${this.impl.config.uin} 已扫描二维码，请在手机 QQ 点击“确认登录”。`,
              payload: {
                ...basePayload,
                statusText: "已扫码，等待手机 QQ 点击确认…",
              },
            })
          }
          break
        case 17:
          if (qrNoticeId) {
            this.impl.manager?.notice.cancel(qrNoticeId, "二维码已过期")
            this.activeLoginNotices.delete(qrNoticeId)
          }
          this.trackLoginNotice(
            this.impl.manager?.notice.publish({
              name: "二维码已过期",
              desc: "登录二维码已超时失效，可点击下方按钮重新获取二维码。",
              kind: "confirm",
              priority: "urgent",
              payload: {
                kind: "confirm",
                confirmLabel: "重新获取二维码",
                cancelLabel: "关闭",
              },
              handle: () => {
                void this.triggerRelogin()
              },
            }),
          )
          return
        case 54:
          if (qrNoticeId) {
            this.impl.manager?.notice.cancel(qrNoticeId, "手机端已取消扫码登录")
            this.activeLoginNotices.delete(qrNoticeId)
          }
          this.trackLoginNotice(
            this.impl.manager?.notice.publish({
              name: "扫码登录已取消",
              desc: "手机端取消了本次扫码登录，可点击下方按钮重新获取二维码。",
              kind: "confirm",
              priority: "normal",
              payload: {
                kind: "confirm",
                confirmLabel: "重新获取二维码",
                cancelLabel: "关闭",
              },
              handle: () => {
                void this.triggerRelogin()
              },
            }),
          )
          return
      }
    }
  }

  async handleLoginDevice(choiceRaw: string) {
    const choice = (choiceRaw ?? "").trim().toLowerCase()
    if (choice === "1" || choice === "sms") {
      await this.impl.client.sendSmsCode()
      this.trackLoginNotice(
        this.impl.manager?.notice.publish({
          name: "设备锁短信验证",
          desc: "短信验证码已发送至密保手机，请输入收到的数字验证码。",
          kind: "text",
          priority: "urgent",
          input: true,
          sensitive: true,
          dismissible: false,
          retryOnError: true,
          maxAttempts: 5,
          payload: {
            kind: "text",
            placeholder: "请输入 6 位数字短信验证码",
            inputMode: "numeric",
            pattern: "^\\d{4,8}$",
            submitLabel: "提交验证码",
          },
          handle: async (codeRaw: string) => {
            const code = (codeRaw ?? "").trim()
            if (!/^\d{4,8}$/.test(code)) {
              throw Error("请输入 4-8 位纯数字短信验证码")
            }
            await this.impl.client.submitSmsCode(code)
            return "短信验证码已提交"
          },
        }),
      )
      return "已发送短信验证码"
    }
    if (choice === "2" || choice === "web" || choice === "") {
      void this.impl.client.login()
      return "正在继续登录"
    }
    throw Error("未知的设备锁验证方式，请选择 sms 或 web")
  }

  "system.login.slider"(event: EventParam<"system.login.slider">) {
    const hasProxy = Boolean(this.impl.config.slider)
    this.trackLoginNotice(
      this.impl.manager?.notice.publish({
        name: "QQ 滑动验证码",
        desc: hasProxy
          ? `账号 ${this.impl.config.uin} 触发滑动验证码。可打开验证链接手动获取 ticket 提交，或输入 1（WebSocket 反代）/ 2（HTTP 代理）调用滑动验证辅助服务。`
          : `账号 ${this.impl.config.uin} 触发滑动验证码。请在浏览器打开下方链接完成滑块，并在开发者工具 Network 响应中复制 ticket 粘贴提交。`,
        kind: "captcha",
        priority: "urgent",
        input: true,
        dismissible: false,
        retryOnError: true,
        maxAttempts: 5,
        payload: {
          kind: "captcha",
          url: event.url,
          ticketLabel: hasProxy ? "滑块 Ticket（或输入 1 / 2 启用代理服务）" : "滑块验证 Ticket",
          instructions: hasProxy
            ? "手动验证：新标签页打开链接完成滑块后粘贴 ticket；辅助代理：输入 1（异地反代）或 2（同网网页代理）。"
            : "新标签页打开上方链接 -> F12 打开 Network -> 完成滑块 -> 在 cap_union_new_verify 响应中复制 ticket 字符串。",
          allowIframe: false,
          submitLabel: "提交验证",
        },
        handle: async (msg: string) => {
          const trimmed = (msg ?? "").trim()
          if (!trimmed) throw Error("滑块验证 Ticket 不能为空")
          if ((trimmed === "1" || trimmed === "2") && !this.impl.config.slider) {
            throw Error("当前未配置滑动验证代理地址，请直接粘贴手动验证获取的 ticket")
          }
          await this.handleLoginSlider(event, trimmed)
          return "滑动验证信息已提交"
        },
      }),
    )
  }

  private publishManualSliderFallback(event: EventParam<"system.login.slider">, reason: string) {
    this.trackLoginNotice(
      this.impl.manager?.notice.publish({
        name: "QQ 滑动验证码（手动回退）",
        desc: `滑动验证辅助服务不可用（${reason}），已自动切换为手动验证。请打开下方链接完成滑块后粘贴 ticket 提交。`,
        kind: "captcha",
        priority: "urgent",
        input: true,
        dismissible: false,
        retryOnError: true,
        maxAttempts: 5,
        payload: {
          kind: "captcha",
          url: event.url,
          ticketLabel: "滑块验证 Ticket",
          instructions:
            "新标签页打开上方链接 -> F12 打开 Network -> 完成滑块 -> 在 cap_union_new_verify 响应中复制 ticket 字符串。",
          allowIframe: false,
          submitLabel: "提交验证",
        },
        handle: async (msg: string) => {
          const trimmed = (msg ?? "").trim()
          if (!trimmed) throw Error("滑块验证 Ticket 不能为空")
          await this.impl.client.submitSlider(trimmed)
          return "滑动验证信息已提交"
        },
      }),
    )
  }

  async handleLoginSlider(event: EventParam<"system.login.slider">, msg: string) {
    if (msg !== "1" && msg !== "2") {
      return this.impl.client.submitSlider(msg)
    }
    const sliderUrl = this.impl.config.slider
    if (!sliderUrl) {
      throw Error("未配置滑动验证代理地址")
    }

    const fnc = {} as {
      ticket: () => string | Promise<string>
      close?: () => void
    }
    try {
      switch (msg) {
        case "1": {
          const ws = new WebSocket(sliderUrl)
          const wsSend = (data: object) => {
            this.impl.logger.debug(`发送 ${sliderUrl}`, data)
            ws.send(JSON.stringify(data))
          }
          let ticket: string | Error
          fnc.ticket = () => {
            if (ticket instanceof Error) throw ticket
            return ticket
          }
          fnc.close = ws.close.bind(ws)
          ws.onclose = () => {
            this.impl.logger.debug(`连接关闭 ${sliderUrl}`)
            ticket ??= Error(`连接关闭 ${sliderUrl}`)
          }
          ws.onerror = error => {
            this.impl.logger.debug(`连接错误 ${sliderUrl}`, error)
            ticket ??= Error(`连接错误 ${sliderUrl}`, { cause: error })
            fnc.close?.()
          }
          ws.onopen = () => {
            wsSend({ type: "register", payload: { url: event.url } })
            this.trackLoginNotice(
              this.impl.manager?.notice.publish({
                name: "滑动验证代理地址",
                desc: `请在浏览器访问滑动验证代理完成验证：${String(sliderUrl)}`,
                kind: "info",
                payload: { kind: "info", level: "info" },
              }),
            )
          }
          ws.onmessage = async wsMsg => {
            try {
              const data = JSON.parse(String(wsMsg.data))
              this.impl.logger.debug([`收到 ${data.payload?.ticket}`, data])
              switch (data.type) {
                case "ticket":
                  ticket = data.payload.ticket
                  fnc.close?.()
                  break
                case "handle": {
                  const { url, ...opts } = data.payload
                  const req = await fetch(url, opts)
                  data.payload = {
                    result: Buffer.from(await req.arrayBuffer()).toString("base64"),
                    headers: Object.fromEntries(req.headers.entries()),
                  }
                  wsSend(data)
                  break
                }
                default:
                  this.impl.logger.info(data)
              }
            } catch (err) {
              this.impl.logger.error(err)
            }
          }
          break
        }
        case "2": {
          const res = await this.impl.fetchFn(sliderUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: event.url }),
          })
          if (!res.ok) throw Error(`HTTP ${res.status}`)
          this.trackLoginNotice(
            this.impl.manager?.notice.publish({
              name: "滑动验证代理地址",
              desc: `请在浏览器访问滑动验证代理完成验证：${String(sliderUrl)}`,
              kind: "info",
              payload: { kind: "info", level: "info" },
            }),
          )

          fnc.ticket = async () => {
            const pollRes = await (
              await this.impl.fetchFn(sliderUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ submit: this.impl.config.uin }),
              })
            ).json()
            return pollRes.data?.ticket
          }
          break
        }
      }

      for (let i = 0; i < 60; i++) {
        await delay(this.pollIntervalMs)
        const ticket = await fnc.ticket()
        if (ticket) return this.impl.client.submitSlider(ticket)
      }
    } catch (err) {
      this.impl.logger.error(err)
      fnc.close?.()
      this.publishManualSliderFallback(event, (err as Error)?.message ?? String(err))
      return
    }
    fnc.close?.()
    this.publishManualSliderFallback(event, "等待超时")
  }

  "system.login.device"(event: EventParam<"system.login.device">) {
    const phoneHint = (event as { phone?: string }).phone
    this.trackLoginNotice(
      this.impl.manager?.notice.publish({
        name: "QQ 设备锁验证",
        desc: `账号 ${this.impl.config.uin} 触发新设备保护${phoneHint ? `（密保手机：${phoneHint}）` : ""}。
可选择发送短信验证码，或先在浏览器打开下方链接完成扫码验证后继续登录：
${event.url}`,
        kind: "select",
        priority: "urgent",
        input: true,
        dismissible: false,
        retryOnError: true,
        maxAttempts: 5,
        payload: {
          kind: "select",
          defaultValue: "sms",
          options: [
            {
              value: "sms",
              label: "发送短信验证码解锁",
              desc: phoneHint
                ? `向密保手机 ${phoneHint} 发送短信验证码`
                : "通过密保手机短信验证码验证",
            },
            {
              value: "web",
              label: "已完成网页扫码验证，继续登录",
              desc: event.url,
            },
          ],
        },
        handle: async (choice: string) => this.handleLoginDevice(choice),
      }),
    )
  }

  "system.login.auth"(event: EventParam<"system.login.auth">) {
    this.trackLoginNotice(
      this.impl.manager?.notice.publish({
        name: "QQ 身份安全验证",
        desc: `请先在浏览器完成身份验证，完成后点击确认继续登录：
${event.url}`,
        kind: "confirm",
        priority: "urgent",
        payload: {
          kind: "confirm",
          confirmLabel: "已完成验证，继续登录",
          cancelLabel: "稍后处理",
        },
        handle: () => {
          void this.impl.client.login()
        },
      }),
    )
  }

  "system.login.error"(event: EventParam<"system.login.error">) {
    this.clearLoginNotices("登录失败")
    this.impl.manager?.notice.publish({
      name: "登录错误",
      desc: `${event.message} (${event.code})`,
      kind: "info",
      priority: "urgent",
      payload: { kind: "info", level: "error" },
    })
  }

  "system.offline"(event: EventParam<"system.offline">) {
    this.clearLoginNotices("账号已下线")
    this.clearReloginTimer()
    const message = event?.message || "账号已下线"
    const terminal = this.isTerminalOffline(message)
    const maxRetries = this.impl.config.relogin_max_retries ?? 5
    const baseDelayMs = this.impl.config.relogin_base_delay_ms ?? 2000

    if (terminal || maxRetries <= 0 || this.reloginAttempt >= maxRetries) {
      this.impl.manager?.notice.publish({
        name: terminal ? "账号下线（已停止重连）" : "账号下线（重连次数已耗尽）",
        desc: message,
        kind: "info",
        priority: "urgent",
        payload: { kind: "info", level: terminal ? "warn" : "error" },
      })
      return this.impl.philia.stop()
    }

    this.reloginAttempt += 1
    const backoffMs = Math.min(60_000, baseDelayMs * 2 ** (this.reloginAttempt - 1))
    this.impl.manager?.notice.publish({
      name: "账号临时掉线（正在重连）",
      desc: `${message}；将在 ${backoffMs}ms 后执行第 ${this.reloginAttempt}/${maxRetries} 次重连。`,
      kind: "info",
      priority: "normal",
      payload: { kind: "info", level: "warn" },
    })
    this.reloginTimer = setTimeout(() => {
      this.reloginTimer = undefined
      void this.triggerRelogin().catch(err => this.impl.logger.error("自动重连失败", err))
    }, backoffMs)
    this.reloginTimer.unref?.()
    return undefined
  }

  "system.online"() {
    this.clearReloginTimer()
    this.reloginAttempt = 0
    this.clearLoginNotices("账号已成功上线")
    return this.impl.philia.start()
  }

  async PrivateMessage(data: icqq.PrivateMessage) {
    const message = await new Message.ICQQtoPhilia(this.impl, data).convert()
    const event: Philia.Event.UserMessage = {
      raw: { ...data },
      id: data.message_id,
      type: "message",
      time: data.time,
      scene: "user",
      user: this.impl.handle._convertUserInfo(data.sender),
      message: message.after,
      summary: message.summary,
    }
    if (data.from_id === this.impl.client.uin) event.is_self = true
    return event
  }
  async "message.private"(event: EventParam<"message.private">) {
    return this.impl.event_handle.handle(await this.PrivateMessage(event))
  }

  async GroupMessage(data: icqq.GroupMessage) {
    const message = await new Message.ICQQtoPhilia(this.impl, data).convert()
    const event: Philia.Event.GroupMessage = {
      raw: { ...data },
      id: data.message_id,
      type: "message",
      time: data.time,
      scene: "group",
      user: await this.impl.handle.getGroupMemberInfo({
        id: String(data.group_id),
        uid: String(data.sender.user_id),
      }),
      group: await this.impl.handle.getGroupInfo({ id: String(data.group_id) }),
      message: message.after,
      summary: message.summary,
    }
    return event
  }
  async "message.group"(event: EventParam<"message.group">) {
    return this.impl.event_handle.handle(await this.GroupMessage(event))
  }

  async Message(data: icqq.PrivateMessage | icqq.GroupMessage) {
    return this[`${data.message_type === "private" ? "Private" : "Group"}Message`](data as never)
  }

  async ForwardMessage(data: icqq.ForwardMessage) {
    const message = await new Message.ICQQtoPhilia(this.impl, data).convert()
    const event: Philia.Message.Forward = {
      message: message.after,
      summary: message.summary,
      time: data.time,
      user: { name: data.nickname },
    }
    return event
  }

  async FriendRequest(data: EventParam<"request.friend">) {
    const event: Philia.Event.UserRequest = {
      raw: { ...data },
      id: `friend|${data.flag}`,
      type: "request",
      time: data.time,
      scene: `user_${data.sub_type as "add"}`,
      user: await this.impl.handle.getUserInfo({ id: String(data.user_id) }),
      state: "pending",
      reason: data.comment,
    }
    return event
  }
  async "request.friend"(event: EventParam<"request.friend">) {
    return this.impl.event_handle.handle(await this.FriendRequest(event))
  }

  async GroupRequest(data: EventParam<"request.group">) {
    const event: Philia.Event.GroupRequest = {
      raw: { ...data },
      id: `group|${data.flag}`,
      type: "request",
      time: data.time,
      scene: `group_${data.sub_type}`,
      user: await this.impl.handle.getUserInfo({ id: String(data.user_id) }),
      group: await this.impl.handle.getGroupInfo({ id: String(data.group_id) }),
      state: "pending",
    }

    if (data.sub_type === "add") {
      if (data.comment) event.reason = data.comment
      if (data.inviter_id) {
        event.target = await this.impl.handle.getUserInfo({
          id: String(data.user_id),
        })
        event.user = await this.impl.handle.getUserInfo({
          id: String(data.inviter_id),
        })
      }
    }

    return event
  }
  async "request.group"(event: EventParam<"request.group">) {
    return this.impl.event_handle.handle(await this.GroupRequest(event))
  }
}
