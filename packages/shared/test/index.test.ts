import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { createProvider } from '../src/createProvider.ts'

test('未知模式抛出明确错误', () => {
  const doc = new Y.Doc()
  assert.throws(
    () => createProvider('xxx' as never, doc, { room: 'r', user: { name: 'a', color: '#30bced' } }),
    /未知的协作模式/
  )
  doc.destroy()
})

test('ws 模式缺少 serverUrl 时报错', () => {
  const doc = new Y.Doc()
  assert.throws(
    () => createProvider('ws', doc, { room: 'r', user: { name: 'a', color: '#30bced' } }),
    /缺少 serverUrl/
  )
  doc.destroy()
})

test('p2p 模式缺少 signalingUrl 时报错', () => {
  const doc = new Y.Doc()
  assert.throws(
    () => createProvider('p2p', doc, { room: 'r', user: { name: 'a', color: '#30bced' } }),
    /缺少 signalingUrl/
  )
  doc.destroy()
})
