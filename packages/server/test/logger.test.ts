import test from "node:test"
import assert from "node:assert/strict"
import { Logger } from "../src/logger.ts"

function capture(options: ConstructorParameters<typeof Logger>[0] = {}) {
  const lines: Array<{ line: string; level: string }> = []
  const logger = new Logger({
    ...options,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    write: (line, level) => lines.push({ line, level }),
  })
  return { logger, lines }
}

test("级别过滤：info 下不输出 debug", () => {
  const { logger, lines } = capture({ level: "info", format: "text" })
  logger.debug("hidden")
  logger.info("visible")
  logger.warn("warned")
  logger.error("failed")
  assert.deepEqual(lines.map((l) => l.level), ["info", "warn", "error"])
})

test("文本格式包含时间、级别、scope、事件与字段", () => {
  const { logger, lines } = capture({ level: "debug", format: "text" })
  logger.info("room-created", { room: "ABC123", users: 2, ok: true })
  assert.equal(
    lines[0]!.line,
    "2026-01-02T03:04:05.000Z INFO app room-created room=ABC123 users=2 ok=true"
  )
})

test("敏感字段脱敏：password / token / ownerToken / authorization", () => {
  const { logger, lines } = capture({ level: "debug", format: "json" })
  logger.warn("auth-denied", {
    password: "secret-pass",
    token: "secret-token",
    ownerToken: "owner",
    Authorization: "Bearer x",
    hasPassword: true,
    room: "ABC123",
  })
  const entry = JSON.parse(lines[0]!.line) as Record<string, unknown>
  assert.equal(entry["password"], "[redacted]")
  assert.equal(entry["token"], "[redacted]")
  assert.equal(entry["ownerToken"], "[redacted]")
  assert.equal(entry["Authorization"], "[redacted]")
  // 布尔是元信息，不是密钥内容
  assert.equal(entry["hasPassword"], true)
  assert.equal(entry["room"], "ABC123")
})

test("错误对象只输出 name/message/code，不带栈", () => {
  const { logger, lines } = capture({ level: "debug", format: "json" })
  const error = Object.assign(new Error("文件被占用"), { code: "EBUSY" })
  logger.error("store-save-failed", { room: "ABC123", error })
  const entry = JSON.parse(lines[0]!.line) as Record<string, unknown>
  assert.deepEqual(entry["error"], { name: "Error", message: "文件被占用", code: "EBUSY" })
  assert.ok(!lines[0]!.line.includes("at "))
})

test("child 追加 scope，错误写 error 级别", () => {
  const { logger, lines } = capture({ level: "debug", format: "text" })
  const auth = logger.child("auth")
  auth.warn("denied", { room: "ABC123" })
  assert.match(lines[0]!.line, /WARN app\.auth denied room=ABC123$/)
  assert.equal(lines[0]!.level, "warn")
})

test("文本字段含空格时加引号，避免破坏 key=value 结构", () => {
  const { logger, lines } = capture({ level: "debug", format: "text" })
  logger.warn("bad-request", { reason: "payload too large" })
  assert.match(lines[0]!.line, /reason="payload too large"$/)
})
