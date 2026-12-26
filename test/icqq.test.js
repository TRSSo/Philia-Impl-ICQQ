import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import Path from "node:path"
import { test } from "node:test"
import {
  normalizeConfigWithSchema,
  redactConfigSecrets,
  restoreRedactedSecrets,
  SECRET_MASK,
  toPlainJsonSchema,
  validateConfigSchema,
} from "philia/project/schema"
import DefaultProject, { Project } from "../lib/index.js"

class MockIcqqClient extends EventEmitter {
  uin = 10001
  nickname = "MockQQ"
  apk = { id: "android", name: "QQ", version: "9.0.0" }
  fl = new Map()
  gl = new Map()
  cookies = {}
  bkn = 123456
  calls = []
  qrResults = [{ retcode: 53 }, { retcode: 0 }]

  async login(uin, passwd) {
    this.calls.push(["login", uin, passwd])
  }
  async logout() {
    this.calls.push(["logout"])
  }
  async queryQrcodeResult() {
    const next = this.qrResults.shift() ?? { retcode: 48 }
    this.calls.push(["queryQrcodeResult", next.retcode])
    return next
  }
  async qrcodeLogin() {
    this.calls.push(["qrcodeLogin"])
  }
  async submitSlider(ticket) {
    this.calls.push(["submitSlider", ticket])
  }
  async sendSmsCode() {
    this.calls.push(["sendSmsCode"])
  }
  async submitSmsCode(code) {
    this.calls.push(["submitSmsCode", code])
  }
  async deleteMsg() {
    return false
  }
  pickUser() {
    return { getAvatarUrl: () => "https://example.com/u.png" }
  }
}

async function makeTempSockets(t) {
  const dir = await mkdtemp(Path.join(tmpdir(), "philia-icqq-test-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return {
    dataSock: Path.join(dir, "data.sock"),
    mgrSock: Path.join(dir, "mgr.sock"),
  }
}

test("Philia-Impl-ICQQ exports default & named Project and provides valid Draft 2020-12 + x-philia schema", () => {
  assert.equal(DefaultProject, Project)
  const schema = toPlainJsonSchema(Project.getConfigSchema("ICQQ"))
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema")
  assert.equal(schema.properties.passwd["x-philia"].secret, true)
  assert.equal(schema.properties.passwd["x-philia"].omitIfEmpty, true)
  assert.equal(schema.properties.slider["x-philia"].omitIfEmpty, true)

  const normalized = normalizeConfigWithSchema(
    schema,
    {
      name: "ICQQ",
      uin: 123456,
      passwd: "",
      philia: { name: "Philia", type: "Socket", role: "Server", path: "Philia" },
    },
    { isCreate: true, applyDefaults: true },
  )
  assert.equal(typeof normalized.id, "string")
  assert.equal("passwd" in normalized, false, "Empty password should be omitted for QR login")
  const check = validateConfigSchema(schema, normalized)
  assert.equal(check.valid, true, JSON.stringify(check.errors))

  const withPass = { ...normalized, passwd: "my-qq-password" }
  const redacted = redactConfigSecrets(schema, withPass)
  assert.equal(redacted.passwd, SECRET_MASK)
  const restored = restoreRedactedSecrets(schema, redacted, withPass)
  assert.equal(restored.passwd, "my-qq-password")
})

test("Philia-Impl-ICQQ verifyConfig supports optional slider, ?key=<uin> injection, and throwBool clean error message", async t => {
  const { dataSock, mgrSock } = await makeTempSockets(t)
  const mock = new MockIcqqClient()

  const proj = new Project(
    {
      id: "icqq-1",
      name: "ICQQ",
      uin: 234567,
      slider: "https://slider.example.com/verify",
      philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock },
      manager: {
        logger: { max_lines: 50 },
        philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock },
      },
    },
    mock,
  )
  assert.ok(proj.config.slider instanceof URL)
  assert.equal(proj.config.slider.searchParams.get("key"), "234567")

  // Verify throwBool does not contain a stray leading '$'
  await assert.rejects(() => proj.handle.delMsg({ id: "m1" }), /^Error: 撤回消息失败$/)

  // Passwordless QR login passes undefined password to client.login
  await proj.start()
  assert.deepEqual(mock.calls[0], ["login", 234567, undefined])
  await proj.stop()
})

