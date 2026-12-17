import type { JSONContent } from '@tiptap/core'

/**
 * 文档模板。
 *
 * 只在新房创建时由创建者注入一次，内容用 ProseMirror JSON 表达，
 * 与导出、版本恢复走同一条结构，受 schema 校验。
 *
 * 硬约束：模板只能使用已注册的节点，否则会被静默丢弃；
 * 标题层级不超过 3，保证建立后立刻出现在大纲面板里。
 */

export type TemplateId = 'blank' | 'minutes' | 'todo' | 'weekly'

export interface DocumentTemplate {
  id: TemplateId
  name: string
  summary: string
  /** 卡片上展示的骨架小节 */
  sections: string[]
  /** 空白模板为 null：不写入任何节点 */
  content: JSONContent | null
}

const heading = (level: 1 | 2, text: string): JSONContent => ({
  type: 'heading',
  attrs: { level },
  content: [{ type: 'text', text }],
})

const paragraph = (text = ''): JSONContent => (
  text ? { type: 'paragraph', content: [{ type: 'text', text }] } : { type: 'paragraph' }
)

const taskItem = (text = ''): JSONContent => ({
  type: 'taskItem',
  attrs: { checked: false },
  content: [paragraph(text)],
})

const taskList = (items: string[]): JSONContent => ({
  type: 'taskList',
  content: items.map(taskItem),
})

const orderedList = (items: string[]): JSONContent => ({
  type: 'orderedList',
  attrs: { start: 1, type: null },
  content: items.map((text) => ({ type: 'listItem', content: [paragraph(text)] })),
})

const doc = (nodes: JSONContent[]): JSONContent => ({ type: 'doc', content: nodes })

export const TEMPLATES: readonly DocumentTemplate[] = [
  {
    id: 'blank',
    name: '空白',
    summary: '从零开始写',
    sections: [],
    content: null,
  },
  {
    id: 'minutes',
    name: '会议纪要',
    summary: '议题、决议与待办一次记全',
    sections: ['参会人员', '议题', '决议', '待办事项'],
    content: doc([
      heading(1, '会议纪要'),
      paragraph('时间：            地点：            记录人：'),
      heading(2, '参会人员'),
      paragraph(),
      heading(2, '议题'),
      orderedList(['', '']),
      heading(2, '决议'),
      paragraph(),
      heading(2, '待办事项'),
      taskList(['', '', '']),
    ]),
  },
  {
    id: 'todo',
    name: '待办清单',
    summary: '今天与本周两组勾选框',
    sections: ['今天', '本周'],
    content: doc([
      heading(1, '待办清单'),
      paragraph('截止日期：'),
      heading(2, '今天'),
      taskList(['', '', '']),
      heading(2, '本周'),
      taskList(['', '', '']),
    ]),
  },
  {
    id: 'weekly',
    name: '项目周报',
    summary: '进展、计划与风险三段式',
    sections: ['本周进展', '下周计划', '风险与阻塞'],
    content: doc([
      heading(1, '项目周报'),
      paragraph('周期：            负责人：'),
      heading(2, '本周进展'),
      orderedList(['', '', '']),
      heading(2, '下周计划'),
      taskList(['', '', '']),
      heading(2, '风险与阻塞'),
      paragraph(),
    ]),
  },
]

export function getTemplate(id: TemplateId): DocumentTemplate | undefined {
  return TEMPLATES.find((template) => template.id === id)
}

/** 模板允许出现的节点类型，单测据此防止用了未注册节点导致内容被静默丢弃 */
export const TEMPLATE_NODE_TYPES: readonly string[] = [
  'doc', 'heading', 'paragraph', 'text',
  'orderedList', 'bulletList', 'listItem',
  'taskList', 'taskItem',
]

export function isTemplateId(value: string | null | undefined): value is TemplateId {
  return value === 'blank' || value === 'minutes' || value === 'todo' || value === 'weekly'
}

/**
 * 判断文档是否为空（无任何实质内容）。
 *
 * 只用于「要不要注入模板」：空段落算空，图片、表格、代码块、分隔线都算已有内容，
 * 避免把模板塞进一份已经写过的文档。
 */
export function isEmptyDoc(json: JSONContent | null | undefined): boolean {
  if (!json) return true
  let filled = false
  const walk = (node: JSONContent): void => {
    if (filled) return
    if (node.type === 'text' && (node.text ?? '').trim().length > 0) {
      filled = true
      return
    }
    if (node.type === 'image' || node.type === 'table'
      || node.type === 'horizontalRule' || node.type === 'codeBlock') {
      filled = true
      return
    }
    for (const child of node.content ?? []) walk(child)
  }
  walk(json)
  return !filled
}
