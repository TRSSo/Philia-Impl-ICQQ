import icqq from "icqq"
import type * as icqqMsg from "icqq/lib/message/elements.js"
import type * as Philia from "philia/protocol/type"
import { modeMatch } from "philia/util"
import type { Project as Impl } from "#impl.js"

export type MessageBase =
  | icqqMsg.TextElem
  | icqqMsg.AtElem
  | icqqMsg.ReplyElem
  | icqqMsg.QuoteElem
  | icqqMsg.FileElem
  | icqqMsg.ImageElem
  | icqqMsg.PttElem
  | icqqMsg.VideoElem
  | icqqMsg.MarkdownElem
  | icqqMsg.ButtonElem
export type MessageExtend =
  Exclude<icqqMsg.MessageElem, MessageBase> | { type: string; [key: string]: unknown }
export const ExtendArray: string[] = [
  "face",
  "sface",
  "bface",
  "rps",
  "dice",
  "mirai",
  "node",
  "forum",
  "flash",
  "bubble",
  "json",
  "xml",
  "poke",
  "location",
  "share",
  "long_msg",
  "multimsg",
]

export const MAX_FORWARD_DEPTH = 4

export function formatExtendSummary(type: string, data: unknown): string {
  if (data === null || data === undefined) return `[${type}]`
  if (typeof data !== "object") return `[${type}: ${String(data)}]`
  const rec = data as Record<string, unknown>
  switch (type) {
    case "json": {
      const raw = rec.data
      if (typeof raw === "string") {
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>
          const prompt = parsed.prompt ?? parsed.meta?.toString()
          if (typeof prompt === "string" && prompt.trim()) return `[JSON: ${prompt.trim()}]`
          if (parsed.meta && typeof parsed.meta === "object") {
            const firstMeta = Object.values(parsed.meta as Record<string, unknown>)[0] as
              | Record<string, unknown>
              | undefined
            const title = firstMeta?.title ?? firstMeta?.desc ?? firstMeta?.tag
            if (typeof title === "string" && title.trim()) return `[JSON: ${title.trim()}]`
          }
        } catch {
          const snippet = raw.replace(/\s+/g, " ").trim().slice(0, 48)
          if (snippet) return `[JSON: ${snippet}]`
        }
      }
      return "[JSON卡片]"
    }
    case "xml": {
      const raw = rec.data
      if (typeof raw === "string") {
        const brief = /brief="([^"]+)"/.exec(raw)?.[1]
        if (brief) return `[XML: ${brief}]`
        const title = /<title[^>]*>([^<]+)<\/title>/i.exec(raw)?.[1]
        if (title) return `[XML: ${title}]`
        const snippet = raw
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 48)
        if (snippet) return `[XML: ${snippet}]`
      }
      return "[XML卡片]"
    }
    case "node": {
      const count = Array.isArray(rec.message) ? rec.message.length : undefined
      const label = rec.nickname ?? rec.user_id ?? rec.id
      if (label !== undefined) {
        return count !== undefined ? `[转发节点: ${label}(${count})]` : `[转发节点: ${label}]`
      }
      return "[转发节点]"
    }
    case "poke": {
      const id = rec.id ?? rec.qq
      return id !== undefined ? `[戳一戳: ${id}]` : "[戳一戳]"
    }
    default: {
      if (typeof rec.text === "string" && rec.text) return `[${type}: ${rec.text}]`
      if (typeof rec.name === "string" && rec.name) return `[${type}: ${rec.name}]`
      if (typeof rec.id === "string" || typeof rec.id === "number") return `[${type}: ${rec.id}]`
      return `[${type}]`
    }
  }
}

/** 消息转换器 */
export class ICQQtoPhilia {
  /** 转换前的消息 */
  before: icqq.MessageElem[]
  /** 转换后的消息 */
  after: Philia.Message.MessageSegment[] = []
  /** 消息摘要 */
  summary = ""

  /**
   * @param impl 实现端
   * @param event 消息事件
   */
  constructor(
    public impl: Impl,
    public event: icqq.Message | icqq.ForwardMessage,
  ) {
    this.before = event.message
  }

  async convert() {
    for (const i of this.before) {
      if (typeof i !== "object") this._text(i)
      else if (typeof this[(i as MessageBase).type] === "function")
        await this[(i as MessageBase).type](i as never)
      else if (ExtendArray.includes((i as MessageExtend).type)) this.extend(i as MessageExtend)
      else this._text(i)
    }
    if ((this.event as icqq.Message).source) await this.quote((this.event as icqq.Message).source!)
    return this
  }

