import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { JSONContent } from '@tiptap/core'
import {
  markdownToNodes, normalizeCodeLanguage, splitBatches, MAX_IMPORT_BYTES,
} from '../src/ui/markdownImport.ts'
import { toMarkdown } from '../src/ui/export/markdown.ts'

const textOf = (node: JSONContent | undefined): string => {
  if (!node) return ''
  if (node.type === 'text') return node.text ?? ''
  return (node.content ?? []).map(textOf).join('')
}

test('标题、段落与行内格式', () => {
  const md = '# 一级 **粗**\n\n## 二级\n\n段落 *斜* ~~删~~ `码` [链](https://a.com)'
  const { nodes, stats } = markdownToNodes(md)
  assert.equal(nodes[0]!.type, 'heading')
  assert.equal(nodes[0]!.attrs?.['level'], 1)
  assert.ok(JSON.stringify(nodes[0]).includes('"bold"'))
  const paragraph = nodes.find((n) => n.type === 'paragraph')!
  const marks = JSON.stringify(paragraph)
  assert.ok(marks.includes('"italic"') && marks.includes('"strike"') && marks.includes('"code"') && marks.includes('"link"'))
  assert.ok(marks.includes('https://a.com'))
  assert.equal(stats.headings, 2)
})

test('图片：外链转 image 块；data 图片保留 alt 文字并计数', () => {
  const md = '前文 ![示意图](https://a.com/x.png) 后文\n\n![内嵌](data:image/png;base64,AAAA) 后缀'
  const { nodes, stats, warnings } = markdownToNodes(md)
  const image = nodes.find((n) => n.type === 'image')!
  assert.ok(image, '应生成 image 节点')
  assert.equal(image.attrs?.['src'], 'https://a.com/x.png')
  assert.equal(image.attrs?.['alt'], '示意图')
  assert.equal(nodes[0]!.type, 'paragraph')
  assert.equal(textOf(nodes[0]), '前文')
  const last = nodes[nodes.length - 1]!
  assert.equal(last.type, 'paragraph')
  assert.equal(textOf(last), '内嵌 后缀')
  assert.equal(stats.skippedImages, 1)
  assert.ok(warnings.some((w) => w.includes('跳过 1 张')))
})

test('链接：只保留 http/https/mailto，非法链接留文字去链接', () => {
  const { nodes, stats } = markdownToNodes('[好](https://a.com) [坏](javascript:alert(1)) [信](mailto:a@b.com)')
  const json = JSON.stringify(nodes)
  assert.ok(json.includes('https://a.com'))
  assert.ok(json.includes('mailto:a@b.com'))
  assert.ok(!json.includes('javascript:'))
  assert.ok(textOf(nodes[0]).includes('坏'))
  assert.equal(stats.skippedLinks, 1)
})

test('列表：无序、有序起点、嵌套、任务列表', () => {
  const md = [
    '- 一', '- 二', '  - 嵌套', '',
    '3. 三', '4. 四', '',
    '- [ ] 待办', '- [x] 完成',
  ].join('\n')
  const { nodes } = markdownToNodes(md)
  const bullet = nodes.find((n) => n.type === 'bulletList')!
  assert.equal(bullet.content?.length, 2)
  assert.equal(bullet.content?.[1]?.content?.some((c) => c.type === 'bulletList'), true, '第二项应含嵌套列表')
  const ordered = nodes.find((n) => n.type === 'orderedList')!
  assert.equal(ordered.attrs?.['start'], 3)
  const tasks = nodes.find((n) => n.type === 'taskList')!
  assert.equal(tasks.content?.length, 2)
  assert.equal(tasks.content?.[0]?.attrs?.['checked'], false)
  assert.equal(tasks.content?.[1]?.attrs?.['checked'], true)
  assert.equal(tasks.content?.[0]?.type, 'taskItem')
})

test('普通列表与任务列表（空行分隔）被 marked 合并成一个 token 时按连续段拆开', () => {
  const md = '- 项一\n- 项二\n\n- [ ] 待办\n- [x] 完成'
  const { nodes } = markdownToNodes(md)
  assert.equal(nodes.length, 2)
  assert.equal(nodes[0]!.type, 'bulletList')
  assert.equal(nodes[0]!.content?.length, 2)
  assert.equal(nodes[1]!.type, 'taskList')
  assert.equal(nodes[1]!.content?.length, 2)
  assert.equal(nodes[1]!.content?.[1]?.attrs?.['checked'], true)
})

test('代码块：语言别名归一，未知语言与未标注回纯文本', () => {
  const md = '```js\nlet x = 1\n```\n\n```py\nprint(1)\n```\n\n```weirdlang\ny\n```\n\n```\nz\n```'
  const { nodes, stats } = markdownToNodes(md)
  const codes = nodes.filter((n) => n.type === 'codeBlock')
  assert.deepEqual(codes.map((c) => c.attrs?.['language']), ['javascript', 'python', null, null])
  assert.equal(textOf(codes[0]), 'let x = 1')
  assert.equal(stats.codeBlocks, 4)
})

