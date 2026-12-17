import type { Node as PMNode } from '@tiptap/pm/model'
import type { EditorState } from '@tiptap/pm/state'

/** 纯文本块里非文本行内节点（hardBreak / image 等）在触发串中的占位符。 */
export const BLOCK_NON_TEXT = String.fromCharCode(0xfffc)

export interface SlashTrigger {
  /** 斜杠在文本块内容中的偏移（相对文本块起点，允许块首有空白） */
  slashOffset: number
  /** `/...` token 的结束偏移（不含后续空白） */
  endOffset: number
  /** `/` 之后输入到当前 token 的查询文本 */
  query: string
}

export interface SlashRange {
  /** `/` 在文档中的绝对位置 */
  from: number
  /** `/...` 结束时的绝对位置 */
  to: number
  query: string
}

export type SlashItemId =
  | 'heading1'
  | 'heading2'
  | 'heading3'
  | 'bulletList'
  | 'orderedList'
  | 'taskList'
  | 'blockquote'
  | 'codeBlock'
  | 'horizontalRule'
  | 'table'

export interface SlashItem {
  id: SlashItemId
  label: string
  icon: string
  detail?: string
  /** 英文 / 拼音 / 简称搜索别名，过滤时不区分大小写并忽略空白 */
  aliases: readonly string[]
}

export const SLASH_ITEMS: readonly SlashItem[] = [
  {
    id: 'heading1',
    label: '标题 1',
    icon: 'H1',
    aliases: ['h1', 'heading 1', 'heading1', 'title', '一级标题', '大标题', 'biaoti1'],
  },
  {
    id: 'heading2',
    label: '标题 2',
    icon: 'H2',
    aliases: ['h2', 'heading 2', 'heading2', 'subtitle', '二级标题', 'biaoti2'],
  },
  {
    id: 'heading3',
    label: '标题 3',
    icon: 'H3',
    aliases: ['h3', 'heading 3', 'heading3', '三级标题', 'biaoti3'],
  },
  {
    id: 'bulletList',
    label: '无序列表',
    icon: '•',
    aliases: ['ul', 'bullet', 'bullet list', 'unordered list', 'list', '无序', '项目符号', '列表', 'wuxu'],
  },
  {
    id: 'orderedList',
    label: '有序列表',
    icon: '1.',
    aliases: ['ol', 'ordered', 'ordered list', 'numbered list', '编号列表', '有序', 'youxu'],
  },
  {
    id: 'taskList',
    label: '任务列表',
    icon: '☑',
    aliases: ['todo', 'task', 'task list', 'checklist', 'checkbox', '待办', '待办清单', '清单', 'renwu'],
  },
  {
    id: 'blockquote',
    label: '引用',
    icon: '❝',
    aliases: ['quote', 'blockquote', 'citation', '引述', '引用块', 'yinyong'],
  },
  {
    id: 'codeBlock',
    label: '代码块',
    icon: '</>',
    aliases: ['code', 'codeblock', 'code block', 'pre', '代码', 'daima'],
  },
  {
    id: 'horizontalRule',
    label: '分隔线',
    icon: '—',
    aliases: ['hr', 'divider', 'rule', 'horizontal rule', 'separator', '分割线', '水平线', 'fenge'],
  },
  {
    id: 'table',
    label: '表格',
    icon: '▦',
    detail: '3×3，带表头',
    aliases: ['table', 'grid', '3x3', '3×3', '表格3x3', 'biaoge'],
  },
]

/**
 * 从文本块内容检测斜杠触发。
 *
 * 只有块首（允许前导空白）的 `/token` 才算触发；查询 token 内不能有空白，
 * 光标必须落在 `/` 之后到 token 末尾之间——删除 `/` 或把光标移出触发范围都会返回 null。
 * 普通正文里的 `/`（URL、日期等）前面有非空白字符，不会触发。
 */