test("Philia-Impl-ICQQ Notice v2 QR, Slider, Device Lock + SMS OTP state machine and online cleanup", async t => {
  const { dataSock, mgrSock } = await makeTempSockets(t)
  const mock = new MockIcqqClient()

  const proj = new Project(
    {
      id: "icqq-login-sm",
      name: "ICQQ",
      uin: 345678,
      philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock },
      manager: {
        logger: { max_lines: 50 },
        philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock },
      },
    },
    mock,
  )
  proj.event.pollIntervalMs = 15

  try {
    // 1. QR code login flow: publishes kind="qr" with data:image/png;base64, updates on retcode=53, logs in on retcode=0
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const qrPromise = proj.event["system.login.qrcode"]({ image: pngBytes })
    let notices = proj.manager.notice.list()
    assert.equal(notices.length, 1)
    assert.equal(notices[0].kind, "qr")
    assert.ok(notices[0].payload.imageDataUrl.startsWith("data:image/png;base64,"))

    await qrPromise
    assert.ok(mock.calls.some(c => c[0] === "qrcodeLogin"))
    assert.equal(proj.manager.notice.count(), 0)

    // 2. Slider captcha flow: retryable empty ticket, then valid ticket submits
    mock.emit("system.login.slider", { url: "https://ssl.captcha.qq.com/template/wireless_mqq_captcha.html" })
    notices = proj.manager.notice.list()
    assert.equal(notices.length, 1)
    const sliderId = notices[0].id
    assert.equal(notices[0].kind, "captcha")

    await assert.rejects(
      async () => proj.manager.notice.handle({ id: sliderId, data: "   " }, {}),
      /不能为空/,
    )
    // Notice stays alive in retryable_error state!
    assert.equal(proj.manager.notice.list()[0].state, "retryable_error")

    await proj.manager.notice.handle({ id: sliderId, data: "ticket_abc_123" }, {})
    assert.ok(mock.calls.some(c => c[0] === "submitSlider" && c[1] === "ticket_abc_123"))

    // 3. Device lock -> SMS OTP flow with retryable format validation
    mock.emit("system.login.device", {
      url: "https://accounts.qq.com/safe/verify",
      phone: "138****0000",
    })
    notices = proj.manager.notice.list()
    assert.equal(notices.length, 1)
    assert.equal(notices[0].kind, "select")

    await proj.manager.notice.handle({ id: notices[0].id, data: "sms" }, {})
    assert.ok(mock.calls.some(c => c[0] === "sendSmsCode"))

    notices = proj.manager.notice.list()
    assert.equal(notices.length, 1)
    const smsNotice = notices[0]
    assert.equal(smsNotice.kind, "text")
    assert.equal(smsNotice.sensitive, true)

    await assert.rejects(
      async () => proj.manager.notice.handle({ id: smsNotice.id, data: "abc" }, {}),
      /纯数字/,
    )
    assert.equal(proj.manager.notice.list()[0].state, "retryable_error")

    await proj.manager.notice.handle({ id: smsNotice.id, data: "654321" }, {})
    assert.ok(mock.calls.some(c => c[0] === "submitSmsCode" && c[1] === "654321"))

    // 4. Residual auth notice gets auto-cancelled on system.online
    mock.emit("system.login.auth", { url: "https://accounts.qq.com/auth" })
    assert.equal(proj.manager.notice.count(), 1)
    await proj.event["system.online"]()
    assert.equal(proj.manager.notice.count(), 0)
  } finally {
    await proj.stop()
  }
})

