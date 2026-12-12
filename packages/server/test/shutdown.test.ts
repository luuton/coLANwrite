import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import WebSocket from 'ws'

// 在加载服务端模块前隔离数据目录，避免真实文档影响断言或被测试覆盖。
const dir = mkdtempSync(join(tmpdir(), 'colanwrite-shutdown-'))
const previousDir = process.env['COLANWRITE_DATA_DIR']
process.env['COLANWRITE_DATA_DIR'] = dir
after(() => {
  if (previousDir === undefined) delete process.env['COLANWRITE_DATA_DIR']
  else process.env['COLANWRITE_DATA_DIR'] = previousDir
  rmSync(dir, { recursive: true, force: true })
})
const { startStack } = await import('../src/stack.ts')
const { registry } = await import('../src/room.ts')

test('停服回收预连接和信令，重复关闭只执行一次并释放端口', { timeout: 5_000 }, async (t) => {
  const stack = await startStack({ port: 0, tls: false, collab: false })
  const addr = stack.server.address()
  assert.ok(addr && typeof addr !== 'string')
  // 模拟浏览器建连后没有发送任何 HTTP 请求。
  const idle = connect(addr.port, '127.0.0.1')
  const signal = new WebSocket(`ws://127.0.0.1:${addr.port}/signaling`)
  t.after(async () => {
    idle.destroy()
    signal.terminate()
    await stack.close()
  })
  await Promise.all([once(idle, 'connect'), once(signal, 'open')])
  const signalClosed = once(signal, 'close')
  const idleClosed = once(idle, 'close')
  const closing = stack.close()
  assert.equal(stack.server.listening, false)
  assert.equal(stack.close(), closing)
  await Promise.all([closing, idleClosed])
  assert.equal((await signalClosed)[0], 1001)
  await stack.close()
  const restarted = await startStack({ port: addr.port, tls: false, collab: false })
  await restarted.close()
})

test('协同连接仍在线时停服，等待最后一次编辑落盘', { timeout: 8_000 }, async (t) => {
  // Server 和 Provider 都走 CJS，避免重复加载 Yjs。
  const require = createRequire(import.meta.url)
  const { HocuspocusProvider } = require('@hocuspocus/provider') as typeof import('@hocuspocus/provider')
  const Y = require('yjs') as typeof import('yjs')
  t.mock.method(console, 'log', () => {}) // 不向测试输出打印管理令牌
  const listeners = process.listenerCount('SIGINT')
  const stack = await startStack({ port: 0, tls: false })
  const addr = stack.server.address()
  assert.ok(addr && typeof addr !== 'string')
  const code = 'ABC234'
  registry.ensure(code)
  const doc = new Y.Doc()
  const client = new HocuspocusProvider({
    url: `ws://127.0.0.1:${addr.port}/collab`, name: code, token: '', document: doc,
  })
  t.after(async () => {
    client.destroy()
    doc.destroy()
    await stack.close()
  })
  assert.equal(process.listenerCount('SIGINT'), listeners)
  await new Promise<void>((resolve) => client.on('synced', () => resolve()))
  const serverDoc = stack.collab?.instance.hocuspocus.documents.get(code)
  assert.ok(serverDoc)
  const received = new Promise<void>((resolve) => serverDoc.once('update', () => resolve()))
  doc.getText('body').insert(0, '关服前最后一次编辑')
  await received
  // 在 100ms 的写入防抖时间内立即关闭。
  await stack.close()
  assert.equal(stack.collab?.stats().documents, 0)
  const persisted = new Y.Doc()
  Y.applyUpdate(persisted, readFileSync(join(dir, code + '.ydoc')))
  assert.equal(persisted.getText('body').toString(), '关服前最后一次编辑')
  persisted.destroy()
})