  extend(data: MessageExtend) {
    this.after.push({ type: "extend", extend: `ICQQ.${data.type}`, data })
    this.summary += formatExtendSummary(data.type, data)
  }

  _text(text: any, markdown?: string) {
    const ms: Philia.Message.Text = { type: "text", data: String(text) }
    if (!ms.data.length) return
    if (markdown) ms.markdown = markdown
    this.after.push(ms)
    this.summary += ms.data
  }

  text(ms: icqqMsg.TextElem) {
    this._text(ms.text)
  }

  async at(ms: icqqMsg.AtElem) {
    let { qq, text = "" } = ms
    if (qq === "all") {
      this.summary += `[提及全体成员]`
      this.after.push({ type: "mention", data: "all" })
      return
    }

    const id = String(qq)
    if (!text) {
      let info: Philia.Contact.GroupMember
      if (this.event instanceof icqq.GroupMessage)
        info = await this.impl.handle.getGroupMemberInfo({
          id: String(this.event.group_id),
          uid: id,
        })
      info ??= (await this.impl.handle.getUserInfo({ id })) as unknown as Philia.Contact.GroupMember
      if (info) text = info.card || info.name
    }

    this.summary += `[提及: ${text}(${id})]`
    this.after.push({ type: "mention", data: "user", id, name: text })
  }

  async file(ms: icqqMsg.FileElem & { file?: string }) {
    this.after.push({
      raw: ms as unknown as undefined,
      type: "file",
      id: ms.fid ?? (ms.file as string),
      data: "id",
      name: ms.name ?? (ms.file as string),
    })
    this.summary += `[文件: ${ms.name}(${ms.fid})]`
  }

  async image(ms: icqqMsg.ImageElem) {
    this.after.push({
      raw: ms as unknown as undefined,
      type: "image",
      id: String(ms.fid ?? ms.file),
      name: ms.file as string,
      data: "url",
      url: ms.url!,
    })
    this.summary += `[图片: ${ms.md5}]`
  }

  async record(ms: icqqMsg.PttElem & { fid?: string }) {
    this.after.push({
      raw: ms as unknown as undefined,
      type: "voice",
      id: ms.fid ?? (ms.file as string),
      name: ms.file as string,
      data: "url",
      url: ms.url!,
    })
    this.summary += `[语音: ${ms.md5}]`
  }

  async video(ms: icqqMsg.VideoElem) {
    this.after.push({
      raw: ms as unknown as undefined,
      type: "video",
      id: ms.fid ?? (ms.file as string),
      name: ms.file as string,
      data: "id",
    })
    this.summary += "[视频]"
  }

  reply(ms: icqqMsg.ReplyElem) {
    this.after.push({ type: "reply", data: ms.id, summary: ms.text })
    this.summary += `[提及: ${ms.text ? `${ms.text}(${ms.id})` : ms.id}]`
  }

  async quote(ms: icqqMsg.Quotable) {
    let data: string
    if (this.event instanceof icqq.GroupMessage)
      data = (await this.impl.client.pickGroup(this.event.group_id).getChatHistory(ms.seq, 1))[0]
        ?.message_id
    else if (this.event instanceof icqq.PrivateMessage)
      data = (
        await this.impl.client.pickFriend(this.event.sender.user_id).getChatHistory(ms.time, 1)
      )[0]?.message_id
    else return

    this.after.push({ type: "reply", data, summary: ms.message as string })
    this.summary += `[提及: ${ms.message ? `${ms.message}(${data})` : data}]`
  }

  markdown(ms: icqqMsg.MarkdownElem) {
    this.after.push({
      raw: ms as unknown as undefined,
      type: "text",
      data: ms.content,
      markdown: ms.content,
    })
    this.summary += `[Markdown: ${ms.content}]`
  }

  _button(ms: icqqMsg.Button) {
    const button = {
      QQBot: ms,
      text: ms.render_data.label,
      clicked_text: ms.render_data.visited_label,
    } as unknown as Philia.Message.ButtonType

    switch (ms.action.type) {
      case 0:
        button.link = ms.action.data
        break
      case 1:
        button.callback = ms.action.data
        break
      case 2:
        button.input = ms.action.data
        button.send = ms.action.enter
        break
    }

    if (ms.action.permission) {
      if (ms.action.permission.type === 1) button.permission = "admin"
      else button.permission = ms.action.permission.specify_user_ids
    }

    return button
  }