test("Philia-Impl-ICQQ probes sign_api_addrs, selects fastest healthy endpoint, and warns if all fail", async t => {
  const { dataSock, mgrSock } = await makeTempSockets(t)
  const mock = new MockIcqqClient()
  mock.config = {}

  const proj = new Project(
    {
      id: "icqq-sign-probe",
      name: "ICQQ",
      uin: 456789,
      sign_api_addrs: [
        "https://sign-down.example.com/sign",
        "https://sign-slow.example.com/sign",
        "https://sign-fast.example.com/sign",
      ],
      philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock },
      manager: {
        logger: { max_lines: 50 },
        philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock },
      },
    },
    mock,
  )

  try {
    proj.fetchFn = async url => {
      if (String(url).includes("down")) throw new Error("ECONNREFUSED")
      if (String(url).includes("slow")) {
        await new Promise(r => setTimeout(r, 40))
        return new Response("ok", { status: 200 })
      }
      return new Response("ok", { status: 200 })
    }
    const selected = await proj.selectSignEndpoint()
    assert.equal(selected, "https://sign-fast.example.com/sign")
    assert.equal(proj.config.config.sign_api_addr, "https://sign-fast.example.com/sign")
    assert.equal(mock.config.sign_api_addr, "https://sign-fast.example.com/sign")

    // When all sign endpoints fail, publish a Notice v2 warning
    proj.fetchFn = async () => new Response("err", { status: 502 })
    const failed = await proj.selectSignEndpoint()
    assert.equal(failed, undefined)
    const notices = proj.manager.notice.list()
    assert.equal(notices.length, 1)
    assert.match(notices[0].name, /签名端点不可用/)
  } finally {
    await proj.stop()
  }
})

test("Philia-Impl-ICQQ slider proxy HTTP failure falls back to manual Notice v2 ticket input", async t => {
  const { dataSock, mgrSock } = await makeTempSockets(t)
  const mock = new MockIcqqClient()
  const proj = new Project(
    {
      id: "icqq-slider-fallback",
      name: "ICQQ",
      uin: 567890,
      slider: "https://slider.example.com/captcha",
      philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock },
      manager: {
        logger: { max_lines: 50 },
        philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock },
      },
    },
    mock,
  )
  proj.event.pollIntervalMs = 10
  proj.fetchFn = async () => new Response("proxy down", { status: 503 })

  try {
    await proj.event.handleLoginSlider({ url: "https://ssl.captcha.qq.com/test" }, "2")
    const notices = proj.manager.notice.list()
    assert.equal(notices.length, 1)
    assert.equal(notices[0].kind, "captcha")
    assert.match(notices[0].name, /手动回退/)

    await proj.manager.notice.handle({ id: notices[0].id, data: "manual_ticket_999" }, {})
    assert.ok(mock.calls.some(c => c[0] === "submitSlider" && c[1] === "manual_ticket_999"))
  } finally {
    await proj.stop()
  }
})

test("Philia-Impl-ICQQ system.offline distinguishes terminal kick vs transient network backoff relogin", async t => {
  const { dataSock, mgrSock } = await makeTempSockets(t)
  const mock = new MockIcqqClient()
  const proj = new Project(
    {
      id: "icqq-offline-relogin",
      name: "ICQQ",
      uin: 678901,
      relogin_max_retries: 2,
      relogin_base_delay_ms: 20,
      philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock },
      manager: {
        logger: { max_lines: 50 },
        philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock },
      },
    },
    mock,
  )

  try {
    let stopCalls = 0
    const origStop = proj.philia.stop.bind(proj.philia)
    proj.philia.stop = () => {
      stopCalls += 1
      return origStop()
    }

    // Transient network drop triggers exponential backoff relogin without stopping philia
    await proj.event["system.offline"]({ message: "network timeout" })
    assert.equal(stopCalls, 0)
    assert.equal(proj.event.reloginAttempt, 1)
    await new Promise(r => setTimeout(r, 50))
    assert.ok(mock.calls.some(c => c[0] === "login"))

    // Reset on online
    await proj.event["system.online"]()
    assert.equal(proj.event.reloginAttempt, 0)

    // Terminal kick event stops philia immediately without scheduling relogin
    await proj.event["system.offline"]({ message: "账号在其他设备登录，已被踢下线" })
    assert.equal(stopCalls, 1)
    assert.equal(proj.event.reloginAttempt, 0)
  } finally {
    await proj.stop()
  }
})

