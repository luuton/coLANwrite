import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Schema } from '@tiptap/pm/model'
import { initProseMirrorDoc, prosemirrorToYDoc } from '@tiptap/y-tiptap'
import * as Y from 'yjs'
import {
  captureAnchor, resolveAnchor, commentStore, readThreads, writeComment, COMMENT_LIMIT,
} from '../src/editor/inlineComments.ts'

const schema = new Schema({ nodes: {
  doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {},
} })
function room() {
  return prosemirrorToYDoc(schema.node('doc', null, ['甲乙丙丁', '第二行'].map(
    text => schema.node('paragraph', null, schema.text(text)),
  )), 'default')
}
function binding(ydoc: Y.Doc) {
  const type = ydoc.getXmlFragment('default')
  const { doc, mapping } = initProseMirrorDoc(type, schema)
  return { type, doc, mapping }
}
function copyDoc(doc: Y.Doc) {
  const copy = new Y.Doc()
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc))
  return copy
}
function add(doc: Y.Doc, text = '这里要改') {
  const anchor = captureAnchor(binding(doc), { from: 2, to: 4 })!
  return writeComment(commentStore(doc), true, { kind: 'create', anchor, author: '甲', text })
}

test('评论锚点追踪异地插入，不吸收边界外文本。原文消失后保留讨论和摘录', () => {
  const a = room()
  const b = copyDoc(a)
  const id = add(a)
  assert.ok(id)
  const paragraph = binding(b).type.get(0) as Y.XmlElement
  const text = paragraph.get(0) as Y.XmlText
  text.insert(3, '右')
  text.insert(1, '左')
  text.insert(0, '开始')
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
  const thread = readThreads(commentStore(b))[0]!
  assert.equal(thread.quote, '乙丙')
  assert.deepEqual(resolveAnchor(binding(b), thread), { from: 5, to: 7 })
  text.delete(4, 2)
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b))
  assert.equal(resolveAnchor(binding(a), thread), null)
  assert.equal(readThreads(commentStore(a))[0]!.quote, '乙丙')
  a.destroy()
  b.destroy()
})

test('全选和跨段落选区只标记正文，空选区和错误的位置不创建评论', () => {
  const doc = room()
  const view = binding(doc)
  const all = captureAnchor(view, { from: 0, to: view.doc.content.size })!
  assert.equal(all.quote, '甲乙丙丁 第二行')
  assert.deepEqual(resolveAnchor(view, all), { from: 1, to: 10 })
  assert.equal(captureAnchor(view, { from: 1, to: 1 }), null)
  assert.equal(captureAnchor(view, { from: -1, to: 12 }), null)
  assert.equal(resolveAnchor(view, { ...all, start: new Uint8Array([0xff]) }), null)
  doc.destroy()
})

test('并发回复和解决状态独立合并。恢复 Yjs 快照后正文保持不变，可重开讨论', () => {
  const a = room()
  const original = binding(a).doc.toJSON()
  const id = add(a)!
  const b = copyDoc(a)
  const reply = (doc: Y.Doc, author: string) => writeComment(commentStore(doc), true,
    { kind: 'reply', id, author, text: author + '的意见' })
  assert.equal(reply(a, '甲'), id)
  assert.equal(reply(b, '乙'), id)
  writeComment(commentStore(b), true, { kind: 'resolve', id, resolved: true })
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b))
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a))
  assert.deepEqual(readThreads(commentStore(a)), readThreads(commentStore(b)))
  const restored = copyDoc(a)
  const [thread] = readThreads(commentStore(restored))
  assert.equal(thread!.resolved, true)
  assert.deepEqual(thread!.messages.map(m => m.text).sort(), ['这里要改', '甲的意见', '乙的意见'].sort())
  assert.equal(reply(restored, '丙'), null)
  writeComment(commentStore(restored), true, { kind: 'resolve', id, resolved: false })
  assert.equal(reply(restored, '丙'), id)
  assert.deepEqual(binding(restored).doc.toJSON(), original)
  a.destroy()
  b.destroy()
  restored.destroy()
})

test('只读模式拒绝所有写操作，忽略损坏条目，文本按纯文字保留', () => {
  const doc = room()
  const store = commentStore(doc)
  assert.equal(add(doc, '  '), null)
  assert.equal(add(doc, '测'.repeat(COMMENT_LIMIT + 1)), null)
  const text = '<b>建议</b>'
  const id = add(doc, text)!
  store.set('ABCDEFGH2345', new Y.Map())
  const before = Y.encodeStateAsUpdate(doc)
  const [anchor] = readThreads(store)
  assert.equal(anchor!.messages[0]!.text, text)
  assert.equal(writeComment(store, false, { kind: 'create', author: '乙', text, anchor: anchor! }), null)
  assert.equal(writeComment(store, false, { kind: 'reply', id, author: '乙', text }), null)
  assert.equal(writeComment(store, false, { kind: 'resolve', id, resolved: true }), null)
  assert.deepEqual(Y.encodeStateAsUpdate(doc), before)
  assert.equal(readThreads(store).length, 1)
  doc.destroy()
})
