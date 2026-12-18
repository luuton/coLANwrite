import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Schema, type Node as PMNode } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import {
  BLOCK_NON_TEXT,
  SLASH_ITEMS,
  blockTextOf,
  clampSlashSelection,
  detectSlashTrigger,
  filterSlashItems,
  findSlashTrigger,
  moveSlashSelection,
  placeSlashMenu,
} from '../src/ui/slashMenu.ts'

test('detectSlashTrigger：块首 `/` 与带查询的触发', () => {
  assert.deepEqual(detectSlashTrigger('', 0), null)
  assert.deepEqual(detectSlashTrigger('/', 1), { slashOffset: 0, endOffset: 1, query: '' })
  assert.deepEqual(detectSlashTrigger('/h1', 3), { slashOffset: 0, endOffset: 3, query: 'h1' })
  assert.deepEqual(detectSlashTrigger('   /标题', 6), {
    slashOffset: 3, endOffset: 6, query: '标题',
  })
  // 光标在 `>` 之后、token 之内都算在触发范围里
  assert.equal(detectSlashTrigger('/table', 2)?.query, 'table')
  assert.equal(detectSlashTrigger('/table', 1)?.query, 'table')
})

test('detectSlashTrigger：光标离开触发范围或删除 `/` 后关闭', () => {
  assert.equal(detectSlashTrigger('/h1', 0), null)
  assert.equal(detectSlashTrigger('  /h1', 2), null)
  assert.equal(detectSlashTrigger('/h1 ', 4), null)
  assert.equal(detectSlashTrigger('/h1', 4), null)
  assert.equal(detectSlashTrigger('/h1', -1), null)
  assert.equal(detectSlashTrigger('/h1 ', 3)?.query, 'h1')
  assert.equal(detectSlashTrigger('', 1), null)
  // 删除 `/` 或输入空白后不再是触发
  assert.equal(detectSlashTrigger('h1', 2), null)
  assert.equal(detectSlashTrigger(' / h1', 5), null)
})

test('detectSlashTrigger：普通正文里的斜杠不触发（URL / 日期 / 句中）', () => {
  assert.equal(detectSlashTrigger('hello /', 7), null)
  assert.equal(detectSlashTrigger('https://example.com', 19), null)
  assert.equal(detectSlashTrigger('  https://example.com/a', 23), null)
  assert.equal(detectSlashTrigger('2026/12/18', 10), null)
  assert.equal(detectSlashTrigger('a/b', 3), null)
  // 非空白占位符（hardBreak / image）在块首，不算空白
  assert.equal(detectSlashTrigger(BLOCK_NON_TEXT + '/h1', 4), null)
})

test('blockTextOf 与 findSlashTrigger：绝对位置、块首空白、嵌套块与代码块排除', () => {
  const schema = new Schema({
    nodes: {
      doc: { content: 'block+' },
      paragraph: { content: 'inline*', group: 'block' },
      heading: { content: 'inline*', group: 'block', attrs: { level: { default: 1 } } },
      codeBlock: { content: 'text*', group: 'block', code: true },
      blockquote: { content: 'block+', group: 'block' },
      hardBreak: { inline: true, group: 'inline' },
      text: { group: 'inline' },
    },
    marks: {},
  })
  const paragraph = (content: PMNode[]) => schema.node('paragraph', null, content)
  const text = (value: string) => schema.text(value)
  const stateAt = (doc: PMNode, from: number, to = from): EditorState => EditorState.create({
    doc,
    selection: TextSelection.create(doc, from, to),
  })

  // 段首 `/h1`：文本块内容起点在文档位置 1
  const p1 = schema.node('doc', null, [paragraph([text('/h1')])])
  assert.deepEqual(findSlashTrigger(stateAt(p1, 4)), { from: 1, to: 4, query: 'h1' })

  // 前导空白 + `/h2`
  const p2 = schema.node('doc', null, [paragraph([text('  /h2')])])
  assert.deepEqual(findSlashTrigger(stateAt(p2, 6)), { from: 3, to: 6, query: 'h2' })
  // 光标在 `/` 前不触发
  assert.equal(findSlashTrigger(stateAt(p2, 3)), null)

  // 标题里同样可用
  const heading = schema.node('doc', null, [
    schema.node('heading', { level: 2 }, [text('/h3')]),
  ])
  assert.deepEqual(findSlashTrigger(stateAt(heading, 4)), { from: 1, to: 4, query: 'h3' })

  // 嵌套在引用里的段落：位置按实际文本块内容起点计算
  const quote = schema.node('doc', null, [
    schema.node('blockquote', null, [paragraph([text('/quote')])]),
  ])
  assert.deepEqual(findSlashTrigger(stateAt(quote, 8)), { from: 2, to: 8, query: 'quote' })

  // 代码块内不触发
  const code = schema.node('doc', null, [
    schema.node('codeBlock', null, [text('/h1')]),
  ])
  assert.equal(findSlashTrigger(stateAt(code, 4)), null)

  // 有选区（非折叠光标）时关闭
  assert.equal(findSlashTrigger(stateAt(p1, 1, 4)), null)

  // 光标在 token 外（尾随空白后）关闭
  const p3 = schema.node('doc', null, [paragraph([text('/h1 ')])])
  assert.equal(findSlashTrigger(stateAt(p3, 5)), null)
  assert.deepEqual(findSlashTrigger(stateAt(p3, 4)), { from: 1, to: 4, query: 'h1' })

  // hardBreak 占一位，块首存在非文本节点时不算空白
  const withBreak = schema.node('doc', null, [
    paragraph([schema.node('hardBreak'), text('/h1')]),
  ])
  assert.equal(blockTextOf(withBreak.firstChild!), BLOCK_NON_TEXT + '/h1')
  assert.equal(findSlashTrigger(stateAt(withBreak, 5)), null)
})