test("Philia-Impl-ICQQ getFile, forward getChatHistory, and cache_ttl_hours cleanup", async t => {
  const { dataSock, mgrSock } = await makeTempSockets(t)
  const { mkdir, writeFile, utimes, access } = await import("node:fs/promises")
  const tempRoot = await mkdtemp(Path.join(tmpdir(), "philia-icqq-cache-"))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))

  const mock = new MockIcqqClient()
  mock.pickGroup = gid => ({
    info: { group_id: gid, group_name: "TestGroup", shutup_time_whole: 0 },
    getAvatarUrl: () => "https://example.com/g.png",
    fs: {
      stat: async fid => ({ fid, name: "demo.txt", size: 42 }),
      download: async () => "https://files.example.com/demo.txt",
    },
    getChatHistory: async () => [
      {
        message_type: "group",
        group_id: gid,
        message_id: "m1",
        seq: 10,
        time: 100,
        sender: { user_id: 1, nickname: "A" },
        message: [{ type: "text", text: "old" }],
      },
      {
        message_type: "group",
        group_id: gid,
        message_id: "m2",
        seq: 11,
        time: 101,
        sender: { user_id: 1, nickname: "A" },
        message: [{ type: "text", text: "new-1" }],
      },
    ],
  })
  mock.pickMember = (gid, uid) => ({
    info: { group_id: gid, user_id: uid, nickname: "A", shutup_time: 0 },
    getAvatarUrl: () => "https://example.com/m.png",
  })
  mock.getMsg = async id => ({
    message_type: "group",
    group_id: 12345,
    message_id: id,
    seq: 10,
    time: 100,
    sender: { user_id: 1, nickname: "A" },
    message: [{ type: "text", text: "anchor" }],
  })

  const proj = new Project(
    {
      id: "icqq-file-history-cache",
      name: "ICQQ",
      uin: 789012,
      cache_ttl_hours: 1,
      philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock },
      manager: {
        logger: { max_lines: 50 },
        philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock },
      },
    },
    mock,
  )

  try {
    // getFile resolves group file metadata & url
    const fileInfo = await proj.handle.getFile({ id: "group:12345:fid_abc" })
    assert.equal(fileInfo.data, "url")
    assert.equal(fileInfo.url, "https://files.example.com/demo.txt")
    assert.equal(fileInfo.name, "demo.txt")
    assert.equal(fileInfo.size, 42)
    assert.equal(fileInfo.fid, "fid_abc")

    // getChatHistory forward pagination
    const history = await proj.handle.getChatHistory({
      type: "message",
      id: "m1",
      count: 5,
      newer: true,
    })
    assert.equal(history.length, 1)
    assert.equal(history[0].id, "m2")

    // cache_ttl_hours cleanup deletes only expired files
    const cacheDir = Path.join(tempRoot, "temp")
    await mkdir(cacheDir, { recursive: true })
    const oldFile = Path.join(cacheDir, "expired.bin")
    const freshFile = Path.join(cacheDir, "fresh.bin")
    await writeFile(oldFile, "old")
    await writeFile(freshFile, "fresh")
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await utimes(oldFile, twoHoursAgo, twoHoursAgo)

    const removed = await proj.cleanupTempCache(tempRoot)
    assert.deepEqual(removed, [oldFile])
    await assert.rejects(() => access(oldFile))
    await access(freshFile)
  } finally {
    await proj.stop()
  }
})

test("probeSignEndpoints accepts POST-only 405/404 responses, rejects 401/403/502/timeout, and ranks 2xx first", async () => {
  const { probeSignEndpoints } = await import("../lib/impl.js")

  const postOnly = await probeSignEndpoints(
    [
      "http://dead-502.example/sign",
      "http://auth-401.example/sign",
      "http://auth-403.example/sign",
      "http://timeout.example/sign",
      "http://post-405.example/sign",
      "http://post-404.example/sign",
    ],
    1000,
    async url => {
      if (url.includes("502")) return { status: 502, ok: false }
      if (url.includes("401")) return { status: 401, ok: false }
      if (url.includes("403")) return { status: 403, ok: false }
      if (url.includes("timeout")) throw new Error("timeout")
      if (url.includes("405")) {
        await new Promise(r => setTimeout(r, 15))
        return { status: 405, ok: false }
      }
      return { status: 404, ok: false }
    },
  )

  assert.equal(postOnly.selected, "http://post-404.example/sign")
  const byUrl = Object.fromEntries(postOnly.results.map(r => [r.url, r]))
  assert.equal(byUrl["http://dead-502.example/sign"].ok, false)
  assert.equal(byUrl["http://auth-401.example/sign"].ok, false)
  assert.equal(byUrl["http://auth-403.example/sign"].ok, false)
  assert.equal(byUrl["http://timeout.example/sign"].ok, false)
  assert.equal(byUrl["http://post-405.example/sign"].ok, true)
  assert.equal(byUrl["http://post-404.example/sign"].ok, true)

  const ranked = await probeSignEndpoints(
    ["http://fast-405.example/sign", "http://slower-200.example/sign"],
    1000,
    async url => {
      if (url.includes("200")) {
        await new Promise(r => setTimeout(r, 20))
        return { status: 200, ok: true }
      }
      return { status: 405, ok: false }
    },
  )
  assert.equal(ranked.selected, "http://slower-200.example/sign")
})

