import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { JSONContent } from '@tiptap/core'
import {
  buildAnchorHash,
  collectHeadings,
  findAnchorIndex,
  occurrenceOf,
  parseAnchorHash,
} from '../src/ui/outline.ts'

function heading(text: string, level: number): JSONContent {
  return { type: 'heading', attrs: { level }, content: text ? [{ type: 'text', text }] : [] }
}

function doc(...nodes: JSONContent[]): JSONContent {
  return { type: 'doc', content: nodes }
}

function paragraph(text: string): JSONContent {
  return { type: 'paragraph', content: [{ type: 'text', text }] }
}

test('只收录 H1–H3，并保持出现顺序', () => {
  const tree = doc(
    heading('一、背景', 1),
    paragraph('正文不算标题'),
    heading('1.1 现状', 2),
    heading('1.1.1 细节', 3),
    heading('1.1.1.1 过深', 4),
    heading('二、设计', 1),
  )
  assert.deepEqual(collectHeadings(tree), [
    { level: 1, text: '一、背景' },
    { level: 2, text: '1.1 现状' },
    { level: 3, text: '1.1.1 细节' },
    { level: 1, text: '二、设计' },
  ])
})

test('空文档与只有过深标题时返回空数组', () => {
  assert.deepEqual(collectHeadings(doc()), [])
  assert.deepEqual(collectHeadings(doc(heading('太深', 4))), [])
})

test('标题文本跨多个 text 节点时能拼完整', () => {
  const tree = doc({
    type: 'heading',
    attrs: { level: 2 },
    content: [
      { type: 'text', text: '温度' },
      { type: 'text', text: '记录器', marks: [{ type: 'bold' }] },
    ],
  })
  assert.deepEqual(collectHeadings(tree), [{ level: 2, text: '温度记录器' }])
})

test('锚点编码与解析往返一致，含中文、emoji、特殊字符', () => {
  for (const text of ['一、背景', '温度 🌡️ 25°C', 'A|B & C', 'a=b&c#d', '带 空格 的标题']) {
    const hash = buildAnchorHash(text)
    const parsed = parseAnchorHash(hash)
    assert.deepEqual(parsed, { text, occurrence: 1 }, `${text} 往返失败`)
  }
})

test('同名标题通过序号区分，且不与含特殊字符的标题混淆', () => {
  const hash = buildAnchorHash('小结', 2)
  assert.deepEqual(parseAnchorHash(hash), { text: '小结', occurrence: 2 })

  // 文本里本身带 &n= 时，编码后不会和序号分隔符混淆
  const tricky = buildAnchorHash('标题&n=3')
  assert.deepEqual(parseAnchorHash(tricky), { text: '标题&n=3', occurrence: 1 })
})

test('非法或空锚点返回 null', () => {
  for (const hash of ['', '#', '#foo', '#h=', '#h=%E4%zz', '#h=%20']) {
    assert.equal(parseAnchorHash(hash), null, hash)
  }
})

test('按文本与序号定位到正确的大纲项', () => {
  const items = [{ text: '一、背景' }, { text: '小结' }, { text: '二、设计' }, { text: '小结' }]
  assert.equal(findAnchorIndex(items, { text: '二、设计', occurrence: 1 }), 2)
  assert.equal(findAnchorIndex(items, { text: '小结', occurrence: 1 }), 1)
  assert.equal(findAnchorIndex(items, { text: '小结', occurrence: 2 }), 3)
  assert.equal(findAnchorIndex(items, { text: '不存在的标题', occurrence: 1 }), -1)
  assert.equal(findAnchorIndex(items, { text: '小结', occurrence: 3 }), -1)
})

test('生成链接时按同名出现次数编号', () => {
  const items = [{ text: '小结' }, { text: '别处' }, { text: '小结' }, { text: '小结' }]
  assert.equal(occurrenceOf(items, 0), 1)
  assert.equal(occurrenceOf(items, 2), 2)
  assert.equal(occurrenceOf(items, 3), 3)
  assert.equal(occurrenceOf(items, 1), 1)
})