  button(ms: icqqMsg.ButtonElem) {
    const data = ms.content.rows.map(row => row.buttons.map(this._button.bind(this))) || []
    this.after.push({ raw: ms as unknown as undefined, type: "button", data })
    this.summary += "[按钮]"
  }
}

export class PhiliaToICQQ {
  before: (string | Philia.Message.MessageSegment)[]
  after: (string | icqq.MessageElem)[] = []
  summary = ""
  file_id?: string[]
  depth: number
  visited: Set<string>

  constructor(
    public impl: Impl,
    public scene: Philia.Event.Message["scene"],
    public id: (Philia.Contact.User | Philia.Contact.Group)["id"],
    message: Philia.Message.Message,
    depth = 0,
    visited: Set<string> = new Set(),
  ) {
    this.before = Array.isArray(message) ? message : [message]
    this.depth = depth
    this.visited = visited
  }

  async convert() {
    for (const i of this.before) {
      if (
        typeof i === "object" &&
        i !== null &&
        typeof (this as unknown as Record<string, unknown>)[i.type] === "function"
      )
        await (this as unknown as Record<string, (seg: unknown) => unknown>)[i.type](i)
      else this._text(i)
    }
    return this
  }

  _text(text: any) {
    text = String(text)
    if (!text.length) return
    this.after.push(text)
    this.summary += text
  }

  text(ms: Philia.Message.Text) {
    if (ms.markdown && this.impl.config.allow_markdown) {
      this.after.push({ type: "markdown", content: ms.markdown } as icqqMsg.MarkdownElem)
      this.summary += `[Markdown: ${ms.markdown}]`
      return
    }
    this._text(ms.data)
  }

  markdown(ms: { type: "markdown"; markdown?: string; data?: string; content?: string }) {
    const content = ms.markdown ?? ms.content ?? ms.data ?? ""
    if (!content.length) return
    if (this.impl.config.allow_markdown) {
      this.after.push({ type: "markdown", content } as icqqMsg.MarkdownElem)
      this.summary += `[Markdown: ${content}]`
      return
    }
    this._text(ms.data ?? content)
  }

  mention(ms: Philia.Message.Mention) {
    switch (ms.data) {
      case "user":
        this.after.push({
          type: "at",
          qq: +ms.id,
          text: ms.name,
        })
        this.summary += ms.name ? `@${ms.name}(${ms.id})` : `@${ms.id}`
        break
      case "all":
        this.after.push({ type: "at", qq: "all" })
        this.summary += `@全体成员`
        break
    }
  }

  reply(ms: Philia.Message.Reply) {
    this.after.push({ type: "reply", id: ms.data, text: ms.summary })
    this.summary += ms.summary ? `[回复: ${ms.summary}(${ms.data})]` : `[回复: ${ms.data}]`
  }

  extend(ms: Philia.Message.Extend) {
    if (!ms.extend.startsWith("ICQQ.")) return
    const extend = ms.extend.replace("ICQQ.", "") as MessageExtend["type"]
    if (ExtendArray.includes(extend)) {
      this.after.push(ms.data as icqq.MessageElem)
      this.summary += formatExtendSummary(extend, ms.data)
    }
  }

  platform(ms: Philia.Message.Platform) {
    this.summary += `[${ms.list}(${ms.mode}) 平台消息: ${String(ms.data)}]`
    if (modeMatch(ms, "ICQQ"))
      if (Array.isArray(ms.data)) this.after.push(...(ms.data as icqq.MessageElem[]))
      else this.after.push(ms.data as icqq.MessageElem)
  }

  async _file(type: MessageBase["type"], ms: Philia.Message.AFile): Promise<void> {
    switch (ms.data) {
      case "id":
        return this._file(type, await this.impl.handle.getFile({ id: ms.id as string }))
      case "path":
        this.after.push({ type, file: ms.path } as MessageBase)
        break
      case "binary":
        this.after.push({ type, file: ms.binary } as MessageBase)
        break
      case "url":
        this.after.push({ type, file: ms.url } as MessageBase)
        break
    }
  }

  async file(ms: Philia.Message.File) {
    const ret = await this.impl.handle._sendFile({ scene: this.scene, id: this.id, data: ms })
    this.file_id ??= []
    this.file_id.push(ret)
    this.summary += ms.summary ?? `[文件: ${ms.name}]`
  }

  async image(ms: Philia.Message.Image) {
    await this._file("image", ms)
    this.summary += ms.summary ?? `[图片: ${ms.name}]`
  }