test('SLASH_ITEMS：中文标签齐全且顺序稳定', () => {
  assert.deepEqual(SLASH_ITEMS.map((item) => item.label), [
    '标题 1', '标题 2', '标题 3',
    '无序列表', '有序列表', '任务列表',
    '引用', '代码块', '分隔线', '表格',
  ])
  const table = SLASH_ITEMS.find((item) => item.id === 'table')
  assert.equal(table?.detail, '3×3，带表头')
})

test('filterSlashItems：中文、别名、大小写与空白归一', () => {
  const ids = (query: string): string[] => filterSlashItems(query).map((item) => item.id)

  assert.equal(ids('').length, SLASH_ITEMS.length)
  assert.equal(ids('   ').length, SLASH_ITEMS.length)
  assert.deepEqual(ids('h1'), ['heading1'])
  assert.deepEqual(ids('H2'), ['heading2'])
  assert.deepEqual(ids('H3'), ['heading3'])
  assert.deepEqual(ids('标题1'), ['heading1'])
  assert.deepEqual(ids('标题 2'), ['heading2'])
  assert.deepEqual(ids('标题'), ['heading1', 'heading2', 'heading3'])
  assert.deepEqual(ids('列表'), ['bulletList', 'orderedList', 'taskList'])
  assert.deepEqual(ids('BULLET'), ['bulletList'])
  assert.deepEqual(ids('无序'), ['bulletList'])
  assert.deepEqual(ids('ol'), ['orderedList'])
  assert.deepEqual(ids('有序'), ['orderedList'])
  assert.deepEqual(ids('Todo'), ['taskList'])
  assert.deepEqual(ids('待办'), ['taskList'])
  assert.deepEqual(ids('quote'), ['blockquote'])
  assert.deepEqual(ids('  CODE  '), ['codeBlock'])
  assert.deepEqual(ids('HR'), ['horizontalRule'])
  assert.deepEqual(ids('table'), ['table'])
  assert.deepEqual(ids('3x3'), ['table'])
  assert.deepEqual(ids('分隔'), ['horizontalRule'])
  assert.deepEqual(ids('zzzz'), [])
})

test('moveSlashSelection / clampSlashSelection：循环与夹取', () => {
  assert.equal(moveSlashSelection(0, 3, 1), 1)
  assert.equal(moveSlashSelection(2, 3, 1), 0)
  assert.equal(moveSlashSelection(0, 3, -1), 2)
  assert.equal(moveSlashSelection(1, 3, -1), 0)
  assert.equal(moveSlashSelection(0, 3, 7), 1)
  assert.equal(moveSlashSelection(0, 0, 1), 0)
  assert.equal(moveSlashSelection(4, 0, -1), 0)

  assert.equal(clampSlashSelection(5, 3), 2)
  assert.equal(clampSlashSelection(-2, 3), 0)
  assert.equal(clampSlashSelection(1, 0), 0)
  assert.equal(clampSlashSelection(2, 5), 2)
})

test('placeSlashMenu：下方优先、右侧与底部夹取/翻转', () => {
  const viewport = { width: 1000, height: 800 }
  const size = { width: 240, height: 200 }

  assert.deepEqual(
    placeSlashMenu({ left: 100, top: 100, bottom: 120 }, viewport, size),
    { left: 100, top: 126, placement: 'below' },
  )
  // 右侧溢出时向左收进视口
  assert.deepEqual(
    placeSlashMenu({ left: 900, top: 100, bottom: 120 }, viewport, size),
    { left: 752, top: 126, placement: 'below' },
  )
  // 左侧溢出与菜单宽于视口时至少保留边距
  assert.equal(placeSlashMenu({ left: -20, top: 100, bottom: 120 }, viewport, size).left, 8)
  assert.equal(
    placeSlashMenu({ left: 50, top: 100, bottom: 120 }, { width: 200, height: 800 }, size).left,
    8,
  )
  // 下方放不下但有足够上方空间则翻转到上方
  assert.deepEqual(
    placeSlashMenu({ left: 100, top: 700, bottom: 720 }, viewport, size),
    { left: 100, top: 494, placement: 'above' },
  )
  // 上下都放不下时夹在视口内
  assert.deepEqual(
    placeSlashMenu({ left: 50, top: 100, bottom: 120 }, { width: 1000, height: 300 }, { width: 240, height: 260 }),
    { left: 50, top: 32, placement: 'below' },
  )
})
