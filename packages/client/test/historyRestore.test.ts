import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { HistoryRecorder } from '@colanwrite/shared'
import { snapshotJsonAt } from '../src/collab/historyRestore.ts'

function paragraph(text: string): Y.XmlElement {
  const element = new Y.XmlElement('paragraph')
  const content = new Y.XmlText()
  element.insert(0, [content])
  content.insert(0, text)
  return element
}

/** 造一份两段的历史：第 1 条只有第一段，第 2 条包含两段 */
function makeHistory(): HistoryRecorder {
  const doc = new Y.Doc()
  const fragment = doc.getXmlFragment('default')
  const history = new HistoryRecorder()

  fragment.insert(0, [paragraph('第一段')])
  history.record(Y.encodeStateAsUpdate(doc), 'local')

  fragment.insert(1, [paragraph('第二段')])
  history.record(Y.encodeStateAsUpdate(doc), 'local')

  doc.destroy()
  return history
}

test('取指定历史帧的 JSON，只包含该帧已有的内容', () => {
  const history = makeHistory()

  const first = snapshotJsonAt(history, 1)
  assert.ok(first, '第 1 帧应有内容')
  assert.equal(first.type, 'doc')
  assert.equal(first.content?.length, 1)
  const firstText = JSON.stringify(first)
  assert.match(firstText, /第一段/)
  assert.doesNotMatch(firstText, /第二段/, '第 1 帧不应包含后来才写入的第二段')

  const second = snapshotJsonAt(history, 2)
  assert.ok(second)
  assert.equal(second.content?.length, 2)
  assert.match(JSON.stringify(second), /第二段/)
})

test('帧不存在时返回 null，不抛异常', () => {
  const history = makeHistory()
  assert.equal(snapshotJsonAt(history, 0), null, '序号早于第一条记录')
  assert.equal(snapshotJsonAt(new HistoryRecorder(), 3), null, '空历史')
})

test('取快照不修改原文档，可重复调用', () => {
  const history = makeHistory()
  const a = snapshotJsonAt(history, 2)
  const b = snapshotJsonAt(history, 2)
  assert.deepEqual(a, b, '同一帧两次取到的 JSON 应完全一致')
  assert.equal(history.size, 2, '取快照不应改动历史记录')
})
