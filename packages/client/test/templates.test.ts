import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { JSONContent } from '@tiptap/core'
import {
  TEMPLATES, TEMPLATE_NODE_TYPES, getTemplate, isEmptyDoc, isTemplateId,
} from '../src/ui/templates.ts'

function walk(node: JSONContent, visit: (node: JSONContent) => void): void {
  visit(node)
  for (const child of node.content ?? []) walk(child, visit)
}

test('四个模板都在，且空白模板不写内容', () => {
  assert.deepEqual(TEMPLATES.map((t) => t.id), ['blank', 'minutes', 'todo', 'weekly'])
  assert.equal(getTemplate('blank')?.content, null)
  for (const id of ['minutes', 'todo', 'weekly'] as const) {
    assert.ok(getTemplate(id)?.content, `${id} 应有内容`)
  }
})

test('模板只用已注册节点，不会因未知节点被静默丢弃', () => {
  for (const template of TEMPLATES) {
    if (!template.content) continue
    walk(template.content, (node) => {
      if (!node.type) return
      assert.ok(
        TEMPLATE_NODE_TYPES.includes(node.type),
        `${template.id} 使用了未登记节点 ${node.type}`,
      )
    })
  }
})

test('模板标题层级不超过 3，且至少有一个 H1（保证大纲收录）', () => {
  for (const template of TEMPLATES) {
    if (!template.content) continue
    const levels: number[] = []
    walk(template.content, (node) => {
      if (node.type === 'heading') levels.push(Number(node.attrs?.['level'] ?? 1))
    })
    assert.ok(levels.length > 0, `${template.id} 应有标题`)
    assert.ok(levels.every((level) => level >= 1 && level <= 3), `${template.id} 标题层级越界`)
    assert.ok(levels.includes(1), `${template.id} 缺少 H1`)
  }
})

test('任务项默认都未勾选，避免看起来已完成', () => {
  for (const template of TEMPLATES) {
    if (!template.content) continue
    walk(template.content, (node) => {
      if (node.type === 'taskItem') assert.equal(node.attrs?.['checked'], false)
    })
  }
})

test('isEmptyDoc：空段落算空，实质内容算非空', () => {
  const p = (text?: string): JSONContent => (text ? { type: 'paragraph', content: [{ type: 'text', text }] } : { type: 'paragraph' })
  assert.equal(isEmptyDoc(null), true)
  assert.equal(isEmptyDoc({ type: 'doc', content: [] }), true)
  assert.equal(isEmptyDoc({ type: 'doc', content: [p(), p('   ')] }), true, '纯空白不算内容')
  assert.equal(isEmptyDoc({ type: 'doc', content: [p(' '), p('正文')] }), false)
  assert.equal(isEmptyDoc({ type: 'doc', content: [{ type: 'image', attrs: { src: 'https://a/b.png' } }] }), false)
  assert.equal(isEmptyDoc({ type: 'doc', content: [{ type: 'horizontalRule' }] }), false)
  assert.equal(isEmptyDoc({ type: 'doc', content: [{ type: 'table', content: [] }] }), false)
})

test('模板内容本身不为空，注入后能被判定为已有内容', () => {
  for (const template of TEMPLATES) {
    if (!template.content) continue
    assert.equal(isEmptyDoc(template.content), false, `${template.id} 注入后应被视为非空`)
  }
})

test('isTemplateId 只认四个已知值', () => {
  for (const id of ['blank', 'minutes', 'todo', 'weekly']) assert.equal(isTemplateId(id), true)
  for (const id of ['', 'x', 'MINUTES', 'minutes ']) assert.equal(isTemplateId(id), false)
})
