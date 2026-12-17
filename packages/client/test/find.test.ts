import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Schema } from '@tiptap/pm/model'
import { findInText } from '../src/ui/findText.ts'
import { collectMatches } from '../src/ui/findSearch.ts'

test('基本匹配：中文、多处、未命中、空查询', () => {
  assert.deepEqual(findInText('会议纪要：讨论进度', '会议', false), [{ start: 0, end: 2 }])
  assert.deepEqual(findInText('a b a b a', 'a', false).length, 3)
  assert.deepEqual(findInText('abc', 'xyz', false), [])
  assert.deepEqual(findInText('', 'a', false), [])
  assert.deepEqual(findInText('abc', '', false), [])
})

test('非重叠、从左到右', () => {
  assert.deepEqual(findInText('aaa', 'aa', false), [{ start: 0, end: 2 }])
  assert.deepEqual(findInText('aaaa', 'aa', false), [{ start: 0, end: 2 }, { start: 2, end: 4 }])
  assert.deepEqual(findInText('banana', 'ana', false), [{ start: 1, end: 4 }])
})

test('大小写：默认不敏感，开启后敏感', () => {
  assert.equal(findInText('Hello hello HELLO', 'hello', false).length, 3)
  assert.equal(findInText('Hello hello HELLO', 'hello', true).length, 1)
  assert.equal(findInText('Hello', 'HELLO', true).length, 0)
  // 折叠后长度变化的字符：回退为精确匹配，不产生错位下标
  assert.deepEqual(findInText('İX', 'İ', false), [{ start: 0, end: 1 }])
  assert.deepEqual(findInText('İX', 'i\u0307', false), [])
})

// 最小 schema：只包含测试需要的节点/标记
const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { content: 'inline*', group: 'block' },
    heading: { content: 'inline*', group: 'block', attrs: { level: { default: 1 } } },
    codeBlock: { content: 'text*', group: 'block', code: true },
    hardBreak: { inline: true, group: 'inline' },
    text: { group: 'inline' },
  },
  marks: { bold: {} },
})

function makeDoc() {
  return schema.node('doc', null, [
    schema.node('paragraph', null, [
      schema.text('he'), schema.text('llo', [schema.marks.bold.create()]), schema.text(' world hello'),
    ]),
    schema.node('heading', { level: 2 }, [schema.text('hello title')]),
    schema.node('paragraph', null, [schema.text('foo'), schema.node('hardBreak'), schema.text('hello')]),
    schema.node('codeBlock', null, [schema.text('print("hello")')]),
  ])
}

test('collectMatches：跨 mark 命中、各块分别命中、位置能还原出原文', () => {
  const doc = makeDoc()
  const matches = collectMatches(doc, 'hello', false)
  // 段落 2 处 + 标题 1 + hardBreak 后 1 + 代码块 1
  assert.equal(matches.length, 5)
  for (const m of matches) {
    assert.equal(doc.textBetween(m.from, m.to, '', ''), 'hello', `位置 ${m.from}-${m.to} 应正好是 hello`)
  }
  // 第一处跨了普通文本与加粗文本两个节点
  assert.equal(doc.textBetween(matches[0]!.from, matches[0]!.to, '', ''), 'hello')
})

test('collectMatches：不跨段落、不跨 hardBreak', () => {
  const doc = makeDoc()
  // 段落末尾的 hello 与标题开头的 hello 相邻但不跨块命中
  assert.deepEqual(collectMatches(doc, 'helloh', false), [])
  // hardBreak 两侧不跨
  assert.deepEqual(collectMatches(doc, 'foohello', false), [])
})

test('collectMatches：大小写与空查询', () => {
  const doc = makeDoc()
  assert.equal(collectMatches(doc, 'HELLO', false).length, 5)
  assert.equal(collectMatches(doc, 'HELLO', true).length, 0)
  assert.equal(collectMatches(doc, 'hello', true).length, 5)
  assert.deepEqual(collectMatches(doc, '', false), [])
})
