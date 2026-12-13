import type { JSONContent } from '@tiptap/core'
import { normalizeImageUrl } from '../../editor/image.ts'

/**
 * ProseMirror JSON → Markdown。
 *
 * 为什么手写而不是引库：项目只用到 TipTap 的固定节点集（标题/列表/引用/代码/表格/任务/链接），
 * 手写映射表足够，且是纯函数，能在 node:test 下直接跑，不需要 DOM。
 *
 * 边界（见 docs/plan/editor-features.md 的「文档导出排期与边界」）：
 * - 表格按 GFM 输出；没有表头行时把首行当表头（GFM 必须有一行表头）
 * - 链接只保留 http(s) / mailto，其余协议只留文字
 * - 代码块内容不做任何转义，避免破坏代码
 */

const BLOCK_SEPARATOR = '\n\n'

/** 会被 Markdown 解释成格式的字符，出现在普通文本里必须转义 */
const TEXT_ESCAPE = /[\\`*_[\]<>]/g

function escapeText(text: string): string {
  return text.replace(TEXT_ESCAPE, (ch) => `\\${ch}`)
}

/** 用足够长的反引号围栏包住内容，处理好内容自带的连续反引号 */
function codeSpan(text: string): string {
  if (text.length === 0) return '``'
  const longestRun = (text.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(longestRun + 1)
  const needsPad = text.startsWith('`') || text.endsWith('`')
  const pad = needsPad ? ' ' : ''
  return `${fence}${pad}${text}${pad}${fence}`
}

function isSafeHref(href: string): boolean {
  try {
    const url = new URL(href)
    return url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:'
  } catch {
    return false
  }
}

/** URL 里有括号或空格时用尖括号包住，否则原样输出 */
function formatHref(href: string): string {
  return /[\s()<>]/.test(href) ? `<${href.replace(/[<>]/g, encodeURIComponent)}>` : href
}

function applyMarks(raw: string, marks: JSONContent['marks']): string {
  if (!marks || marks.length === 0) return escapeText(raw)
  // 行内代码不参与其它标记，内容原样保留
  if (marks.some((mark) => mark.type === 'code')) return codeSpan(raw)

  let out = escapeText(raw)
  if (marks.some((mark) => mark.type === 'bold')) out = `**${out}**`
  if (marks.some((mark) => mark.type === 'italic')) out = `*${out}*`
  if (marks.some((mark) => mark.type === 'strike')) out = `~~${out}~~`

  const link = marks.find((mark) => mark.type === 'link')
  const href = typeof link?.attrs?.href === 'string' ? link.attrs.href : null
  if (href && isSafeHref(href)) out = `[${out}](${formatHref(href)})`
  return out
}

function inlineToMarkdown(nodes: JSONContent[] | undefined): string {
  if (!nodes || nodes.length === 0) return ''
  let out = ''
  for (const node of nodes) {
    if (node.type === 'hardBreak') {
      // 行尾两个空格是 Markdown 的硬换行写法
      out = `${out.trimEnd()}  \n`
      continue
    }
    if (node.type === 'text') {
      out += applyMarks(node.text ?? '', node.marks)
      continue
    }
    // 未知行内节点：退化成它自己的文本内容
    out += inlineToMarkdown(node.content)
  }
  return out
}

function indentAll(text: string, prefix: string): string {
  return text
    .split('\n')
    .map((line) => (line.length === 0 ? prefix.trimEnd() : `${prefix}${line}`))
    .join('\n')
}

function renderListItem(item: JSONContent, marker: string): string {
  const children = item.content ?? []
  const lines: string[] = []
  let first = true
  for (const child of children) {
    if (child.type === 'paragraph') {
      const text = inlineToMarkdown(child.content)
      lines.push(first ? `${marker}${text}` : `${' '.repeat(marker.length)}${text}`)
      first = false
      continue
    }
    if (child.type === 'heading') {
      lines.push(first ? `${marker}${inlineToMarkdown(child.content)}` : `${' '.repeat(marker.length)}${inlineToMarkdown(child.content)}`)
      first = false
      continue
    }
    const block = blockToMarkdown(child)
    if (!block) continue
    const prefix = first ? ' '.repeat(marker.length) : ' '.repeat(marker.length)
    lines.push(indentAll(block, prefix))
    first = false
  }
  return lines.join('\n')
}

function cellToMarkdown(cell: JSONContent): string {
  const blocks = (cell.content ?? []).map((child) => blockToMarkdown(child)).filter((block) => block.length > 0)
  const text = blocks.join('\n').replace(/\n/g, '<br>')
  // 表格里的竖线必须转义，否则会被拆成新的一列
  return text.replace(/\|/g, '\\|')
}

function tableToMarkdown(node: JSONContent): string {
  const rows = (node.content ?? []).filter((row) => row.type === 'tableRow')
  if (rows.length === 0) return ''
  const grid = rows.map((row) => (row.content ?? []).map(cellToMarkdown))
  const width = grid.reduce((max, row) => Math.max(max, row.length), 0)
  if (width === 0) return ''

  const pad = (row: string[]): string[] => {
    const out = row.slice()
    while (out.length < width) out.push('')
    return out
  }
  const line = (cells: string[]): string => `| ${cells.join(' | ')} |`
  const header = pad(grid[0] ?? [])
  const body = grid.slice(1).map(pad)
  const separator = `| ${header.map(() => '---').join(' | ')} |`
  return [line(header), separator, ...body.map(line)].join('\n')
}

function blockToMarkdown(node: JSONContent): string {
  switch (node.type) {
    case 'paragraph':
      return inlineToMarkdown(node.content)

    case 'heading': {
      const level = typeof node.attrs?.level === 'number' ? node.attrs.level : 1
      const hashes = '#'.repeat(Math.min(6, Math.max(1, level)))
      return `${hashes} ${inlineToMarkdown(node.content)}`
    }

    case 'bulletList':
      return (node.content ?? [])
        .filter((item) => item.type === 'listItem')
        .map((item) => renderListItem(item, '- '))
        .join('\n')

    case 'orderedList': {
      const start = typeof node.attrs?.start === 'number' ? node.attrs.start : 1
      return (node.content ?? [])
        .filter((item) => item.type === 'listItem')
        .map((item, index) => renderListItem(item, `${start + index}. `))
        .join('\n')
    }

    case 'taskList':
      return (node.content ?? [])
        .filter((item) => item.type === 'taskItem')
        .map((item) => renderListItem(item, item.attrs?.checked === true ? '- [x] ' : '- [ ] '))
        .join('\n')

    case 'listItem':
    case 'taskItem':
      return renderListItem(node, '- ')

    case 'blockquote': {
      const inner = (node.content ?? []).map(blockToMarkdown).filter((block) => block.length > 0).join(BLOCK_SEPARATOR)
      if (!inner) return ''
      return inner
        .split('\n')
        .map((line) => (line.length === 0 ? '>' : `> ${line}`))
        .join('\n')
    }

    case 'codeBlock': {
      const language = typeof node.attrs?.language === 'string' ? node.attrs.language : ''
      const code = (node.content ?? []).map((child) => child.text ?? '').join('')
      return `\`\`\`${language}\n${code}\n\`\`\``
    }

    case 'horizontalRule':
      return '---'

    case 'table':
      return tableToMarkdown(node)

    case 'image': {
      // 只导出外链图片；非法或内嵌地址直接跳过，避免产出打不开的链接
      const src = typeof node.attrs?.['src'] === 'string' ? node.attrs['src'] : ''
      const alt = typeof node.attrs?.['alt'] === 'string' ? node.attrs['alt'] : ''
      const safe = normalizeImageUrl(src)
      if (!safe) return ''
      return `![${escapeAltText(alt)}](${safe})`
    }

    default: {
      if (node.content && node.content.some((child) => child.type !== 'text')) {
        return node.content.map(blockToMarkdown).filter((block) => block.length > 0).join(BLOCK_SEPARATOR)
      }
      return inlineToMarkdown(node.content)
    }
  }
}

export interface MarkdownOptions {
  /** 写成一级标题；不传则不生成标题行 */
  title?: string
}

export function toMarkdown(doc: JSONContent, options: MarkdownOptions = {}): string {
  const blocks = (doc.content ?? [])
    .map((node) => blockToMarkdown(node))
    .filter((block) => block.length > 0)
  const body = blocks.join(BLOCK_SEPARATOR)
  const title = options.title?.trim()
  const head = title ? `# ${escapeText(title)}` : ''
  const text = [head, body].filter((part) => part.length > 0).join(BLOCK_SEPARATOR)
  return text.length === 0 ? '' : `${text}\n`
}


/** 图片替代文字里需要转义方括号与反斜杠，否则会截断 Markdown 链接语法 */
function escapeAltText(text: string): string {
  return text.replace(/([\\\[\]])/g, '\\$1')
}
