import test from "node:test"
import assert from "node:assert/strict"
import { ClientLogger } from "../src/log.ts"

function capture() {
  const logger = new ClientLogger([], new Set(), "app", false)
  return logger
}

test("记录级别、scope 与 detail", () => {
  const logger = capture()
  logger.child("collab").warn("provider-create-failed", "缺少 serverUrl")
  const [entry] = logger.snapshot()
  assert.equal(entry!.level, "warn")
  assert.equal(entry!.scope, "app.collab")
  assert.equal(entry!.message, "provider-create-failed")
  assert.equal(entry!.detail, "缺少 serverUrl")
})

test("环形缓冲只保留最近 200 条", () => {
  const logger = capture()
  for (let i = 0; i < 205; i++) logger.info("line-" + i)
  const entries = logger.snapshot()
  assert.equal(entries.length, 200)
  assert.equal(entries[0]!.message, "line-5")
  assert.equal(entries[199]!.message, "line-204")
})

test("clear 清空并通知订阅者", () => {
  const logger = capture()
  let notified = 0
  const off = logger.subscribe(() => { notified++ })
  logger.info("a")
  logger.clear()
  assert.equal(logger.snapshot().length, 0)
  assert.equal(notified, 2)
  off()
})