test('normalizeCodeLanguage 别名与边界', () => {
  assert.equal(normalizeCodeLanguage('JS'), 'javascript')
  assert.equal(normalizeCodeLanguage('c++'), 'cpp')
  assert.equal(normalizeCodeLanguage('html'), 'xml')
  assert.equal(normalizeCodeLanguage('yml'), 'yaml')
  assert.equal(normalizeCodeLanguage('sh'), 'bash')
  assert.equal(normalizeCodeLanguage('unknown'), null)
  assert.equal(normalizeCodeLanguage(''), null)
  assert.equal(normalizeCodeLanguage(null), null)
})

test('表格：表头行 + 数据行，单元格支持行内格式', () => {
  const md = '| A | B |\n| --- | --- |\n| 1 | **2** |'
  const { nodes, stats } = markdownToNodes(md)
  const table = nodes.find((n) => n.type === 'table')!
  assert.equal(table.content?.length, 2)
  const headRow = table.content![0]!
  assert.equal(headRow.content?.length, 2)
  assert.equal(headRow.content?.[0]?.type, 'tableHeader')
  const bodyRow = table.content![1]!
  assert.equal(bodyRow.content?.[0]?.type, 'tableCell')
  assert.ok(JSON.stringify(bodyRow.content?.[1]).includes('"bold"'))
  assert.equal(stats.tables, 1)
})

test('引用、分隔线、HTML 降级与 <br>', () => {
  const md = '> 引用 **粗**\n\n---\n\n<div>第一行<br>第二行</div>\n\n文本 <b>粗</b> 结束'
  const { nodes } = markdownToNodes(md)
  const quote = nodes.find((n) => n.type === 'blockquote')!
  assert.ok(JSON.stringify(quote).includes('"bold"'))
  assert.ok(nodes.some((n) => n.type === 'horizontalRule'))
  const htmlP = nodes.find((n) => n.type === 'paragraph' && textOf(n).startsWith('第一行'))!
  assert.ok(JSON.stringify(htmlP).includes('hardBreak'))
  const inlineP = nodes.find((n) => n.type === 'paragraph' && textOf(n).includes('文本'))!
  assert.equal(textOf(inlineP), '文本 粗 结束')
})

test('BOM / CRLF / 空文件', () => {
  assert.deepEqual(markdownToNodes('\uFEFF\r\n\r\n').nodes, [])
  assert.deepEqual(markdownToNodes('   \n\t').nodes, [])
  const { nodes } = markdownToNodes('\uFEFF# 标题\r\n\r\n正文')
  assert.equal(nodes[0]!.type, 'heading')
  assert.equal(nodes[1]!.type, 'paragraph')
  assert.equal(textOf(nodes[1]), '正文')
})

test('splitBatches：按块数与体积分批，不丢不重', () => {
  const nodes: JSONContent[] = Array.from({ length: 250 }, (_, i) => ({
    type: 'paragraph', content: [{ type: 'text', text: `第 ${i} 段` }],
  }))
  const batches = splitBatches(nodes)
  assert.ok(batches.length >= 3, '250 块应至少拆成 3 批')
  assert.ok(batches.every((b) => b.length <= 100))
  assert.deepEqual(batches.flat(), nodes)
  assert.equal(MAX_IMPORT_BYTES, 512 * 1024)
})

test('往返：导出 → 导入 → 再导出，结构与文本一致', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '周报' }] },
      { type: 'paragraph', content: [
        { type: 'text', text: '普通 ' },
        { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
        { type: 'text', text: ' 与 ' },
        { type: 'text', text: '代码', marks: [{ type: 'code' }] },
      ] },
      { type: 'bulletList', content: [
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '项一' }] }] },
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '项二' }] }] },
      ] },
      { type: 'taskList', content: [
        { type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '待办' }] }] },
        { type: 'taskItem', attrs: { checked: true }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '完成' }] }] },
      ] },
      { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: '引用' }] }] },
      { type: 'codeBlock', attrs: { language: 'python' }, content: [{ type: 'text', text: 'print(1)' }] },
      { type: 'image', attrs: { src: 'https://a.com/x.png', alt: '图' } },
      { type: 'horizontalRule' },
      { type: 'table', content: [
        { type: 'tableRow', content: [
          { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'A' }] }] },
          { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'B' }] }] },
        ] },
        { type: 'tableRow', content: [
          { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '1' }] }] },
          { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '2' }] }] },
        ] },
      ] },
    ],
  }

  const md1 = toMarkdown(doc)
  const imported = markdownToNodes(md1)
  const doc2: JSONContent = { type: 'doc', content: imported.nodes }
  const md2 = toMarkdown(doc2)
  if (md2 !== md1) {
    console.log('--- md1 ---\n' + md1 + '\n--- md2 ---\n' + md2)
  }
  assert.equal(md2, md1, '往返后的 Markdown 应与原始一致')
})
