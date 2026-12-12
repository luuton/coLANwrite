import test from "node:test"
import assert from "node:assert/strict"
import { parseAdminTokenArg } from "../src/cli.ts"

test("支持 --admin-token 空格分隔", () => {
  assert.deepEqual(parseAdminTokenArg(["--admin-token", "long-token-1"]), { value: "long-token-1" })
})

test("支持 --admin-token=值", () => {
  assert.deepEqual(parseAdminTokenArg(["--admin-token=long-token-2"]), { value: "long-token-2" })
})

test("缺少值时报错", () => {
  assert.match(parseAdminTokenArg(["--admin-token"]).error ?? "", /需要一个值/)
  assert.match(parseAdminTokenArg(["--admin-token", "--port"]).error ?? "", /需要一个值/)
})

test("过短或过长时报错", () => {
  assert.match(parseAdminTokenArg(["--admin-token", "short"]).error ?? "", /至少 8 个字符/)
  assert.match(parseAdminTokenArg(["--admin-token=" + "x".repeat(129)]).error ?? "", /不能超过 128/)
})

test("未提供时返回空结果", () => {
  assert.deepEqual(parseAdminTokenArg([]), {})
  assert.deepEqual(parseAdminTokenArg(["--port", "8443"]), {})
})