export function detectSlashTrigger(blockText: string, caretOffset: number): SlashTrigger | null {
  if (caretOffset < 0 || caretOffset > blockText.length) return null
  let start = 0
  while (start < blockText.length && /\s/.test(blockText[start]!)) start += 1
  if (blockText[start] !== '/') return null
  let end = start + 1
  while (end < blockText.length && !/\s/.test(blockText[end]!)) end += 1
  if (caretOffset < start + 1 || caretOffset > end) return null
  return {
    slashOffset: start,
    endOffset: end,
    query: blockText.slice(start + 1, end),
  }
}

/** 把文本块行内内容展开成与 `$from.parentOffset` 等长的字符串（非文本节点用占位符）。 */
export function blockTextOf(node: PMNode): string {
  let text = ''
  node.forEach((child) => {
    if (child.isText) text += child.text ?? ''
    else text += BLOCK_NON_TEXT.repeat(Math.max(1, child.nodeSize))
  })
  return text
}

/** 在编辑器状态里定位当前光标处的斜杠触发，并换算成文档绝对位置。 */
export function findSlashTrigger(state: EditorState): SlashRange | null {
  const { selection } = state
  if (!selection.empty) return null
  const $from = selection.$from
  const parent = $from.parent
  if (!parent.isTextblock) return null
  // 代码块里不触发（StarterKit 的 codeBlock 与低亮版本都带 code 语义）
  if (parent.type.spec.code || parent.type.name === 'codeBlock') return null
  const trigger = detectSlashTrigger(blockTextOf(parent), $from.parentOffset)
  if (!trigger) return null
  const base = $from.start()
  return {
    from: base + trigger.slashOffset,
    to: base + trigger.endOffset,
    query: trigger.query,
  }
}

function normalizeSearch(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '')
}

/** 按查询文本过滤菜单项：不区分大小写，忽略空白，匹配标签、id、说明与别名。 */
export function filterSlashItems(
  query: string,
  items: readonly SlashItem[] = SLASH_ITEMS,
): SlashItem[] {
  const needle = normalizeSearch(query)
  if (!needle) return [...items]
  return items.filter((item) =>
    [item.label, item.detail ?? '', ...item.aliases]
      .some((candidate) => normalizeSearch(candidate).includes(needle))
  )
}

/** 键盘上下移动选择下标，循环回绕；空列表返回 0。 */
export function moveSlashSelection(index: number, count: number, delta: number): number {
  if (count <= 0) return 0
  return (((index + delta) % count) + count) % count
}

/** 过滤结果变短或为空时把选中下标限制在合法范围。 */
export function clampSlashSelection(index: number, count: number): number {
  if (count <= 0) return 0
  return Math.min(Math.max(0, index), count - 1)
}

export interface MenuAnchor {
  left: number
  top: number
  bottom: number
}

export interface MenuViewport {
  width: number
  height: number
}

export interface MenuSize {
  width: number
  height: number
}

export interface MenuPlacement {
  left: number
  top: number
  placement: 'below' | 'above'
}

export const SLASH_MENU_GAP = 6
export const SLASH_MENU_MARGIN = 8

/** 从光标锚点计算固定定位菜单的视口坐标，优先放在下方，放不下则翻到上方或夹在视口内。 */
export function placeSlashMenu(
  anchor: MenuAnchor,
  viewport: MenuViewport,
  size: MenuSize,
  gap: number = SLASH_MENU_GAP,
  margin: number = SLASH_MENU_MARGIN,
): MenuPlacement {
  const maxLeft = Math.max(margin, viewport.width - size.width - margin)
  const left = Math.min(Math.max(margin, anchor.left), maxLeft)
  const below = anchor.bottom + gap
  if (below + size.height <= viewport.height - margin) {
    return { left, top: below, placement: 'below' }
  }
  const above = anchor.top - gap - size.height
  if (above >= margin) {
    return { left, top: above, placement: 'above' }
  }
  return {
    left,
    top: Math.max(margin, viewport.height - size.height - margin),
    placement: 'below',
  }
}
