import { marked } from 'marked'
import type { JSONContent } from '@tiptap/core'
import { Fragment } from '@tiptap/pm/model'
import type { Editor } from '@tiptap/react'
import { normalizeImageUrl, altFromUrl } from '../editor/image.ts'
import { normalizeEditorLink } from '../editor/link.ts'
import { CODE_LANGUAGES } from '../editor/codeLanguages.ts'
import { isEmptyDoc } from './templates.ts'

/**
 * Markdown 导入。
 *
 * 用 marked 的 lexer 拿 token 流，再映射成 ProseMirror JSON —— 不手写 Markdown 解析。
 * 映射目标与 ui/export/markdown.ts 的导出器对齐，保证「导出 → 导入 → 再导出」稳定。
 *
 * 安全口径：
 * - 图片只接受 http/https（复用 normalizeImageUrl），其余不建图片节点，保留 alt 文字并计数；
 * - 链接只接受 http/https/mailto（复用 normalizeEditorLink），非法链接保留文字、去掉链接。
 */

export const MAX_IMPORT_BYTES = 512 * 1024

const BATCH_MAX_BLOCKS = 100
const BATCH_MAX_CHARS = 32_000

export interface ImportStats {
  blocks: number
  headings: number
  paragraphs: number
  lists: number
  taskLists: number
  codeBlocks: number
  tables: number
  images: number
  links: number
  skippedImages: number
  skippedLinks: number
}

export interface ImportResult {
  nodes: JSONContent[]
  stats: ImportStats
  warnings: string[]
}

type Mark = NonNullable<JSONContent['marks']>[number]

interface TableCell {
  text?: string
  tokens?: RawToken[]
}

interface RawToken {
  type: string
  text?: string
  tokens?: RawToken[]
  depth?: number
  lang?: string
  ordered?: boolean
  start?: number | string
  task?: boolean
  checked?: boolean
  items?: RawToken[]
  href?: string
  title?: string | null
  header?: TableCell[]
  rows?: TableCell[][]
  block?: boolean
}

const LANGUAGE_ALIASES: Record<string, string> = {
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript',
  py: 'python', python3: 'python',
  sh: 'bash', zsh: 'bash', shell: 'bash',
  html: 'xml', htm: 'xml', svg: 'xml',
  'c++': 'cpp', cxx: 'cpp', cc: 'cpp',
  yml: 'yaml',
  md: 'markdown',
}

const KNOWN_LANGUAGES = new Set(CODE_LANGUAGES.map((language) => language.id))

/** 代码块语言归一：别名转标准 id，未登记语言返回 null（按纯文本显示，lowlight 不猜语言） */
export function normalizeCodeLanguage(lang: string | null | undefined): string | null {
  if (!lang) return null
  const key = lang.trim().toLowerCase()
  if (!key) return null
  const id = LANGUAGE_ALIASES[key] ?? key
  return KNOWN_LANGUAGES.has(id) ? id : null
}

function createStats(): ImportStats {
  return {
    blocks: 0, headings: 0, paragraphs: 0, lists: 0, taskLists: 0,
    codeBlocks: 0, tables: 0, images: 0, links: 0, skippedImages: 0, skippedLinks: 0,
  }
}

function sameMarks(a: Mark[] | undefined, b: Mark[] | undefined): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  return JSON.stringify(left) === JSON.stringify(right)
}

function pushText(out: JSONContent[], text: string, marks: Mark[]): void {
  if (!text) return
  const last = out[out.length - 1]
  if (last && last.type === 'text' && sameMarks(last.marks, marks)) {
    last.text = (last.text ?? '') + text
    return
  }
  out.push(marks.length > 0 ? { type: 'text', text, marks } : { type: 'text', text })
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&')
}

/** 把原始 HTML 片段降级成纯文本 / hardBreak：剥标签、<br> 转换行 */
function htmlToInline(raw: string, marks: Mark[]): JSONContent[] {
  if (!raw) return []
  // <br> 先用换行占位，其余标签一律剥掉；一行对应一个 hardBreak 分隔
  const withBreaks = raw.replace(/<br\s*\/?>/gi, '\n')
  const stripped = decodeEntities(withBreaks.replace(/<[^>]*>/g, ''))
  const lines = stripped.split('\n')
  const out: JSONContent[] = []
  lines.forEach((line, index) => {
    if (index > 0) out.push({ type: 'hardBreak' })
    const text = line.replace(/[ \t]+/g, ' ').trim()
    if (text) pushText(out, text, marks)
  })
  return out
}

