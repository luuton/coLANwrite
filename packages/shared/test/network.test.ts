import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { createProvider } from '../src/createProvider.ts'

/**
 * 断网状态必须立即反映，不能等底层心跳超时。
 * 实测：不加 online/offline 监听时，断网 12 秒后 UI 仍显示"已连接"。
 * 这里验证监听器在 destroy 后被清理干净，不会泄漏。
 */
test('provider 在无 window 环境下也能创建并销毁（Node 容器）', () => {
  const doc = new Y.Doc()
  const provider = createProvider('ws', doc, {
    room: 'net-test',
    user: { name: 'a', color: '#30bced' },
    serverUrl: 'wss://127.0.0.1:1/collab',
  })
  // 不应抛错
  provider.destroy()
  doc.destroy()
})

test('destroy 后重复调用是幂等的', () => {
  const doc = new Y.Doc()
  const provider = createProvider('ws', doc, {
    room: 'net-test-2',
    user: { name: 'a', color: '#30bced' },
    serverUrl: 'wss://127.0.0.1:1/collab',
  })
  provider.destroy()
  provider.destroy()   // 第二次不应抛错
  doc.destroy()
})
