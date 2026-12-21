import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { connectionAdvice, probeServer, probeWebSocket } from '../src/api/connectionProbe.ts'

function sockets(t: TestContext) {
  const created: Socket[] = []
  class Socket {
    url: string
    sent: string[] = []
    closed = false
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    onclose?: (event: { code: number }) => void
    constructor(url: string) {
      this.url = url
      created.push(this)
      queueMicrotask(() => this.onopen?.())
    }
    send(text: string) { this.sent.push(text) }
    close() { this.closed = true }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')
  Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'WebSocket', previous)
    else Reflect.deleteProperty(globalThis, 'WebSocket')
  })
  return created
}

const origin = 'https://server.example.test:8443'

test('旧服务无能力声明时仍检查实际协作通道，握手后关闭且不发送文档凭证', async t => {
  const created = sockets(t)
  const calls = t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL) => String(url).endsWith('/api/health')
    ? Response.json({ ok: true }) : new Response('<html>旧版</html>'))
  const { api, collab } = await probeServer(origin, false)
  assert.equal(api.state, 'ok')
  assert.equal(collab.state, 'ok')
  assert.match(connectionAdvice(api, collab), /不校验房间/)
  assert.equal(created.length, 1)
  assert.equal(created[0]!.url, 'wss://server.example.test:8443/collab')
  assert.deepEqual(created[0]!.sent, [])
  assert.equal(created[0]!.closed, true)
  for (const call of calls.mock.calls) {
    assert.equal(call.arguments[1]?.credentials, 'omit')
    assert.equal(call.arguments[1]?.referrerPolicy, 'no-referrer')
  }
})

test('仅信令服务也能返回健康响应，诊断明确提示未开启协作', async t => {
  const created = sockets(t)
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL) => Response.json(String(url).endsWith('/api/info')
    ? { service: 'colanwrite', version: '1', mode: 'signaling', capabilities: { collab: false } }
    : { ok: true }))
  const { api, collab } = await probeServer(origin, false)
  assert.equal(api.state, 'ok')
  assert.equal(collab.state, 'info')
  assert.equal(created.length, 0)
  assert.match(connectionAdvice(api, collab), /未开启/)
})

test('健康路径返回静态首页时提示路由错误，异常能力字段不会造成白屏', async t => {
  sockets(t)
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL) => String(url).endsWith('/api/info')
    ? Response.json({ service: 'colanwrite', mode: 'full', version: '1', capabilities: null })
    : new Response('<html>静态页</html>'))
  const { api, collab, info } = await probeServer(origin, false)
  assert.equal(info, null)
  assert.equal(api.state, 'fail')
  assert.match(connectionAdvice(api, collab), /首页/)
})

test('信令必须返回准确 pong，不能因为响应包含该字符串就判定连通', async t => {
  const created = sockets(t)
  const result = probeWebSocket('wss://server.example.test/signaling', true)
  await Promise.resolve()
  const ws = created[0]!
  assert.deepEqual(ws.sent, ['{"type":"ping"}'])
  ws.onmessage?.({ data: '{"error":"not pong"}' })
  assert.equal(ws.closed, false)
  ws.onmessage?.({ data: '{"type":"pong"}' })
  assert.equal((await result).state, 'ok')
  assert.equal(ws.closed, true)
})

test('离开页面或等不到信令时释放探测连接，取消后不会再次握手', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const created = sockets(t)
  const url = 'wss://server.example.test/signaling'
  const controller = new AbortController()
  const inFlight = probeWebSocket(url, true, controller.signal)
  controller.abort()
  assert.equal((await inFlight).error, 'cancelled')
  assert.ok(created[0]!.closed)
  assert.equal((await probeWebSocket(url, true, controller.signal)).error, 'cancelled')
  assert.equal(created.length, 1)
  const timeout = probeWebSocket(url, true)
  t.mock.timers.tick(5000)
  assert.equal((await timeout).error, 'timeout')
  assert.ok(created[1]!.closed)
})