interface InlineCtx {
  stats: ImportStats
}

/**
 * 行内 token → JSON 节点（text / hardBreak）。
 * images 在块级段落里被单独处理；这里遇到图片（如标题、列表项、表格单元格里的图片）
 * 降级为链接或 alt 文字。
 */
function parseInline(tokens: RawToken[], marks: Mark[], ctx: InlineCtx): JSONContent[] {
  const out: JSONContent[] = []

  for (const token of tokens) {
    switch (token.type) {
      case 'text': {
        if (token.tokens && token.tokens.length > 0) {
          out.push(...parseInline(token.tokens, marks, ctx))
        } else if (token.text) {
          pushText(out, token.text, marks)
        }
        break
      }
      case 'escape': {
        if (token.text) pushText(out, token.text, marks)
        break
      }
      case 'strong':
        out.push(...parseInline(token.tokens ?? [], [...marks, { type: 'bold' }], ctx))
        break
      case 'em':
        out.push(...parseInline(token.tokens ?? [], [...marks, { type: 'italic' }], ctx))
        break
      case 'del':
        out.push(...parseInline(token.tokens ?? [], [...marks, { type: 'strike' }], ctx))
        break
      case 'codespan':
        pushText(out, token.text ?? '', [...marks, { type: 'code' }])
        break
      case 'br':
        out.push({ type: 'hardBreak' })
        break
      case 'link': {
        const href = normalizeEditorLink(token.href ?? '')
        const inner = parseInline(token.tokens ?? [{ type: 'text', text: token.text ?? '' }], href ? [...marks, { type: 'link', attrs: { href } }] : marks, ctx)
        if (href) {
          ctx.stats.links += 1
          out.push(...inner)
        } else {
          ctx.stats.skippedLinks += 1
          // 非法链接：保留文字、去掉链接
          if (inner.length === 0) pushText(out, token.text ?? '', marks)
          out.push(...inner)
        }
        break
      }
      case 'image': {
        const alt = token.text ?? ''
        const safe = normalizeImageUrl(token.href ?? '')
        if (safe) {
          // 非段落位置（标题/列表项/单元格）的图片：降级为链接
          ctx.stats.images += 1
          const label = alt || altFromUrl(safe)
          out.push({ type: 'text', text: label, marks: [...marks, { type: 'link', attrs: { href: safe } }] })
        } else {
          ctx.stats.skippedImages += 1
          if (alt) pushText(out, alt, marks)
        }
        break
      }
      case 'html':
        out.push(...htmlToInline(token.text ?? '', marks))
        break
      case 'checkbox':
        break
      default: {
        if (token.tokens && token.tokens.length > 0) {
          out.push(...parseInline(token.tokens, marks, ctx))
        } else if (token.text) {
          pushText(out, token.text, marks)
        }
        break
      }
    }
  }
  return out
}

function paragraphFromTokens(tokens: RawToken[], ctx: InlineCtx): JSONContent {
  return { type: 'paragraph', content: parseInline(tokens, [], ctx) }
}

/// 裁剪行内节点数组首尾的空白文本（图片拆段后「前文 ｜图｜ 后文」会留下多余空格）
function trimEdges(nodes: JSONContent[]): JSONContent[] {
  const out = nodes.slice()
  while (out.length > 0) {
    const first = out[0]!
    if (first.type !== 'text') break
    const text = (first.text ?? '').replace(/^\s+/, '')
    if (text) {
      first.text = text
      break
    }
    out.shift()
  }
  while (out.length > 0) {
    const last = out[out.length - 1]!
    if (last.type !== 'text') break
    const text = (last.text ?? '').replace(/\s+$/, '')
    if (text) {
      last.text = text
      break
    }
    out.pop()
  }
  return out
}

/** 段落：普通文本进 paragraph；图片在段落层级拆成独立 image 块（与导出器对称） */
function paragraphBlocks(tokens: RawToken[], ctx: InlineCtx): JSONContent[] {
  const blocks: JSONContent[] = []
  let inline: JSONContent[] = []
  const flush = (): void => {
    const trimmed = trimEdges(inline)
    if (trimmed.length > 0) blocks.push({ type: 'paragraph', content: trimmed })
    inline = []
  }

  for (const token of tokens) {
    if (token.type === 'image') {
      flush()
      const alt = token.text ?? ''
      const safe = normalizeImageUrl(token.href ?? '')
      if (safe) {
        ctx.stats.images += 1
        blocks.push({ type: 'image', attrs: { src: safe, alt: alt || altFromUrl(safe) } })
      } else {
        ctx.stats.skippedImages += 1
        if (alt) inline.push({ type: 'text', text: alt })
      }
      continue
    }
    inline.push(...parseInline([token], [], ctx))
  }
  flush()
  return blocks
}

