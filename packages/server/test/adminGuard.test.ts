import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import {
  clientAddressForPolicy,
  isAdminNetworkAllowed,
  type AdminGuardRequest,
} from '../src/adminGuard.ts'
import { handleApi } from '../src/http-api.ts'
import { adminToken } from '../src/adminAuth.ts'
import { registry } from '../src/room.ts'

function fakeGuardReq(
  remoteAddress?: string | null,
  forwarded?: string | string[]
): AdminGuardRequest {
  return {
    headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
    socket: remoteAddress === undefined ? undefined : { remoteAddress },
  }
}

// 仅使用 TEST-NET / 文档地址段与私有段，避免真实公网地址
const PUBLIC_V4 = '203.0.113.10'
const PUBLIC_V4_B = '198.51.100.7'
const PUBLIC_V6 = '2001:db8::1'

test('clientAddressForPolicy：直连取 socket，回环代理时取 XFF 第一段', () => {
  assert.equal(clientAddressForPolicy(fakeGuardReq('127.0.0.1')), '127.0.0.1')
  assert.equal(clientAddressForPolicy(fakeGuardReq('::1')), '::1')
  assert.equal(clientAddressForPolicy(fakeGuardReq('::ffff:127.0.0.1')), '127.0.0.1')
  assert.equal(clientAddressForPolicy(fakeGuardReq('::FFFF:7F00:1')), '127.0.0.1')

  // 本机反向代理：使用 XFF 第一段
  assert.equal(
    clientAddressForPolicy(fakeGuardReq('127.0.0.1', `${PUBLIC_V4}, 127.0.0.1`)),
    PUBLIC_V4
  )
  assert.equal(
    clientAddressForPolicy(fakeGuardReq('::1', '192.168.1.50')),
    '192.168.1.50'
  )
  assert.equal(
    clientAddressForPolicy(fakeGuardReq('127.0.0.1', ['10.0.0.8, 127.0.0.1'])),
    '10.0.0.8'
  )

  // 非回环 socket 不信任 XFF
  assert.equal(
    clientAddressForPolicy(fakeGuardReq('192.168.1.5', PUBLIC_V4)),
    '192.168.1.5'
  )
  assert.equal(
    clientAddressForPolicy(fakeGuardReq(PUBLIC_V4, '192.168.1.5')),
    PUBLIC_V4
  )

  // 缺失或非法地址返回 null
  assert.equal(clientAddressForPolicy(fakeGuardReq()), null)
  assert.equal(clientAddressForPolicy(fakeGuardReq(null)), null)
  assert.equal(clientAddressForPolicy(fakeGuardReq('')), null)
  assert.equal(clientAddressForPolicy(fakeGuardReq('unknown')), null)
  assert.equal(clientAddressForPolicy(fakeGuardReq('999.1.1.1')), null)
  assert.equal(clientAddressForPolicy(fakeGuardReq('127.0.0.1', '')), null)
  assert.equal(clientAddressForPolicy(fakeGuardReq('127.0.0.1', 'not-an-ip')), null)
})

test('isAdminNetworkAllowed：默认只允许环回/私有/链路本地/ULA 与 IPv4-mapped', () => {
  const env: Record<string, string | undefined> = {}
  for (const addr of [
    '127.0.0.1',
    '127.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.0.1',
    '192.168.255.254',
    '169.254.1.1',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:10.1.2.3',
    '::ffff:192.168.1.9',
    '::ffff:7f00:1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fdff::1',
    'fe80::1',
    'fe80::1%eth0',
  ]) {
    assert.equal(isAdminNetworkAllowed(fakeGuardReq(addr), env), true, `应允许 ${addr}`)
  }

  for (const addr of [
    PUBLIC_V4,
    PUBLIC_V4_B,
    '172.15.255.255',
    '172.32.0.1',
    '192.169.0.1',
    '169.255.0.1',
    '100.64.0.1', // 运营商级 NAT，不在允许范围
    '0.0.0.0',
    '::ffff:203.0.113.10',
    '2001:db8::1',
    '3fff::1', // 文档保留地址段
    'fec0::1', // 已废弃的站点本地地址，不在 fe80::/10 内
  ]) {
    assert.equal(isAdminNetworkAllowed(fakeGuardReq(addr), env), false, `应拒绝 ${addr}`)
  }
})