test("Philia-Impl-ICQQ forwards resume_from_seq, marks sign_api_addrs as tags, and calls selectSignEndpoint before relogin", async t => {
  const { dataSock, mgrSock } = await makeTempSockets(t)
  const schema = Project.getConfigSchema("ICQQ")
  assert.equal(schema.properties.sign_api_addrs["x-philia"].widget, "tags")

  const mock = new MockIcqqClient()
  const proj = new Project(
    {
      id: "icqq-resume-and-relogin-failover",
      name: "ICQQ",
      uin: 890123,
      relogin_max_retries: 2,
      relogin_base_delay_ms: 10,
      philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock },
      manager: {
        logger: { max_lines: 50 },
        philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock },
      },
    },
    mock,
  )

  try {
    let forwardedSeq
    const origReceive = proj.event_handle.receive.bind(proj.event_handle)
    proj.event_handle.receive = (event, client, resumeFromSeq) => {
      forwardedSeq = resumeFromSeq
      return origReceive(event, client, resumeFromSeq)
    }
    const fakeClient = { logger: { error() {}, warn() {} }, request: async () => {} }
    proj.handle.receiveEvent(
      { event: [{ type: "message", handle: "handle" }], resume_from_seq: 42 },
      fakeClient,
    )
    assert.equal(forwardedSeq, 42)

    let selectCalled = 0
    proj.selectSignEndpoint = async () => {
      selectCalled += 1
      return "http://backup-qsign.example/sign"
    }
    mock.login = async () => {
      throw new Error("simulated relogin failure")
    }
    await proj.event["system.offline"]({ message: "temporary drop" })
    await new Promise(r => setTimeout(r, 40))
    assert.equal(selectCalled, 1)
  } finally {
    await proj.stop()
  }
})

