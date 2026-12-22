import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  getEnrollAdminToken,
  rememberEnrollAdminToken,
  forgetEnrollAdminToken,
} from '../src/ui/Enroll/adminTokenStore.ts'
import {
  adminRooms,
  loadAdminToken,
  saveAdminToken,
  verifyAdminToken,
} from '../src/api/rooms.ts'
import { getForm } from '../src/api/forms.ts'
import { fetchAdminEnrollState } from '../src/api/enroll.ts'
import { createExportJobClient } from '../src/api/exportJobs.ts'

function saveGlobal(t: TestContext, name: 'localStorage' | 'sessionStorage' | 'location'): void {
  const state = t as TestContext & { __credentialSavedGlobals?: Set<string> }
  if (!state.__credentialSavedGlobals) state.__credentialSavedGlobals = new Set()
  if (state.__credentialSavedGlobals.has(name)) return
  state.__credentialSavedGlobals.add(name)
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  })
}

function memoryStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    store,
    api: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
      removeItem: (k: string) => { store.delete(k) },
    },
  }
}

function installStorages(
  t: TestContext,
  initial: { local?: Record<string, string>; session?: Record<string, string> } = {},
) {
  saveGlobal(t, 'localStorage')
  saveGlobal(t, 'sessionStorage')
  const local = memoryStorage(initial.local)
  const session = memoryStorage(initial.session)
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: local.api })
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: session.api })
  return { local, session }
}

function setLocationHref(t: TestContext, href: string): void {
  saveGlobal(t, 'location')
  const url = new URL(href)
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: url.href, origin: url.origin, protocol: url.protocol },
  })
}

test('选课管理员凭证按规范化后端 origin 隔离，同一短码在不同 origin 互不覆盖', (t) => {
  installStorages(t)
  setLocationHref(t, 'https://app.example.test/?server=https://a.example.test')
  assert.equal(rememberEnrollAdminToken('ABC234', 'admin-token-a'), true)
  assert.equal(getEnrollAdminToken('abc234'), 'admin-token-a')

  setLocationHref(t, 'https://app.example.test/?server=https://b.example.test')
  assert.equal(getEnrollAdminToken('ABC234'), null, '切换 ?server= 不应读取上一 origin 的管理员凭证')
  assert.equal(rememberEnrollAdminToken('ABC234', 'admin-token-b'), true)
  assert.equal(getEnrollAdminToken('ABC234'), 'admin-token-b')

  setLocationHref(t, 'https://app.example.test/?server=https://a.example.test')
  assert.equal(getEnrollAdminToken('ABC234'), 'admin-token-a')
  forgetEnrollAdminToken('ABC234')
  assert.equal(getEnrollAdminToken('ABC234'), null)

  setLocationHref(t, 'https://app.example.test/?server=https://b.example.test')
  assert.equal(getEnrollAdminToken('ABC234'), 'admin-token-b')
})

test('选课管理员凭证保留旧无归属记录但不自动读取，写入与删除不触碰旧记录', (t) => {
  const legacy = { ABC234: { token: 'legacy-token', savedAt: 1 } }
  const { local, session } = installStorages(t, {
    local: { 'colanwrite:enrollAdminTokens': JSON.stringify(legacy) },
  })
  setLocationHref(t, 'https://app.example.test/?server=https://a.example.test')
  assert.equal(getEnrollAdminToken('ABC234'), null)
  assert.equal(rememberEnrollAdminToken('ABC234', 'new-token'), true)

  const afterWrite = JSON.parse(local.store.get('colanwrite:enrollAdminTokens')!) as Record<string, unknown>
  assert.deepEqual(afterWrite.ABC234, legacy.ABC234)

  forgetEnrollAdminToken('ABC234')
  const afterForget = JSON.parse(local.store.get('colanwrite:enrollAdminTokens')!) as Record<string, unknown>
  assert.deepEqual(afterForget.ABC234, legacy.ABC234)
  assert.equal(session.store.size, 0)
})

test('选课管理员凭证在损坏或不可写存储下安全降级', (t) => {
  installStorages(t, {
    local: { 'colanwrite:enrollAdminTokens': '{broken' },
  })
  setLocationHref(t, 'https://app.example.test/?server=https://a.example.test')
  assert.equal(getEnrollAdminToken('ABC234'), null)
  assert.equal(rememberEnrollAdminToken('ABC234', 'token'), true)
  assert.equal(getEnrollAdminToken('ABC234'), 'token')

  saveGlobal(t, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => { throw new Error('blocked') },
      setItem: () => { throw new Error('quota') },
      removeItem: () => { throw new Error('blocked') },
    },
  })
  assert.equal(getEnrollAdminToken('ABC234'), null)
  assert.equal(rememberEnrollAdminToken('ABC234', 'token'), false)
  assert.doesNotThrow(() => forgetEnrollAdminToken('ABC234'))
})