test('isAdminNetworkAllowed：回环代理后的公网客户端被拒绝，私网客户端允许', () => {
  const env: Record<string, string | undefined> = {}
  // 本机 Nginx 转发公网客户端 -> 必须拒绝
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('127.0.0.1', PUBLIC_V4), env), false)
  assert.equal(
    isAdminNetworkAllowed(fakeGuardReq('127.0.0.1', `${PUBLIC_V6}, 127.0.0.1`), env),
    false
  )
  // 第一段是公网、后面是私网，仍以第一段为准
  assert.equal(
    isAdminNetworkAllowed(fakeGuardReq('127.0.0.1', `${PUBLIC_V4}, 192.168.1.20`), env),
    false
  )
  // 私网客户端经本机代理允许
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('127.0.0.1', '192.168.1.50'), env), true)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('::1', '10.0.0.7'), env), true)
  // 直连公网即使伪造 XFF 为私网也拒绝
  assert.equal(isAdminNetworkAllowed(fakeGuardReq(PUBLIC_V4, '127.0.0.1'), env), false)
  // 缺失/非法地址拒绝
  assert.equal(isAdminNetworkAllowed(fakeGuardReq(undefined, undefined), env), false)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('garbage'), env), false)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('127.0.0.1', 'garbage'), env), false)
})

test('isAdminNetworkAllowed：ADMIN_ALLOW_PUBLIC=1 放行，仅精确等于 1 生效', () => {
  assert.equal(
    isAdminNetworkAllowed(fakeGuardReq(PUBLIC_V4), { ADMIN_ALLOW_PUBLIC: '1' }),
    true
  )
  assert.equal(
    isAdminNetworkAllowed(fakeGuardReq('garbage'), { ADMIN_ALLOW_PUBLIC: '1' }),
    true
  )
  assert.equal(
    isAdminNetworkAllowed(fakeGuardReq(PUBLIC_V4), { ADMIN_ALLOW_PUBLIC: 'true' }),
    false
  )
  assert.equal(
    isAdminNetworkAllowed(fakeGuardReq(PUBLIC_V4), { ADMIN_ALLOW_PUBLIC: '0' }),
    false
  )
})

test('isAdminNetworkAllowed：ADMIN_ALLOWED_IPS / ADMIN_ALLOWED_CIDRS 白名单', () => {
  const ipEnv = { ADMIN_ALLOWED_IPS: `${PUBLIC_V4}, ${PUBLIC_V6}` }
  assert.equal(isAdminNetworkAllowed(fakeGuardReq(PUBLIC_V4), ipEnv), true)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq(PUBLIC_V6), ipEnv), true)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq(PUBLIC_V4_B), ipEnv), false)
  // IPv4-mapped 公网地址按 IPv4 匹配
  assert.equal(
    isAdminNetworkAllowed(fakeGuardReq('::ffff:203.0.113.10'), ipEnv),
    true
  )

  const cidrEnv = {
    ADMIN_ALLOWED_CIDRS: '203.0.113.0/24, 192.0.2.128/25, 2001:db8::/32',
  }
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('203.0.113.255'), cidrEnv), true)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('203.0.113.0'), cidrEnv), true)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('203.0.114.0'), cidrEnv), false)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('192.0.2.200'), cidrEnv), true)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('192.0.2.100'), cidrEnv), false)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('2001:db8:ffff::1'), cidrEnv), true)
  assert.equal(isAdminNetworkAllowed(fakeGuardReq('2001:db9::1'), cidrEnv), false)

  // 非法白名单条目被忽略，不抛错也不放宽
  const invalidEnv = {
    ADMIN_ALLOWED_IPS: 'not-an-ip, 203.0.113.10/99',
    ADMIN_ALLOWED_CIDRS: '203.0.113.0/33, 2001:db8::/129, garbage',
  }
  assert.equal(isAdminNetworkAllowed(fakeGuardReq(PUBLIC_V4), invalidEnv), false)
  // 精确地址也可写在 CIDR 变量、CIDR 也可写在 IPS 变量
  assert.equal(
    isAdminNetworkAllowed(fakeGuardReq(PUBLIC_V4), { ADMIN_ALLOWED_CIDRS: PUBLIC_V4 }),
    true
  )
  assert.equal(
    isAdminNetworkAllowed(fakeGuardReq('203.0.113.99'), { ADMIN_ALLOWED_IPS: '203.0.113.0/24' }),
    true
  )
})

