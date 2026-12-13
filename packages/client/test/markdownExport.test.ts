import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { JSONContent } from '@tiptap/core'
import { toMarkdown } from '../src/ui/export/markdown.ts'
import { buildFileName } from '../src/ui/export/download.ts'

function text(value: string, marks?: JSONContent['marks']): JSONContent {
  return marks ? { type: 'text', text: value, marks } : { type: 'text', text: value }
}

function paragraph(...nodes: JSONContent[]): JSONContent {
  return { type: 'paragraph', content: nodes }
}

test('标题、段落与各类行内标记按 Markdown 语法输出', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [text('二级标题')] },
      paragraph(
        text('普通 '),
        text('粗', [{ type: 'bold' }]),
        text('斜', [{ type: 'italic' }]),
        text('删', [{ type: 'strike' }]),
        text('代码', [{ type: 'code' }]),
        text('链接', [{ type: 'link', attrs: { href: 'https://example.org/a' } }]),
      ),
    ],
  }
  assert.equal(
    toMarkdown(doc),
    '## 二级标题\n\n普通 **粗***斜*~~删~~`代码`[链接](https://example.org/a)\n',
  )
})

test('无序、有序、任务列表与嵌套层级', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              paragraph(text('父项')),
              {
                type: 'bulletList',
                content: [{ type: 'listItem', content: [paragraph(text('子项'))] }],
              },
            ],
          },
        ],
      },
      {
        type: 'orderedList',
        attrs: { start: 3 },
        content: [
          { type: 'listItem', content: [paragraph(text('第三'))] },
          { type: 'listItem', content: [paragraph(text('第四'))] },
        ],
      },
      {
        type: 'taskList',
        content: [
          { type: 'taskItem', attrs: { checked: true }, content: [paragraph(text('已买牛奶'))] },
          { type: 'taskItem', attrs: { checked: false }, content: [paragraph(text('待写报告'))] },
        ],
      },
    ],
  }
  assert.equal(
    toMarkdown(doc),
    '- 父项\n  - 子项\n\n3. 第三\n4. 第四\n\n- [x] 已买牛奶\n- [ ] 待写报告\n',
  )
})

test('引用、代码块、分隔线保持结构', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      { type: 'blockquote', content: [paragraph(text('引用一行'))] },
      { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('const a = 1')] },
      { type: 'horizontalRule' },
    ],
  }
  assert.equal(toMarkdown(doc), '> 引用一行\n\n```ts\nconst a = 1\n```\n\n---\n')
})

test('表格输出 GFM 结构，单元格里的竖线被转义', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [paragraph(text('列 A'))] },
              { type: 'tableHeader', content: [paragraph(text('列 B'))] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [paragraph(text('a|b'))] },
              { type: 'tableCell', content: [paragraph(text('2'))] },
            ],
          },
        ],
      },
    ],
  }
  assert.equal(toMarkdown(doc), '| 列 A | 列 B |\n| --- | --- |\n| a\\|b | 2 |\n')
})

test('中文、emoji、含括号的长 URL 都能安全输出', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      paragraph(
        text('温度 🌡️ 25°C，湿度 40%'),
        text('长链接', [{
          type: 'link',
          attrs: { href: 'https://example.org/wiki/A_(b)?q=1&x=文档#段' },
        }]),
      ),
    ],
  }
  const md = toMarkdown(doc)
  assert.match(md, /温度 🌡️ 25°C，湿度 40%/)
  assert.ok(md.includes('<https://example.org/wiki/A_(b)?q=1&x=文档#段>'), md)
})

test('非 http(s)/mailto 协议不输出为链接，只保留文字', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      paragraph(
        text('点我', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }]),
        text('也能删', [{ type: 'link', attrs: { href: 'file:///etc/passwd' } }]),
      ),
    ],
  }
  const md = toMarkdown(doc)
  assert.equal(md, '点我也能删\n')
})

test('正文里的 Markdown 语法字符被转义，空文档输出空串', () => {
  const doc: JSONContent = {
    type: 'doc',
    content: [paragraph(text('a*b_c[d] <script> `x`'))],
  }
  assert.equal(toMarkdown(doc), 'a\\*b\\_c\\[d\\] \\<script\\> \\`x\\`\n')
  assert.equal(toMarkdown({ type: 'doc', content: [] }), '')
  assert.equal(toMarkdown({ type: 'doc', content: [paragraph()] }), '')
})

test('导出文件名过滤非法字符、去掉路径穿越，并带日期戳', () => {
  const date = new Date(2026, 11, 13)
  assert.equal(
    buildFileName({ code: 'ABC234', extension: 'md', date }),
    'ABC234-20261213.md',
  )
  assert.equal(
    buildFileName({ code: 'ABC234', title: '报告:第一期/草稿', extension: 'html', date }),
    '报告-第一期-草稿-ABC234-20261213.html',
  )
  assert.equal(
    buildFileName({ code: 'ABC234', title: '../../etc/passwd', extension: 'md', date }),
    'etc-passwd-ABC234-20261213.md',
  )
  assert.equal(
    buildFileName({ code: 'ABC234', title: '   ', extension: 'md', date }),
    'ABC234-20261213.md',
  )
})
