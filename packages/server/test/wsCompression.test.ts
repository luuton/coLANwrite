import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import WebSocket from 'ws'
import { buildToken, hashPassword } from '@colanwrite/shared/roomAuth'
import { createCollaboration } from '../src/collab-factory.ts'
import { startStack } from '../src/stack.ts'
import {
  WS_COMPRESSION_CONCURRENCY_LIMIT,
  WS_COMPRESSION_THRESHOLD,
  wsCompressionEnabled,
  wsCompressionOptions,
} from '../src/wsCompression.ts'

const require = createRequire(import.meta.url)
const { HocuspocusProvider } = require('@hocuspocus/provider') as typeof import('@hocuspocus/provider')
const Y = require('yjs') as typeof import('yjs')

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(condition: () => boolean, label: string, timeout = 3000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${label}`)
    await sleep(10)
  }
}

async function handshake(url: string, perMessageDeflate = true, onMessage?: (data: string) => void) {
  const ws = new WebSocket(url, { perMessageDeflate })
  let extension = ''
  ws.on('upgrade', (res) => {
    extension = String(res.headers['sec-websocket-extensions'] ?? '')
  })
  if (onMessage) ws.on('message', (data) => onMessage(data.toString()))
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer)
      ws.off('open', onOpen)
      ws.off('error', onError)
      if (error) reject(error)
      else resolve()
    }
    const onOpen = () => finish()
    const onError = (error: Error) => finish(error)
    const timer = setTimeout(() => {
      ws.terminate()
      finish(new Error('WebSocket 握手超时'))
    }, 3000)
    ws.once('open', onOpen)
    ws.once('error', onError)
    ws.once('unexpected-response', (_req, res) => {
      res.resume()
      finish(new Error(`WebSocket 升级被拒绝：HTTP ${res.statusCode}`))
    })
  })
  return { ws, extension }
}

async function startApi(extra: Parameters<typeof startStack>[0] = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-ws-compress-'))
  const oldLog = console.log
  console.log = () => {}
  let stack: Awaited<ReturnType<typeof startStack>>
  try {
    stack = await startStack({
      port: 0,
      tls: false,
      collab: false,
      signaling: true,
      api: true,
      staticDir: null,
      enrollFile: join(dir, 'enroll.json'),
      formsFile: join(dir, 'forms.json'),
      ...extra,
    })
  } finally {
    console.log = oldLog
  }
  const address = stack.server.address() as AddressInfo
  const base = `http://127.0.0.1:${address.port}`
  const wsBase = `ws://127.0.0.1:${address.port}`
  return {
    stack,
    base,
    wsBase,
    async close() {
      await stack.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('WebSocket 压缩配置：默认开启，环境变量可关闭', () => {
  assert.equal(wsCompressionEnabled({}), true)
  for (const value of ['0', 'false', 'OFF', 'no', 'disabled', ' false ']) {
    assert.equal(wsCompressionEnabled({ WS_COMPRESSION: value }), false, value)
  }
  for (const value of ['1', 'true', 'on', 'yes']) {
    assert.equal(wsCompressionEnabled({ WS_COMPRESSION: value }), true, value)
  }
  assert.deepEqual(wsCompressionOptions(false), { perMessageDeflate: false })
  assert.deepEqual(wsCompressionOptions(true), {
    perMessageDeflate: {
      threshold: WS_COMPRESSION_THRESHOLD,
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
      concurrencyLimit: WS_COMPRESSION_CONCURRENCY_LIMIT,
    },
  })
})

test('信令与选课广播协商 permessage-deflate，大消息可压缩往返', { timeout: 12_000 }, async (t) => {
  const app = await startApi({ wsCompression: true })
  t.after(() => app.close())

  const info = await (await fetch(app.base + '/api/info')).json() as any
  assert.equal(info.capabilities.websocketCompression, true)

  const a = await handshake(app.wsBase + '/signaling')
  const b = await handshake(app.wsBase + '/signaling')
  t.after(() => {
    a.ws.terminate()
    b.ws.terminate()
  })
  for (const { extension } of [a, b]) {
    assert.match(extension, /permessage-deflate/)
    assert.match(extension, /server_no_context_takeover/)
    assert.match(extension, /client_no_context_takeover/)
  }
  const pong = once(b.ws, 'message')
  b.ws.send(JSON.stringify({ type: 'subscribe', topics: ['COMP12'] }))
  b.ws.send(JSON.stringify({ type: 'ping' }))
  assert.equal(JSON.parse((await pong)[0].toString()).type, 'pong')
  const forwarded = once(b.ws, 'message')
  const large = '可压缩信令负载'.repeat(1024)
  a.ws.send(JSON.stringify({ type: 'publish', topic: 'COMP12', data: large }))
  const [raw] = await forwarded
  assert.equal(JSON.parse(raw.toString()).data, large)

  const created = await fetch(app.base + '/api/enroll/systems', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: '压缩测试', courses: [] }),
  })
  assert.equal(created.status, 201)
  const systemId = ((await created.json()) as any).system.id as string
  const enrollMessages: string[] = []
  const enroll = await handshake(
    `${app.wsBase}/enroll-ws?system=${encodeURIComponent(systemId)}`,
    true,
    (data) => enrollMessages.push(data),
  )
  t.after(() => enroll.ws.terminate())
  assert.match(enroll.extension, /permessage-deflate/)
  await waitFor(() => enrollMessages.length > 0, '收到选课首帧快照')
  const push = JSON.parse(enrollMessages[0]!)
  assert.equal(push.type, 'enroll-state')
  assert.equal(push.state.system.id, systemId)
})

test('WS_COMPRESSION 关闭时不协商扩展，能力声明同步为 false', { timeout: 8000 }, async (t) => {
  const app = await startApi({ wsCompression: false })
  t.after(() => app.close())
  const info = await (await fetch(app.base + '/api/info')).json() as any
  assert.equal(info.capabilities.websocketCompression, false)
  const client = await handshake(app.wsBase + '/signaling')
  t.after(() => client.ws.terminate())
  assert.equal(client.extension, '')
})

test('协同服务启用压缩后大文档双向同步正常', { timeout: 12_000 }, async (t) => {
  const password = crypto.randomUUID()
  const hash = await hashPassword(password)
  const server = await createCollaboration({ persist: false, passwordOf: () => hash, compression: true })
  const name = 'COMP34'
  const raw = await handshake(server.instance.webSocketURL)
  raw.ws.terminate()
  assert.match(raw.extension, /permessage-deflate/)
  assert.match(raw.extension, /server_no_context_takeover/)

  const makeClient = () => new HocuspocusProvider({
    url: server.instance.webSocketURL,
    name,
    document: new Y.Doc(),
    token: buildToken(password, false),
  })
  const editor = makeClient()
  const reader = makeClient()
  t.after(async () => {
    for (const client of [editor, reader]) {
      client.destroy()
      client.document.destroy()
    }
    await server.destroy()
  })
  await Promise.all([editor, reader].map((client) =>
    new Promise<void>((resolve) => client.on('synced', () => resolve()))
  ))
  const doc = server.instance.hocuspocus.documents.get(name)
  assert.ok(doc)
  const large = ('压缩同步负载-' + Date.now() + '。').repeat(1500)
  editor.document.getText('body').insert(0, large)
  await waitFor(() => doc.getText('body').toString() === large, '服务端收到大文档更新')
  const late = makeClient()
  t.after(() => {
    late.destroy()
    late.document.destroy()
  })
  await new Promise<void>((resolve) => late.on('synced', () => resolve()))
  assert.equal(late.document.getText('body').toString(), large)
})