// ---- http-api 集成测试辅助 ----

interface FakeResponseState {
  status: number
  headers: Record<string, string>
  body: string
}

function createFakeResponse(): { res: ServerResponse; state: FakeResponseState } {
  const state: FakeResponseState = { status: 0, headers: {}, body: '' }
  let sent = false
  const res = {
    get headersSent() {
      return sent
    },
    writeHead(status: number, headers?: Record<string, string | number | string[]>) {
      state.status = status
      sent = true
      if (headers) {
        for (const [key, value] of Object.entries(headers)) {
          state.headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
        }
      }
      return res
    },
    end(chunk?: unknown) {
      sent = true
      if (chunk !== undefined) state.body += typeof chunk === 'string' ? chunk : String(chunk)
      return res
    },
    setHeader(name: string, value: string | number | string[]) {
      state.headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value)
    },
    getHeader(name: string) {
      return state.headers[name.toLowerCase()]
    },
  }
  return { res: res as unknown as ServerResponse, state }
}

function createFakeRequest(options: {
  method?: string
  remoteAddress?: string
  forwarded?: string
  headers?: Record<string, string>
  body?: unknown
}): IncomingMessage {
  const emitter = new EventEmitter()
  const req = emitter as unknown as IncomingMessage
  Object.assign(req, {
    method: options.method ?? 'GET',
    url: '/',
    headers: {
      ...(options.forwarded !== undefined ? { 'x-forwarded-for': options.forwarded } : {}),
      ...(options.headers ?? {}),
    },
    socket: { remoteAddress: options.remoteAddress },
  })
  if (options.body !== undefined) {
    const payload = JSON.stringify(options.body)
    // handleApi 内部有 await，需等监听器注册完成后再派发请求体
    setTimeout(() => {
      emitter.emit('data', Buffer.from(payload))
      emitter.emit('end')
    }, 0)
  }
  return req
}

async function callApi(
  pathname: string,
  options: {
    method?: string
    remoteAddress?: string
    forwarded?: string
    headers?: Record<string, string>
    body?: unknown
  } = {}
): Promise<{ status: number; headers: Record<string, string>; body: any }> {
  const { res, state } = createFakeResponse()
  const req = createFakeRequest(options)
  await handleApi(req, res, pathname)
  return { status: state.status, headers: state.headers, body: state.body ? JSON.parse(state.body) : null }
}