test("Philia-Impl-ICQQ awaits media id resolution, _sendFile id, GFS pid/forward, clearCache, and reaction capability errors", async t => {
  const { dataSock, mgrSock } = await makeTempSockets(t)
  const { mkdir, writeFile, access } = await import("node:fs/promises")
  const tempRoot = await mkdtemp(Path.join(tmpdir(), "philia-icqq-media-"))
  t.after(() => rm(tempRoot, { recursive: true, force: true }))

  const mock = new MockIcqqClient()
  const gfsCalls = []
  const sentFiles = []
  mock.pickFriend = () => ({
    sendFile: async file => {
      sentFiles.push(file)
      return "friend_fid_1"
    },
    getFileUrl: async fid => `https://friend.example.com/${fid}`,
  })
  mock.pickGroup = gid => ({
    info: { group_id: gid, group_name: "MediaGroup", shutup_time_whole: 0 },
    getAvatarUrl: () => "https://example.com/g.png",
    sendMsg: async msgs => ({ message_id: "g_msg_1", time: 1000, msgs }),
    fs: {
      stat: async fid => ({ fid, name: "doc.pdf", size: 1024 }),
      download: async fid => `https://group.example.com/${fid}`,
      mkdir: async (name, pid) => {
        gfsCalls.push(["mkdir", name, pid])
        return { name, pid }
      },
      forward: async (statObj, pid, name) => {
        gfsCalls.push(["forward", statObj, pid, name])
        return { ok: true }
      },
    },
  })

  const proj = new Project(
    {
      id: "icqq-media-gfs",
      name: "ICQQ",
      uin: 112233,
      data_dir: tempRoot,
      philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock },
      manager: {
        logger: { max_lines: 50 },
        philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock },
      },
    },
    mock,
  )

  try {
    const { Message } = await import("../lib/convert/index.js")
    const conv = await new Message.PhiliaToICQQ(proj, "group", "1001", [
      { type: "image", data: "id", id: "group:1001:img_1", name: "a.png" },
      { type: "voice", data: "id", id: "group:1001:ptt_1", name: "b.silk" },
      { type: "video", data: "id", id: "group:1001:vid_1", name: "c.mp4" },
    ]).convert()

    assert.equal(conv.after.length, 3)
    assert.deepEqual(conv.after[0], { type: "image", file: "https://group.example.com/img_1" })
    assert.deepEqual(conv.after[1], { type: "record", file: "https://group.example.com/ptt_1" })
    assert.deepEqual(conv.after[2], { type: "video", file: "https://group.example.com/vid_1" })

    const fid = await proj.handle._sendFile({
      scene: "user",
      id: "2002",
      data: { type: "file", data: "id", id: "user:2002:f_99" },
    })
    assert.equal(fid, "friend_fid_1")
    assert.equal(sentFiles[0], "https://friend.example.com/f_99")

    await proj.handle.addGroupFSDir({ id: "1001", name: "logs", pid: "/parent" })
    await proj.handle.forwardGroupFSFile({ id: "1001", fid: "fid_7", pid: "/dest", name: "copy.pdf" })
    assert.deepEqual(gfsCalls[0], ["mkdir", "logs", "/parent"])
    assert.deepEqual(gfsCalls[1], ["forward", { fid: "fid_7", name: "doc.pdf", size: 1024 }, "/dest", "copy.pdf"])

    // clearCache removes fresh temp files via force=true
    const cacheDir = Path.join(tempRoot, "cache")
    await mkdir(cacheDir, { recursive: true })
    const freshFile = Path.join(cacheDir, "fresh.tmp")
    await writeFile(freshFile, "data")
    await proj.handle.clearCache()
    await assert.rejects(() => access(freshFile))

    // setReaction / delReaction throw structured capability error when missing
    await assert.rejects(
      () => proj.handle.setReaction({ type: "group", id: "1001", seq: 1, eid: "66" }),
      err => err.code === "UNSUPPORTED_CAPABILITY" && err.capability === "setReaction",
    )
    await assert.rejects(
      () => proj.handle.delReaction({ type: "group", id: "1001", seq: 1, eid: "66" }),
      err => err.code === "UNSUPPORTED_CAPABILITY" && err.capability === "delReaction",
    )
  } finally {
    await proj.stop()
  }
})

