import test from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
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
  const busy = Object.assign(new Error("替换失败"), { code: "EPERM", syscall: "rename" })
  logger.error("store-replace-failed", { error: busy })
  const second = JSON.parse(lines[1]!.line) as Record<string, unknown>
  assert.deepEqual(second["error"], { name: "Error", message: "替换失败", code: "EPERM", syscall: "rename" })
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

test("文件日志：自动创建父目录并追加脱敏后的 JSON 行", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "colanwrite-logger-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "nested", "app.log")
  const logger = new Logger({
    file,
    format: "json",
    level: "info",
    now: () => new Date("2026-01-02T03:04:05.000Z"),
  })
  logger.info("room-created", { room: "ABC123", ownerToken: "secret-owner" })
  logger.warn("auth-denied", { password: "secret-pass" })
  const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
  assert.equal(lines.length, 2)
  assert.equal(lines[0]!["event"], "room-created")
  assert.equal(lines[0]!["ownerToken"], "[redacted]")
  assert.equal(lines[1]!["password"], "[redacted]")
  assert.equal(readFileSync(file, "utf8").includes("secret-"), false)
})

test("文件日志按大小轮转并只保留指定历史文件数", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "colanwrite-logger-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "app.log")
  const logger = new Logger({
    file,
    format: "text",
    level: "info",
    maxFileBytes: 90,
    maxFiles: 2,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
  })
  for (let index = 0; index < 8; index++) logger.info("event-" + index, { n: index })

  const current = readFileSync(file, "utf8")
  const firstHistory = readFileSync(file + ".1", "utf8")
  const secondHistory = readFileSync(file + ".2", "utf8")
  assert.match(current, /event-7/)
  assert.match(firstHistory, /event-6/)
  assert.match(secondHistory, /event-5/)
  assert.equal(existsSync(file + ".3"), false, "超过 maxFiles 的旧日志需淘汰")
  assert.deepEqual(readdirSync(dir).sort(), ["app.log", "app.log.1", "app.log.2"])
  for (const content of [current, firstHistory, secondHistory]) {
    assert.ok(Buffer.byteLength(content, "utf8") <= 90 || content.trim().split("\n").length === 1)
  }
})

test("文件日志 maxFiles=0 时轮转改为截断，child 共享同一写入器", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "colanwrite-logger-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "app.log")
  const logger = new Logger({
    file,
    format: "text",
    level: "info",
    maxFileBytes: 70,
    maxFiles: 0,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
  })
  logger.info("first-entry", { pad: "x".repeat(60) })
  logger.child("child").info("second-entry", { pad: "y".repeat(60) })
  const content = readFileSync(file, "utf8")
  assert.match(content, /second-entry/)
  assert.equal(content.includes("first-entry"), false)
  assert.equal(existsSync(file + ".1"), false)
  assert.deepEqual(readdirSync(dir), ["app.log"])
})
