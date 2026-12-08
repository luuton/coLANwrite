import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { HistoryRecorder, xmlToText } from '../src/history.ts'

/** 构造一个模拟 TipTap 的文档：内容放在 XmlFragment 'default' 中 */
function makeDoc(): Y.Doc {
  return new Y.Doc()
}

/** 往 XmlFragment 里插入一个段落（模拟 ProseMirror 的结构） */
function appendParagraph(doc: Y.Doc, text: string): void {
  const fragment = doc.getXmlFragment('default')
  const para = new Y.XmlElement('paragraph')
  para.insert(0, [new Y.XmlText(text)])
  fragment.push([para])
}

test('记录增量并回放到最后，结果与实时文档一致', () => {
  const doc = makeDoc()
  const rec = new HistoryRecorder()
  doc.on('update', (u, origin) => rec.record(u, origin))

  appendParagraph(doc, '第一段')
  appendParagraph(doc, '第二段')
  appendParagraph(doc, '第三段')

  assert.equal(rec.size, 3)

  const { text, xmlLength } = rec.replay()
  assert.equal(xmlLength, doc.getXmlFragment('default').length, '结构长度应一致')
  assert.ok(text.includes('第一段'))
  assert.ok(text.includes('第三段'))
  doc.destroy()
})

test('回放到中间序号，只包含此前的修改', () => {
  const doc = makeDoc()
  const rec = new HistoryRecorder()
  doc.on('update', (u, origin) => rec.record(u, origin))

  appendParagraph(doc, 'BEFORE')
  appendParagraph(doc, 'AFTER')

  const { text } = rec.replay(1)
  assert.ok(text.includes('BEFORE'), '应包含第一条')
  assert.ok(!text.includes('AFTER'), '不应包含第二条')
  doc.destroy()
})

test('frames 返回逐帧文本，用于时间轴', () => {
  const doc = makeDoc()
  const rec = new HistoryRecorder()
  doc.on('update', (u, origin) => rec.record(u, origin))

  appendParagraph(doc, 'A')
  appendParagraph(doc, 'B')

  const frames = rec.frames()
  assert.equal(frames.length, 2)
  assert.ok(frames[0]!.text.includes('A'))
  assert.ok(!frames[0]!.text.includes('B'), '第一帧不应有第二段')
  assert.ok(frames[1]!.text.includes('A') && frames[1]!.text.includes('B'))
  // 序号递增
  assert.ok(frames[1]!.seq > frames[0]!.seq)
  doc.destroy()
})

test('超出上限时合并为基线，回放仍完整', () => {
  const doc = makeDoc()
  const rec = new HistoryRecorder({ maxEntries: 3 })
  doc.on('update', (u, origin) => rec.record(u, origin))

  for (let i = 0; i < 8; i++) appendParagraph(doc, 'P' + i)

  assert.equal(rec.size, 3, '保留条数应被限制')
  assert.equal(rec.hasBaseline, true, '应有基线')

  const { text, xmlLength } = rec.replay()
  assert.ok(text.includes('P0'), '最早的改动仍在基线中')
  assert.ok(text.includes('P7'), '最新的改动仍在')
  assert.equal(xmlLength, doc.getXmlFragment('default').length, '合并后结构仍一致')
  doc.destroy()
})

test('区分本地与远端来源', () => {
  const doc = makeDoc()
  const rec = new HistoryRecorder({ remoteOrigin: 'remote' })
  doc.on('update', (u, origin) => rec.record(u, origin))

  appendParagraph(doc, '本地')
  // 手动以 remote 标记记录一条（用合法的增量，不能用空状态向量）
  const remoteDoc = new Y.Doc()
  appendParagraph(remoteDoc, '来自他人')
  rec.record(Y.encodeStateAsUpdate(remoteDoc), 'remote')
  remoteDoc.destroy()

  const entries = rec.snapshot()
  assert.equal(entries[0]!.origin, 'local')
  assert.equal(entries[entries.length - 1]!.origin, 'remote')
  doc.destroy()
})

test('空 update 被忽略', () => {
  const rec = new HistoryRecorder()
  assert.equal(rec.record(new Uint8Array(0), null), null)
  assert.equal(rec.size, 0)
})

test('clear 清空所有状态', () => {
  const doc = makeDoc()
  const rec = new HistoryRecorder()
  doc.on('update', (u, origin) => rec.record(u, origin))
  appendParagraph(doc, 'x')
  assert.ok(rec.size > 0)

  rec.clear()
  assert.equal(rec.size, 0)
  assert.equal(rec.hasBaseline, false)
  assert.ok(!rec.replay().text.includes('x'))
  doc.destroy()
})

test('xmlToText 去掉标签并保留段落', () => {
  assert.equal(xmlToText('<paragraph>A</paragraph><paragraph>B</paragraph>'), 'A\nB')
  assert.equal(xmlToText('<paragraph>带<bold>加粗</bold>的字</paragraph>'), '带加粗的字')
  assert.equal(xmlToText(''), '')
  // 实体解码
  assert.equal(xmlToText('<paragraph>a &amp; b</paragraph>'), 'a & b')
})

test('回放不修改源文档', () => {
  const doc = makeDoc()
  const rec = new HistoryRecorder()
  doc.on('update', (u, origin) => rec.record(u, origin))
  appendParagraph(doc, 'ORIGINAL')

  const before = doc.getXmlFragment('default').toString()
  rec.replay()
  rec.frames()
  assert.equal(doc.getXmlFragment('default').toString(), before, '源文档应保持不变')
  doc.destroy()
})
