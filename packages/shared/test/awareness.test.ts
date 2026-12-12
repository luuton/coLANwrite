import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { readPeers, isValidColor, colorFromString, isReadOnlyPeer } from '../src/awareness.ts'

/**
 * Awareness 内部会启动定时器，测试结束后必须显式 destroy，
 * 否则 node --test 进程不会退出（表现为整个测试运行挂起）。
 */
function withAwareness(fn: (aw: Awareness, doc: Y.Doc) => void): void {
  const doc = new Y.Doc()
  const aw = new Awareness(doc)
  try {
    fn(aw, doc)
  } finally {
    aw.destroy()
    doc.destroy()
  }
}

test('readPeers 排除自己', () => {
  withAwareness((aw, doc) => {
    aw.setLocalStateField('user', { name: '我', color: '#30bced' })

    const all = readPeers(aw)
    assert.equal(all.length, 1)
    assert.equal(all[0]!.name, '我')

    const others = readPeers(aw, doc.clientID)
    assert.equal(others.length, 0)
  })
})

test('readPeers 对缺少 user 字段的状态容错', () => {
  withAwareness((aw) => {
    aw.setLocalState({ cursor: { anchor: 0 } })
    const peers = readPeers(aw, -1)
    assert.equal(peers.length, 1)
    assert.equal(peers[0]!.name, '匿名')
    assert.match(peers[0]!.color, /^#[0-9a-fA-F]{6}$/)
  })
})

test('readPeers 处理 null awareness', () => {
  assert.deepEqual(readPeers(null), [])
  assert.deepEqual(readPeers(undefined), [])
})

test('readPeers 结果按 clientId 排序，保证 UI 稳定', () => {
  withAwareness((aw) => {
    aw.setLocalStateField('user', { name: '自己', color: '#30bced' })
    const peers = readPeers(aw, -1)
    const ids = peers.map((p) => p.clientId)
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b))
  })
})

test('颜色格式校验：TipTap v3 要求六位十六进制', () => {
  assert.equal(isValidColor('#30bced'), true)
  assert.equal(isValidColor('#ABCDEF'), true)
  assert.equal(isValidColor('red'), false)
  assert.equal(isValidColor('#fff'), false)
  assert.equal(isValidColor('#30bcedff'), false)
})

test('colorFromString 稳定且总是合法', () => {
  const a = colorFromString('alice')
  const b = colorFromString('alice')
  assert.equal(a, b)
  assert.equal(isValidColor(a), true)
  for (const name of ['', 'bob', '张三', 'x'.repeat(100)]) {
    assert.equal(isValidColor(colorFromString(name)), true)
  }
})

test('readPeers 识别观察者并兼容旧字段', () => {
  withAwareness((aw) => {
    aw.setLocalStateField('user', { name: '观察者', color: '#30bced', readOnly: true })
    const peers = readPeers(aw, -1)
    assert.equal(peers[0]!.readOnly, true)
    assert.equal(isReadOnlyPeer(peers[0]!), true)
  })

  withAwareness((aw) => {
    // 旧客户端没有 readOnly 字段，应默认可写
    aw.setLocalStateField('user', { name: '旧客户端', color: '#30bced' })
    const peers = readPeers(aw, -1)
    assert.equal(peers[0]!.readOnly, false)
  })
})
