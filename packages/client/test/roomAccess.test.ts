import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adminRooms, checkRoomAccess, checkServer, createRoom, rememberRoomProtection, wasRoomProtected } from '../src/api/rooms.ts'

test('连接检测只认指定后端的健康响应，拒绝静态站回退和非成功状态', async t => {
  const request = t.mock.method(globalThis, 'fetch')
  const origin = 'https://host.example.test:8443'
  for (const [response, expected] of [
    [Response.json({ ok: true }), true],
    [Response.json({ ok: false }), false],
    [Response.json({ ok: true }, { status: 503 }), false],
    [new Response('<html></html>'), false],
  ] as const) {
    request.mock.mockImplementationOnce(async () => response)
    assert.equal(await checkServer(origin), expected)
  }
  const [url, init] = request.mock.calls[0]!.arguments
  assert.equal(url, origin + '/api/health')
  assert.equal(init?.cache, 'no-store')
})

test('连接检测在三秒超时后结束', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const request = t.mock.method(globalThis, 'fetch')
  request.mock.mockImplementationOnce((_url, init) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  }))
  const pending = checkServer()
  t.mock.timers.tick(3000)
  assert.equal(await pending, false)
})

test('入房预检区分公开房、口令房、已关闭和不存在，保留 JSON 错误对应的状态码', async t => {
  const cases = [
    [200, { hasPassword: false }, 'public'],
    [200, { hasPassword: true }, 'protected'],
    [404, { error: '房间不存在' }, 'missing'],
    [410, { error: '房间已关闭' }, 'closed'],
    [503, { error: '服务暂不可用' }, 'unavailable'],
  ] as const
  const request = t.mock.method(globalThis, 'fetch')
  for (const [status, body, expected] of cases) {
    request.mock.mockImplementationOnce(async () => Response.json(body, { status }))
    assert.equal(await checkRoomAccess('ABC234'), expected)
  }
  const [url, init] = request.mock.calls[0]!.arguments
  assert.equal(new URL(String(url)).pathname, '/api/rooms/ABC234')
  assert.equal(init?.cache, 'no-store')
})

test('创建房间携带 unlisted，响应与管理列表缺省时归一化为 false', async t => {
  const request = t.mock.method(globalThis, 'fetch')
  request.mock.mockImplementationOnce(async () => Response.json({
    code: 'ABC234', name: 'ABC234', title: '隐藏表格', kind: 'sheet', hasPassword: false, unlisted: true,
  }))
  const created = await createRoom('隐藏表格', undefined, 'sheet', true)
  assert.equal(created.unlisted, true)
  const [, init] = request.mock.calls[0]!.arguments
  assert.deepEqual(JSON.parse(String(init?.body)), { title: '隐藏表格', kind: 'sheet', unlisted: true })

  request.mock.mockImplementationOnce(async () => Response.json({ code: 'DEF234', name: 'DEF234', title: '普通房' }))
  const normal = await createRoom('普通房')
  assert.equal(normal.unlisted, false)
  assert.equal(normal.kind, 'doc')
  const [, normalInit] = request.mock.calls[1]!.arguments
  assert.deepEqual(JSON.parse(String(normalInit?.body)), { title: '普通房' })

  request.mock.mockImplementationOnce(async () => Response.json({
    rooms: [
      { code: 'ABC234', title: '旧服务端房间', kind: 'doc', users: 0, updatedAt: 1, hasPassword: false, closed: false, createdAt: 1, closedAt: null, hasOwner: false, diskBytes: 0 },
      { code: 'DEF234', title: '不公开房间', kind: 'sheet', users: 0, updatedAt: 2, hasPassword: false, closed: false, createdAt: 2, closedAt: null, hasOwner: true, unlisted: true, diskBytes: 0 },
    ],
    collectForms: [], enrollSystems: [], stats: {} as never, runtime: {} as never,
  }))
  const admin = await adminRooms('token')
  assert.equal(admin.rooms[0]!.unlisted, false)
  assert.equal(admin.rooms[1]!.unlisted, true)
})

test('网络异常和超时仍保留离线编辑入口', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('offline') })
  assert.equal(await checkRoomAccess('ABC234'), 'unavailable')

  t.mock.timers.enable({ apis: ['setTimeout'] })
  request.mock.mockImplementationOnce((_url, init) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  }))
  const pending = checkRoomAccess('ABC234')
  const signal = request.mock.calls[1]!.arguments[1]?.signal
  assert.equal(signal?.aborted, false)
  t.mock.timers.tick(3000)
  assert.equal(signal?.aborted, true)
  assert.equal(await pending, 'unavailable')
})

test('浏览器只保存是否需要口令的标记，按后端地址和房间短码隔离', t => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'localStorage', saved)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const data = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      setItem: (key: string, value: string) => data.set(key, value),
      getItem: (key: string) => data.get(key) ?? null,
      removeItem: (key: string) => data.delete(key),
    },
  })

  rememberRoomProtection('ABC234', true)
  assert.deepEqual([...data.values()], ['1'])
  assert.equal(wasRoomProtected('ABC234'), true)
  assert.equal(wasRoomProtected('ABC235'), false)
  data.set('colanwrite:backend', 'https://other.example.test')
  assert.equal(wasRoomProtected('ABC234'), false)
  data.delete('colanwrite:backend')
  rememberRoomProtection('ABC234', false)
  assert.equal(data.size, 0)
})
