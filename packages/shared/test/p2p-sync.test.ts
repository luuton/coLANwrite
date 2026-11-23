import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { Awareness } from 'y-protocols/awareness'
import { readPeers } from '../src/awareness.ts'

/**
 * 回归测试：同步就绪的判定不能只依赖 y-webrtc 的 synced 事件。
 *
 * 背景（实测发现的 bug）：
 * 同一浏览器的多个标签页之间走 BroadcastChannel，而 filterBcConns: true
 * 会把它们排除在 webrtcConns 之外，导致 y-webrtc 内部的 room.synced
 * 永远不会置为 true，界面永久停在"同步中"，尽管内容其实在同步。
 *
 * 修复后改用「awareness 中能看到对端」作为就绪判据。
 * 这里验证该判据的行为：有对端 → peers 非空。
 */

function makeAwareness(doc: Y.Doc): Awareness {
  return new Awareness(doc)
}

test('有对端时 readPeers 返回非空（可作为已同步判据）', () => {
  const docA = new Y.Doc()
  const docB = new Y.Doc()
  const awA = makeAwareness(docA)
  const awB = makeAwareness(docB)

  // 模拟两端各自广播 awareness
  awA.setLocalStateField('user', { name: '甲', color: '#30bced' })
  const update = encode(awB)
  applyTo(awA, update)

  const peers = readPeers(awA, docA.clientID)
  assert.equal(peers.length, 1, '应能看到一个对端')
  assert.equal(peers[0]!.name, '乙')

  awA.destroy(); awB.destroy(); docA.destroy(); docB.destroy()
})

test('单个用户时 readPeers 为空（代表无对端可同步）', () => {
  const doc = new Y.Doc()
  const aw = makeAwareness(doc)
  aw.setLocalStateField('user', { name: '独自', color: '#30bced' })

  const peers = readPeers(aw, doc.clientID)
  assert.equal(peers.length, 0)

  aw.destroy(); doc.destroy()
})

// 辅助：把 B 的 awareness 状态编码后应用到 A
import { encodeAwarenessUpdate, applyAwarenessUpdate } from 'y-protocols/awareness'

function encode(aw: Awareness): Uint8Array {
  aw.setLocalStateField('user', { name: '乙', color: '#ee6352' })
  return encodeAwarenessUpdate(aw, [aw.clientID])
}

function applyTo(aw: Awareness, update: Uint8Array): void {
  applyAwarenessUpdate(aw, update, 'test')
}