async function withEnvValue(
  name: string,
  value: string | undefined,
  fn: () => Promise<void>
): Promise<void> {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try {
    await fn()
  } finally {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
}

const token = adminToken()
const authHeaders = { authorization: `Bearer ${token}` }

test('http-api：/api/admin 及子路径对公网来源返回 403，内网/环回可进入鉴权', async () => {
  for (const path of ['/api/admin', '/api/admin/rooms', '/api/admin/unknown']) {
    const direct = await callApi(path, { remoteAddress: PUBLIC_V4 })
    assert.equal(direct.status, 403, `${path} 公网应 403`)
    assert.deepEqual(direct.body, { error: '管理接口仅允许内网或回环地址访问' })

    const viaProxy = await callApi(path, {
      remoteAddress: '127.0.0.1',
      forwarded: `${PUBLIC_V4}, 127.0.0.1`,
    })
    assert.equal(viaProxy.status, 403, `${path} 经本机代理的公网来源应 403`)
    assert.deepEqual(viaProxy.body, { error: '管理接口仅允许内网或回环地址访问' })
  }

  // 环回直连：未带令牌 401（已通过网络检查）；带令牌 200
  const noToken = await callApi('/api/admin/rooms', { remoteAddress: '127.0.0.1' })
  assert.equal(noToken.status, 401)
  const ok = await callApi('/api/admin/rooms', {
    remoteAddress: '127.0.0.1',
    headers: authHeaders,
  })
  assert.equal(ok.status, 200)

  // IPv4-mapped 环回 / 私网代理后的私网客户端允许
  const mapped = await callApi('/api/admin/verify', {
    remoteAddress: '::ffff:127.0.0.1',
    headers: authHeaders,
  })
  assert.equal(mapped.status, 200)
  const privateProxy = await callApi('/api/admin/verify', {
    remoteAddress: '127.0.0.1',
    forwarded: '192.168.1.60',
    headers: authHeaders,
  })
  assert.equal(privateProxy.status, 200)

  // ADMIN_ALLOW_PUBLIC=1 显式放开：公网请求通过网络检查进入鉴权（未带令牌 -> 401）
  await withEnvValue('ADMIN_ALLOW_PUBLIC', '1', async () => {
    const bypass = await callApi('/api/admin/rooms', { remoteAddress: PUBLIC_V4 })
    assert.equal(bypass.status, 401)
    const bypassOk = await callApi('/api/admin/rooms', {
      remoteAddress: PUBLIC_V4,
      headers: authHeaders,
    })
    assert.equal(bypassOk.status, 200)
  })
})

test('http-api：管理令牌连续失败触发 429 与 Retry-After，成功会清零计数', async () => {
  // 使用独立环回地址避免影响其他用例的封禁计数
  const ipA = '127.0.0.2'
  const wrongHeaders = { authorization: 'Bearer definitely-wrong-admin-token' }

  // 成功前的失败不累计：2 次失败后成功登录清零
  for (let i = 0; i < 2; i++) {
    const res = await callApi('/api/admin/verify', { remoteAddress: ipA, headers: wrongHeaders })
    assert.equal(res.status, 401)
  }
  const success = await callApi('/api/admin/verify', { remoteAddress: ipA, headers: authHeaders })
  assert.equal(success.status, 200)

  // 清零后重新累计 5 次失败（第 5 次触发封禁但仍返回 401）
  for (let i = 0; i < 5; i++) {
    const res = await callApi('/api/admin/verify', { remoteAddress: ipA, headers: wrongHeaders })
    assert.equal(res.status, 401, `第 ${i + 1} 次错误令牌应仍返回 401`)
  }
  const blocked = await callApi('/api/admin/verify', { remoteAddress: ipA, headers: wrongHeaders })
  assert.equal(blocked.status, 429)
  assert.deepEqual(blocked.body, { error: '管理令牌尝试过于频繁，请稍后再试' })
  assert.ok(Number(blocked.headers['retry-after']) > 0)

  // 封禁期间即使是正确令牌也拒绝
  const blockedCorrect = await callApi('/api/admin/verify', { remoteAddress: ipA, headers: authHeaders })
  assert.equal(blockedCorrect.status, 429)

  // 另一个 IP 不受影响
  const otherIp = await callApi('/api/admin/verify', { remoteAddress: '127.0.0.3', headers: authHeaders })
  assert.equal(otherIp.status, 200)
})

test('http-api：房间创建者凭证连续错误触发 429（close/title 共用同一房间键）', async () => {
  const ownerToken = 'room-owner-token-for-test'
  const ownerHash = await hashPassword(ownerToken, 'owner')
  const room = registry.allocate('凭证限流测试', null, ownerHash)
  assert.ok(room)
  const ip = '127.0.0.4'
  const path = `/api/rooms/${room.code}/close`
  const wrong = { ownerToken: 'wrong-owner-token' }

  for (let i = 0; i < 5; i++) {
    const res = await callApi(path, {
      method: 'POST',
      remoteAddress: ip,
      headers: { 'content-type': 'application/json' },
      body: wrong,
    })
    assert.equal(res.status, 403, `第 ${i + 1} 次错误凭证应仍返回 403`)
    assert.equal(res.body.error, '只有创建者可以关闭该房间')
  }

  const blocked = await callApi(path, {
    method: 'POST',
    remoteAddress: ip,
    headers: { 'content-type': 'application/json' },
    body: { ownerToken },
  })
  assert.equal(blocked.status, 429)
  assert.equal(blocked.body.error, '创建者凭证尝试过于频繁，请稍后再试')
  assert.ok(Number(blocked.headers['retry-after']) > 0)

  // title 路径使用同一 `${ip}|${code}` 键，也应处于冷却中
  const blockedTitle = await callApi(`/api/rooms/${room.code}/title`, {
    method: 'POST',
    remoteAddress: ip,
    headers: { 'content-type': 'application/json' },
    body: { ownerToken, title: '不应生效' },
  })
  assert.equal(blockedTitle.status, 429)
  assert.equal(registry.get(room.code)?.title, '凭证限流测试')
  registry.remove(room.name)
})