test('系统管理令牌按 origin 隔离，旧无归属令牌保留但不自动读取或发送', (t) => {
  const { local, session } = installStorages(t, {
    local: { 'colanwrite:adminToken': 'legacy-local-token' },
    session: { 'colanwrite:adminToken': 'legacy-session-token' },
  })
  setLocationHref(t, 'https://app.example.test/?server=https://a.example.test')
  assert.equal(loadAdminToken(), '')
  saveAdminToken('admin-a')
  assert.equal(loadAdminToken(), 'admin-a')

  setLocationHref(t, 'https://app.example.test/?server=https://b.example.test')
  assert.equal(loadAdminToken(), '', '切换 ?server= 不应携带上一 origin 的管理令牌')
  saveAdminToken('admin-b')
  assert.equal(loadAdminToken(), 'admin-b')

  setLocationHref(t, 'https://app.example.test/?server=https://a.example.test')
  assert.equal(loadAdminToken(), 'admin-a')
  saveAdminToken('')
  assert.equal(loadAdminToken(), '')
  setLocationHref(t, 'https://app.example.test/?server=https://b.example.test')
  assert.equal(loadAdminToken(), 'admin-b')

  assert.equal(local.store.get('colanwrite:adminToken'), 'legacy-local-token')
  assert.equal(session.store.get('colanwrite:adminToken'), 'legacy-session-token')
})

test('系统管理令牌在异常存储下不抛错', (t) => {
  installStorages(t)
  saveGlobal(t, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: () => { throw new Error('blocked') },
      setItem: () => { throw new Error('quota') },
      removeItem: () => { throw new Error('blocked') },
    },
  })
  setLocationHref(t, 'https://app.example.test/?server=https://a.example.test')
  assert.equal(loadAdminToken(), '')
  assert.doesNotThrow(() => saveAdminToken('token'))
})

test('管理/选课/收集表请求使用显式快照 origin 并携带匹配的授权头', async (t) => {
  installStorages(t)
  setLocationHref(t, 'https://app.example.test/?server=https://b.example.test')
  const request = t.mock.method(globalThis, 'fetch')
  const origin = 'https://a.example.test'

  request.mock.mockImplementationOnce(async () => Response.json({ ok: true }))
  assert.equal(await verifyAdminToken('admin-a', origin), true)
  let [url, init] = request.mock.calls[0]!.arguments
  assert.equal(String(url), `${origin}/api/admin/verify`)
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer admin-a')

  request.mock.mockImplementationOnce(async () => Response.json({
    rooms: [], collectForms: [], enrollSystems: [], stats: {} as never, runtime: {} as never,
  }))
  await adminRooms('admin-a', origin)
  ;[url, init] = request.mock.calls[1]!.arguments
  assert.equal(String(url), `${origin}/api/admin/rooms`)
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer admin-a')

  request.mock.mockImplementationOnce(async () => Response.json({ form: { id: 'ABC234' } }))
  await getForm('ABC234', 'owner-a', undefined, origin)
  ;[url, init] = request.mock.calls[2]!.arguments
  assert.equal(String(url), `${origin}/api/forms/ABC234`)
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer owner-a')

  request.mock.mockImplementationOnce(async () => Response.json({ state: { ok: true } }))
  await fetchAdminEnrollState('ABC234', 'enroll-owner-a', undefined, origin)
  ;[url, init] = request.mock.calls[3]!.arguments
  assert.equal(String(url), `${origin}/api/enroll/systems/ABC234/admin`)
  assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer enroll-owner-a')
})

test('显式后端地址无法解析时拒绝请求，不回退到页面同源', async (t) => {
  installStorages(t)
  setLocationHref(t, 'https://app.example.test/')
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  await assert.rejects(verifyAdminToken('test-admin', 'ftp://invalid.example.test'), /无法确定/)
  assert.equal(request.mock.callCount(), 0)
})

test('后台导出客户端创建后固定 origin 与授权头，不随 ?server= 切换漂移', async (t) => {
  installStorages(t)
  setLocationHref(t, 'https://app.example.test/?server=https://a.example.test')
  const client = createExportJobClient('collect', 'ABC234', 'owner-a')
  setLocationHref(t, 'https://app.example.test/?server=https://b.example.test')

  const request = t.mock.method(globalThis, 'fetch')
  request.mock.mockImplementationOnce(async () => Response.json({ jobs: [] }))
  await client.list()
  request.mock.mockImplementationOnce(async () => Response.json({
    job: {
      id: 'a'.repeat(32), kind: 'collect', resourceId: 'ABC234', format: 'xlsx', status: 'queued',
      filename: null, createdAt: 1, startedAt: null, finishedAt: null, expiresAt: null,
      bytes: null, error: null,
    },
  }))
  await client.create('xlsx')
  for (const call of request.mock.calls) {
    const [url, init] = call.arguments
    assert.ok(String(url).startsWith('https://a.example.test/api/forms/ABC234/export-jobs'),
      '持久导出客户端应保持创建时的 origin')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer owner-a')
  }
})