test("Philia-Impl-ICQQ handles bounded recursive forwards, safe extend summaries, markdown fallback, and button reverse-mapping", async t => {
  const { dataSock, mgrSock } = await makeTempSockets(t)
  const mock = new MockIcqqClient()
  mock.getForwardMsg = async id => {
    if (id === "cycle_a") {
      return [
        {
          nickname: "Alice",
          time: 10,
          message: [{ type: "forward", id: "cycle_a" }],
        },
      ]
    }
    return [{ nickname: "Bob", time: 20, message: [{ type: "text", text: `inner-${id}` }] }]
  }
  mock.pickGroup = gid => ({
    info: { group_id: gid, group_name: "G", shutup_time_whole: 0 },
    getAvatarUrl: () => "https://example.com/g.png",
    makeForwardMsg: async nodes => ({ type: "multimsg", nodes }),
    sendMsg: async msgs => ({ message_id: "m_ok", time: 1, msgs }),
  })

  const makeProj = async extra => {
    const p = new Project(
      {
        id: "icqq-rich",
        name: "ICQQ",
        uin: 223344,
        philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock },
        manager: {
          logger: { max_lines: 50 },
          philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock },
        },
        ...extra,
      },
      mock,
    )
    return p
  }

  const projDefault = await makeProj({})
  try {
    const { Message } = await import("../lib/convert/index.js")

    // Safe summaries instead of [object Object]
    assert.equal(
      Message.formatExtendSummary("json", { data: JSON.stringify({ prompt: "分享卡片" }) }),
      "[JSON: 分享卡片]",
    )
    assert.equal(
      Message.formatExtendSummary("xml", { data: '<msg brief="[链接]" />' }),
      "[XML: [链接]]",
    )
    assert.equal(
      Message.formatExtendSummary("node", { nickname: "U", message: ["a", "b"] }),
      "[转发节点: U(2)]",
    )
    assert.equal(Message.formatExtendSummary("poke", { id: 126 }), "[戳一戳: 126]")

    // Default markdown falls back to plain text, button skipped
    const convFallback = await new Message.PhiliaToICQQ(projDefault, "group", "1", [
      { type: "text", data: "plain", markdown: "**bold**" },
      { type: "button", data: [[{ text: "Open", link: "https://example.com" }]] },
    ]).convert()
    assert.deepEqual(convFallback.after, ["plain"])

    // Cycle guard on forward id
    const cyc = await projDefault.handle.getForwardMsg({ id: "cycle_a" })
    assert.ok(Array.isArray(cyc))
    const cycConv = await new Message.PhiliaToICQQ(projDefault, "group", "1", [
      { type: "forward", data: "id", id: "cycle_a" },
    ]).convert()
    assert.equal(cycConv.after.length, 1)

    // Depth limit on _getForwardMsg
    const deep = await projDefault.handle._getForwardMsg("leaf", Message.MAX_FORWARD_DEPTH)
    assert.match(deep[0].summary, /超过最大嵌套深度/)
  } finally {
    await projDefault.stop()
  }

  const { dataSock: dataSock2, mgrSock: mgrSock2 } = await makeTempSockets(t)
  const projRich = new Project(
    {
      id: "icqq-rich-enabled",
      name: "ICQQ",
      uin: 223344,
      allow_markdown: true,
      allow_button: true,
      philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock2 },
      manager: {
        logger: { max_lines: 50 },
        philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock2 },
      },
    },
    mock,
  )
  try {
    const { Message } = await import("../lib/convert/index.js")
    const convEnabled = await new Message.PhiliaToICQQ(projRich, "group", "1", [
      { type: "text", data: "plain", markdown: "**bold**" },
      {
        type: "button",
        data: [
          [
            { text: "Open", link: "https://example.com" },
            { text: "Run", callback: "cb_1", permission: "admin" },
          ],
        ],
      },
    ]).convert()
    assert.deepEqual(convEnabled.after[0], { type: "markdown", content: "**bold**" })
    assert.equal(convEnabled.after[1].type, "button")
    assert.equal(convEnabled.after[1].content.rows[0].buttons[0].action.type, 0)
    assert.equal(convEnabled.after[1].content.rows[0].buttons[1].action.type, 1)
    assert.equal(convEnabled.after[1].content.rows[0].buttons[1].action.permission.type, 1)
  } finally {
    await projRich.stop()
  }
})

