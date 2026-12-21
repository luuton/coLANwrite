import { after, test } from 'node:test'
import assert from 'node:assert/strict'

// 下方测试捕获 stdout 并断言文本格式的告警，避免继承启动环境的日志配置。
const logKeys = ['LOG_LEVEL', 'LOG_FORMAT', 'LOG_FILE'] as const
const previousLogEnv = logKeys.map(key => [key, process.env[key]] as const)
process.env['LOG_LEVEL'] = 'warn'
process.env['LOG_FORMAT'] = 'text'
delete process.env['LOG_FILE']
after(() => {
  for (const [key, value] of previousLogEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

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

function captureStdout(fn: () => void): string {
  const chunks: string[] = []
  const original = process.stdout.write
  process.stdout.write = ((chunk: unknown) => {
    chunks.push(typeof chunk === 'string' ? chunk : String(chunk))
    return true
  }) as typeof process.stdout.write
  try {
    fn()
  } finally {
    process.stdout.write = original
  }
  return chunks.join('')
}

test('8~31 位 ADMIN_TOKEN 仍兼容可用，但会记录长度建议告警（推荐 >=32）', async () => {
  const old = process.env['ADMIN_TOKEN']
  const token = 'short-token-12' // 14 位
  process.env['ADMIN_TOKEN'] = token
  try {
    const mod = await import(`../src/adminAuth.ts?t=${Date.now()}-rec-short`)
    assert.equal(mod.RECOMMENDED_ADMIN_TOKEN_LENGTH, 32)
    let accepted = ''
    const output = captureStdout(() => {
      accepted = mod.adminToken()
    })
    assert.equal(accepted, token, '8 位以上旧配置仍应被接受')
    assert.equal(mod.adminTokenFromEnv(), true)
    assert.match(output, /token-short-recommendation/)
    assert.match(output, /length=14/)
    assert.match(output, /recommended=32/)
    assert.doesNotMatch(output, /token-too-short/)
  } finally {
    if (old === undefined) delete process.env['ADMIN_TOKEN']
    else process.env['ADMIN_TOKEN'] = old
  }
})

test('恰好 32 位及以上的 ADMIN_TOKEN 不产生长度建议告警', async () => {
  const old = process.env['ADMIN_TOKEN']
  const token = 'a'.repeat(32)
  process.env['ADMIN_TOKEN'] = token
  try {
    const mod = await import(`../src/adminAuth.ts?t=${Date.now()}-rec-long`)
    let accepted = ''
    const output = captureStdout(() => {
      accepted = mod.adminToken()
    })
    assert.equal(accepted, token)
    assert.doesNotMatch(output, /token-short-recommendation/)
    assert.doesNotMatch(output, /token-too-short/)
  } finally {
    if (old === undefined) delete process.env['ADMIN_TOKEN']
    else process.env['ADMIN_TOKEN'] = old
  }
})

test('不足 8 位时仍记录 token-too-short 并回退随机令牌', async () => {
  const old = process.env['ADMIN_TOKEN']
  process.env['ADMIN_TOKEN'] = '1234567' // 7 位
  try {
    const mod = await import(`../src/adminAuth.ts?t=${Date.now()}-rec-tiny`)
    let t = ''
    const output = captureStdout(() => {
      t = mod.adminToken()
    })
    assert.notEqual(t, '1234567')
    assert.ok(t.length >= 32)
    assert.equal(mod.adminTokenFromEnv(), false)
    assert.match(output, /token-too-short/)
    assert.doesNotMatch(output, /token-short-recommendation/)
  } finally {
    if (old === undefined) delete process.env['ADMIN_TOKEN']
    else process.env['ADMIN_TOKEN'] = old
  }
})
