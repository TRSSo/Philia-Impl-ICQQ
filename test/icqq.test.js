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