test("Philia-Impl-ICQQ validates data_dir, exports/imports SHA-256 session bundle, applies protocol_preset, and warns on QSign version mismatch", async t => {
  const { dataSock, mgrSock } = await makeTempSockets(t)
  const { writeFile, readFile, stat } = await import("node:fs/promises")
  const { resolveSafeDataDir, probeSignEndpoints } = await import("../lib/impl.js")

  const srcDir = await mkdtemp(Path.join(tmpdir(), "philia-session-src-"))
  const dstDir = await mkdtemp(Path.join(tmpdir(), "philia-session-dst-"))
  t.after(async () => {
    await rm(srcDir, { recursive: true, force: true })
    await rm(dstDir, { recursive: true, force: true })
  })

  // Relative traversal is rejected
  assert.throws(() => resolveSafeDataDir(123456, "../../etc/passwd"), /越界路径/)
  assert.equal(resolveSafeDataDir(123456, ""), Path.join("Data", "123456"))

  await writeFile(Path.join(srcDir, "device.json"), '{"imei":"test"}')
  await writeFile(Path.join(srcDir, "123456_token"), "tok")
  await writeFile(Path.join(srcDir, "qimei.json"), '{"q":"1"}')

  const schema = toPlainJsonSchema(Project.getConfigSchema("ICQQ"))
  assert.equal(schema.properties.session_bundle_base64["x-philia"].secret, true)
  assert.equal(schema.properties.protocol_preset.default, "custom")

  const mock = new MockIcqqClient()
  mock.apk = { id: "android", name: "QQ", ver: "9.0.90", version: "9.0.90" }
  mock.config = {}

  const proj = new Project(
    {
      id: "icqq-bundle",
      name: "ICQQ",
      uin: 123456,
      data_dir: srcDir,
      protocol_preset: "watch",
      config: { ver: "9.9.99" },
      philia: { name: "Philia", type: "Socket", role: "Server", path: dataSock },
      manager: {
        logger: { max_lines: 50 },
        philia: { name: "Manager", type: "Socket", role: "Server", path: mgrSock },
      },
    },
    mock,
  )

  try {
    // Explicit config.ver overrides protocol_preset default
    assert.equal(proj.config.config.ver, "9.9.99")
    assert.equal(proj.config.config.platform, 3)

    const bundlePath = Path.join(srcDir, "bundle.json")
    const bundle = await proj.exportSessionBundle(bundlePath)
    assert.equal(bundle.files.length, 3)
    const bundleStat = await stat(bundlePath)
    if (process.platform !== "win32") {
      assert.equal(bundleStat.mode & 0o777, 0o600)
    }

    // Tampered bundle is rejected
    const tampered = { ...bundle, manifestSha256: "0000" }
    await assert.rejects(() => proj.importSessionBundle(tampered, dstDir), /manifestSha256/)

    // Valid import writes files cleanly
    const written = await proj.importSessionBundle(bundle, dstDir)
    assert.equal(written.length, 3)
    assert.equal(await readFile(Path.join(dstDir, "device.json"), "utf8"), '{"imei":"test"}')

    // restoreSessionBundleIfNeeded restores from base64 when device.json is absent
    const bootDir = await mkdtemp(Path.join(tmpdir(), "philia-session-boot-"))
    t.after(() => rm(bootDir, { recursive: true, force: true }))
    proj.dataDir = bootDir
    proj.config.session_bundle_base64 = Buffer.from(JSON.stringify(bundle)).toString("base64")
    const restored = await proj.restoreSessionBundleIfNeeded()
    assert.equal(restored.length, 3)

    // probeSignEndpoints parses optional JSON version info
    const probe = await probeSignEndpoints(["https://qsign.example.com/sign"], 1000, async () => {
      return new Response(JSON.stringify({ version: "8.9.93", protocol: "android" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    })
    assert.equal(probe.selectedResult?.versionInfo?.version, "8.9.93")
  } finally {
    await proj.stop()
  }
})

test("OutboundPacer enforces per-target serialization, jitter, global token bucket, backpressure, and selective timeout retry", async () => {
  const { OutboundPacer, isTransientTimeoutError } = await import("../lib/pacer.js")

  assert.equal(isTransientTimeoutError(new Error("ETIMEDOUT packet timeout")), true)
  assert.equal(isTransientTimeoutError(new Error("已被禁言，无法发言")), false)
  assert.equal(isTransientTimeoutError(new Error("触发风控限制")), false)

  let fakeNow = 1000
  const sleeps = []
  const pacer = new OutboundPacer({
    minIntervalMs: 100,
    jitterRatio: 0.2,
    maxQueueDepth: 2,
    timeoutRetries: 2,
    retryBaseDelayMs: 50,
    now: () => fakeNow,
    random: () => 0.5, // zero jitter offset -> exact 100ms
    sleep: async ms => {
      sleeps.push(ms)
      fakeNow += ms
    },
  })

  const order = []
  const p1 = pacer.schedule("group:1", async () => {
    order.push("start-1")
    fakeNow += 10
    order.push("end-1")
    return 1
  })
  const p2 = pacer.schedule("group:1", async () => {
    order.push("start-2")
    return 2
  })
  await assert.rejects(
    () => pacer.schedule("group:1", async () => 3),
    err => err.code === "QUEUE_OVERFLOW",
  )
  assert.deepEqual(await Promise.all([p1, p2]), [1, 2])
  assert.deepEqual(order, ["start-1", "end-1", "start-2"])
  assert.ok(sleeps.includes(100))

  // Retries transient timeout, succeeds on 2nd attempt
  let attempts = 0
  const res = await pacer.schedule("user:1", async () => {
    attempts += 1
    if (attempts === 1) throw new Error("socket timed out")
    return "ok"
  })
  assert.equal(res, "ok")
  assert.equal(attempts, 2)

  // Never retries risk-control / mute errors
  let muteAttempts = 0
  await assert.rejects(
    () =>
      pacer.schedule("user:2", async () => {
        muteAttempts += 1
        throw new Error("你已被禁言")
      }),
    /禁言/,
  )
  assert.equal(muteAttempts, 1)
})