function convertListItemBlocks(tokens: RawToken[], ctx: InlineCtx): JSONContent[] {
  const blocks = convertBlocks(tokens.filter((token) => token.type !== 'checkbox'), ctx)
  if (blocks.length === 0 || blocks[0]?.type !== 'paragraph') {
    // listItem / taskItem 的 schema 要求首块是 paragraph
    blocks.unshift({ type: 'paragraph' })
  }
  return blocks
}

/**
 * 列表映射。
 *
 * CommonMark 里「普通列表 + 空行 + 任务列表」会被 marked 解析成同一个 list token
 * （items 里有的 task:true、有的 false），所以按连续的 task 属性拆成多段：
 * 任务段 → taskList，普通段 → bulletList / orderedList。
 */
function convertList(token: RawToken, ctx: InlineCtx): JSONContent[] {
  const items = token.items ?? []
  if (items.length === 0) return []
  const baseStart = Number(token.start)
  const orderedStart = Number.isFinite(baseStart) && baseStart > 0 ? baseStart : 1

  const out: JSONContent[] = []
  let run: RawToken[] = []
  let runTask = false
  let runOffset = 0

  const flushRun = (): void => {
    if (run.length === 0) return
    if (runTask) {
      out.push({
        type: 'taskList',
        content: run.map((item) => ({
          type: 'taskItem',
          attrs: { checked: item.checked === true },
          content: convertListItemBlocks(item.tokens ?? [], ctx),
        })),
      })
      ctx.stats.taskLists += 1
    } else {
      const content = run.map((item) => ({
        type: 'listItem',
        content: convertListItemBlocks(item.tokens ?? [], ctx),
      }))
      if (token.ordered) {
        out.push({ type: 'orderedList', attrs: { start: orderedStart + runOffset, type: null }, content })
      } else {
        out.push({ type: 'bulletList', content })
      }
      ctx.stats.lists += 1
    }
    run = []
  }

  items.forEach((item, index) => {
    const task = item.task === true
    if (run.length > 0 && task !== runTask) flushRun()
    if (run.length === 0) {
      runTask = task
      runOffset = index
    }
    run.push(item)
  })
  flushRun()
  return out
}

function convertTable(token: RawToken, ctx: InlineCtx): JSONContent | null {
  const header = token.header ?? []
  const rows = token.rows ?? []
  const makeCell = (cell: TableCell, isHeader: boolean): JSONContent => {
    const tokens = cell.tokens ?? (cell.text ? [{ type: 'text', text: cell.text }] : [])
    return {
      type: isHeader ? 'tableHeader' : 'tableCell',
      content: [{ type: 'paragraph', content: parseInline(tokens, [], ctx) }],
    }
  }

  const tableRows: JSONContent[] = []
  if (header.length > 0) {
    tableRows.push({ type: 'tableRow', content: header.map((cell) => makeCell(cell, true)) })
  }
  for (const row of rows) {
    tableRows.push({ type: 'tableRow', content: row.map((cell) => makeCell(cell, false)) })
  }
  if (tableRows.length === 0) return null
  ctx.stats.tables += 1
  return { type: 'table', content: tableRows }
}