  async voice(ms: Philia.Message.Voice) {
    await this._file("record", ms)
    this.summary += ms.summary ?? `[语音: ${ms.name}]`
  }

  async audio(ms: Philia.Message.Audio) {
    await this.impl.handle._sendFile({
      scene: this.scene,
      id: this.id,
      data: ms,
    })
    this.summary += ms.summary ?? `[音频: ${ms.name}]`
  }

  async video(ms: Philia.Message.File) {
    await this._file("video", ms)
    this.summary += ms.summary ?? `[视频: ${ms.name}]`
  }

  async forward(ms: {
    type: "forward"
    data?: "id" | "nodes"
    id?: string
    nodes?: Philia.Message.Forward[]
  }) {
    if (this.depth >= MAX_FORWARD_DEPTH) {
      this._text("[合并转发: 超过最大嵌套深度]")
      return
    }
    if (ms.data === "id" && ms.id) {
      if (this.visited.has(ms.id)) {
        this._text(`[合并转发: 循环引用(${ms.id})]`)
        return
      }
      const nextVisited = new Set(this.visited)
      nextVisited.add(ms.id)
      const nodes = await this.impl.handle._getForwardMsg(ms.id, this.depth + 1, nextVisited)
      const forwardables: icqq.Forwardable[] = []
      for (const node of nodes) {
        const converted = await new PhiliaToICQQ(
          this.impl,
          this.scene,
          this.id,
          node.message,
          this.depth + 1,
          nextVisited,
        ).convert()
        if (!converted.after.length) continue
        forwardables.push({
          user_id: Number(node.user?.id) || 80000000,
          nickname: node.user?.name || "匿名消息",
          message: converted.after,
          time: node.time,
        })
      }
      if (forwardables.length) {
        const built = await (this.scene === "user"
          ? this.impl.client.pickUser(+this.id).makeForwardMsg(forwardables)
          : this.impl.client.pickGroup(+this.id).makeForwardMsg(forwardables))
        this.after.push(built as icqq.MessageElem)
      }
      this.summary += `[合并转发: ${ms.id}]`
      return
    }
    if (ms.data === "nodes" && Array.isArray(ms.nodes)) {
      const forwardables: icqq.Forwardable[] = []
      for (const node of ms.nodes) {
        const converted = await new PhiliaToICQQ(
          this.impl,
          this.scene,
          this.id,
          node.message,
          this.depth + 1,
          new Set(this.visited),
        ).convert()
        if (!converted.after.length) continue
        forwardables.push({
          user_id: Number(node.user?.id) || 80000000,
          nickname: node.user?.name || "匿名消息",
          message: converted.after,
          time: node.time,
        })
      }
      if (forwardables.length) {
        const built = await (this.scene === "user"
          ? this.impl.client.pickUser(+this.id).makeForwardMsg(forwardables)
          : this.impl.client.pickGroup(+this.id).makeForwardMsg(forwardables))
        this.after.push(built as icqq.MessageElem)
      }
      this.summary += `[合并转发: ${forwardables.length}条]`
    }
  }

  _reverseButton(btn: Philia.Message.ButtonType): icqqMsg.Button {
    let type = 2
    let data = ""
    let enter = false
    if ("link" in btn && typeof btn.link === "string") {
      type = 0
      data = btn.link
    } else if ("callback" in btn && typeof btn.callback === "string") {
      type = 1
      data = btn.callback
    } else if ("input" in btn && typeof btn.input === "string") {
      type = 2
      data = btn.input
      enter = Boolean(btn.send)
    }

    const permission =
      btn.permission === "admin"
        ? { type: 1 }
        : Array.isArray(btn.permission)
          ? { type: 0, specify_user_ids: btn.permission }
          : typeof btn.permission === "string"
            ? { type: 0, specify_user_ids: [btn.permission] }
            : { type: 2 }

    return {
      render_data: {
        label: btn.text,
        visited_label: btn.clicked_text ?? btn.text,
        style: 1,
      },
      action: {
        type,
        data,
        enter,
        permission,
      },
    } as unknown as icqqMsg.Button
  }

  button(ms: Philia.Message.Button) {
    if (!this.impl.config.allow_button && !this.impl.config.allow_markdown) return
    const rows = (Array.isArray(ms.data) ? ms.data : []).map(row => ({
      buttons: row.map(this._reverseButton.bind(this)),
    }))
    this.after.push({
      type: "button",
      content: { rows },
    } as unknown as icqqMsg.ButtonElem)
    this.summary += "[按钮]"
  }
}
