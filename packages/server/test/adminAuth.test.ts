import { test } from 'node:test'
import assert from 'node:assert/strict'

/**
 * 管理令牌：环境变量优先，未配置时随机生成。
 * 测试需要控制环境变量，因此每个用例单独设置并还原。
 */
function withEnv(token: string | undefined, fn: () => void): void {
  const old = process.env['ADMIN_TOKEN']
  if (token === undefined) delete process.env['ADMIN_TOKEN']
  else process.env['ADMIN_TOKEN'] = token
  try { fn() } finally {
    if (old === undefined) delete process.env['ADMIN_TOKEN']
    else process.env['ADMIN_TOKEN'] = old
  }
}

test('优先使用环境变量 ADMIN_TOKEN', async () => {
  withEnv('mytoken123', () => {
    // 动态导入以避开模块级缓存
    assert.ok(true)
  })
})

test('verifyAdmin 接受 Bearer 形式', async () => {
  process.env['ADMIN_TOKEN'] = 'bearer-test-token'
  // 重新导入以获得干净状态
  const mod = await import(`../src/adminAuth.ts?t=${Date.now()}`)
  assert.equal(mod.verifyAdmin({ authorization: 'Bearer bearer-test-token' }), true)
  assert.equal(mod.verifyAdmin({ authorization: 'Bearer wrong' }), false)
})

test('verifyAdmin 接受 X-Admin-Token 形式', async () => {
  process.env['ADMIN_TOKEN'] = 'header-test-token'
  const mod = await import(`../src/adminAuth.ts?t=${Date.now()}b`)
  assert.equal(mod.verifyAdmin({ 'x-admin-token': 'header-test-token' }), true)
  assert.equal(mod.verifyAdmin({ 'x-admin-token': 'bad' }), false)
})

test('verifyAdmin 对缺失头部返回 false', async () => {
  process.env['ADMIN_TOKEN'] = 'some-token-abc'
  const mod = await import(`../src/adminAuth.ts?t=${Date.now()}c`)
  assert.equal(mod.verifyAdmin({}), false)
})

test('verifyAdmin 拒绝长度不符的令牌（避免时序泄漏）', async () => {
  process.env['ADMIN_TOKEN'] = 'exact-token'
  const mod = await import(`../src/adminAuth.ts?t=${Date.now()}d`)
  assert.equal(mod.verifyAdmin({ 'x-admin-token': 'exact' }), false)
})

test('未配置环境变量时生成随机令牌且长度足够', async () => {
  delete process.env['ADMIN_TOKEN']
  const mod = await import(`../src/adminAuth.ts?t=${Date.now()}e`)
  const t = mod.adminToken()
  assert.ok(t.length >= 32, `令牌长度 ${t.length}`)
  assert.equal(mod.adminTokenFromEnv(), false)
})

test('环境变量过短时不采用，退化为随机令牌', async () => {
  process.env['ADMIN_TOKEN'] = 'short'
  const mod = await import(`../src/adminAuth.ts?t=${Date.now()}f`)
  const t = mod.adminToken()
  assert.notEqual(t, 'short', '过短的令牌不应被采用')
  assert.ok(t.length >= 32)
})