function convertBlocks(tokens: RawToken[], ctx: InlineCtx): JSONContent[] {
  const blocks: JSONContent[] = []

  for (const token of tokens) {
    switch (token.type) {
      case 'space':
      case 'def':
        break
      case 'heading': {
        const level = Math.min(6, Math.max(1, Number(token.depth) || 1))
        ctx.stats.headings += 1
        blocks.push({
          type: 'heading',
          attrs: { level },
          content: parseInline(token.tokens ?? [], [], ctx),
        })
        break
      }
      case 'paragraph': {
        const produced = paragraphBlocks(token.tokens ?? [], ctx)
        ctx.stats.paragraphs += produced.filter((node) => node.type === 'paragraph').length
        blocks.push(...produced)
        break
      }
      case 'text': {
        // 紧凑列表项里的文本 token（marked 在 list_item 内产出）
        ctx.stats.paragraphs += 1
        blocks.push(paragraphFromTokens(token.tokens ?? [{ type: 'text', text: token.text ?? '' }], ctx))
        break
      }
      case 'code': {
        const language = normalizeCodeLanguage(token.lang)
        const text = token.text ?? ''
        ctx.stats.codeBlocks += 1
        blocks.push({
          type: 'codeBlock',
          attrs: { language },
          content: text ? [{ type: 'text', text }] : [],
        })
        break
      }
      case 'blockquote': {
        const inner = convertBlocks(token.tokens ?? [], ctx)
        blocks.push({ type: 'blockquote', content: inner.length > 0 ? inner : [{ type: 'paragraph' }] })
        break
      }
      case 'list': {
        blocks.push(...convertList(token, ctx))
        break
      }
      case 'table': {
        const table = convertTable(token, ctx)
        if (table) blocks.push(table)
        break
      }
      case 'hr': {
        blocks.push({ type: 'horizontalRule' })
        break
      }
      case 'html': {
        const inline = htmlToInline(token.text ?? '', [])
        if (inline.length > 0) {
          ctx.stats.paragraphs += 1
          blocks.push({ type: 'paragraph', content: inline })
        }
        break
      }
      default: {
        if (token.tokens && token.tokens.length > 0) {
          blocks.push(...convertBlocks(token.tokens, ctx))
        } else if (token.text) {
          ctx.stats.paragraphs += 1
          blocks.push({ type: 'paragraph', content: [{ type: 'text', text: token.text }] })
        }
        break
      }
    }
  }
  return blocks
}

/**
 * 把 Markdown 文本转成块级 JSON 节点数组（顶层块）。
 * 预处理：去 BOM、CRLF → LF；空/纯空白返回空数组。
 */
export function markdownToNodes(markdown: string): ImportResult {
  const stats = createStats()
  const warnings: string[] = []
  const cleaned = markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (cleaned.trim().length === 0) {
    return { nodes: [], stats, warnings }
  }

  const tokens = marked.lexer(cleaned, { gfm: true }) as unknown as RawToken[]
  const nodes = convertBlocks(tokens, { stats })
  stats.blocks = nodes.length

  if (stats.skippedImages > 0) {
    warnings.push(`跳过 ${stats.skippedImages} 张非外链图片（已保留替代文字）`)
  }
  if (stats.skippedLinks > 0) {
    warnings.push(`${stats.skippedLinks} 个链接地址不合法（已保留文字）`)
  }
  return { nodes, stats, warnings }
}

/** 把顶层节点按数量/体积分批：避免单条 CRDT update 过大（WebRTC 单条消息约 256KB 上限） */
export function splitBatches(nodes: JSONContent[]): JSONContent[][] {
  const batches: JSONContent[][] = []
  let current: JSONContent[] = []
  let size = 0
  for (const node of nodes) {
    const length = JSON.stringify(node).length
    if (current.length > 0 && (current.length >= BATCH_MAX_BLOCKS || size + length > BATCH_MAX_CHARS)) {
      batches.push(current)
      current = []
      size = 0
    }
    current.push(node)
    size += length
  }
  if (current.length > 0) batches.push(current)
  return batches
}

/**
 * 把导入的节点写进文档：
 * - 空文档：替换整篇（不留前导空段）；
 * - 非空文档：**插入到当前光标/选区处**（有选区则替换选区，与粘贴一致）；
 * - 分批提交，同一事件循环内完成，Yjs 撤销会把它们合并成一步。
 */
export function insertImportedNodes(editor: Editor, nodes: JSONContent[]): boolean {
  if (editor.isDestroyed || !editor.isEditable || nodes.length === 0) return false

  const batches = splitBatches(nodes)
  const buildFragment = (batch: JSONContent[]): Fragment =>
    Fragment.fromArray(batch.map((node) => editor.schema.nodeFromJSON(node)))

  const empty = isEmptyDoc(editor.getJSON())
  const selection = editor.state.selection
  const from = empty ? 0 : selection.from
  const to = empty ? editor.state.doc.content.size : selection.to
  let position = from

  batches.forEach((batch, index) => {
    const fragment = buildFragment(batch)
    const tr = editor.state.tr
    if (index === 0) tr.replaceWith(from, to, fragment)
    else tr.insert(position, fragment)
    editor.view.dispatch(tr)
    position += fragment.size
  })

  editor.commands.focus()
  return true
}
