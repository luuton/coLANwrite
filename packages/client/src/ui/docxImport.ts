import type { JSONContent } from '@tiptap/core'
import type { Editor } from '@tiptap/react'
import { normalizeEditorLink } from '../editor/link.ts'
import {
  insertImportedNodes,
  normalizeCodeLanguage,
  type ImportResult,
  type ImportStats,
} from './markdownImport.ts'

/**
 * Word (.docx) 导入。
 *
 * 分三层：
 * 1. 纯函数前置校验：扩展名、旧版 .doc/OLE 魔数、5MB 上限、ZIP 预检（防加密包与 zip bomb）。
 * 2. 动态加载 mammoth 的浏览器独立包，把 docx 转成 HTML（不进入首屏包）。
 * 3. 用 DOMParser 惰性解析 HTML，再按白名单转换成 TipTap JSON；不执行脚本、不加载远程资源。
 */

export const DOCX_MAX_IMPORT_BYTES = 5 * 1024 * 1024
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
export const DOCX_MAX_ZIP_ENTRIES = 2048
export const DOCX_MAX_ZIP_UNCOMPRESSED_BYTES = 64 * 1024 * 1024

const DOCX_MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024
const DOCX_MAX_ZIP_COMPRESSION_RATIO = 200

const LEGACY_DOC_MESSAGE = '暂不支持旧版 .doc，请在 Word/WPS 中另存为 .docx 后再导入'
const UNSUPPORTED_EXT_MESSAGE = '只能导入 .docx 格式的 Word 文档'
const INVALID_DOCX_MESSAGE = '文件已损坏或不是有效的 .docx 文档'
const ENCRYPTED_DOCX_MESSAGE = '该 Word 文档已加密，无法导入'
const ZIP_TOO_LARGE_MESSAGE = '文档内容过大或结构异常，无法导入'

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const
const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50

export const DOCX_MAX_IMPORT_BYTES_ERROR = `文件超过 5MB 上限`

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

export function hasLegacyDocExtension(name: string): boolean {
  return /\.doc$/i.test(name.trim())
}

export function hasDocxExtension(name: string): boolean {
  return /\.docx$/i.test(name.trim())
}

/** OLE 复合文档魔数：旧版 .doc（含被改名为 .docx 的伪装文件）与加密 Office 容器都会命中 */
export function hasOleSignature(head: Uint8Array): boolean {
  if (head.length < OLE_MAGIC.length) return false
  for (let index = 0; index < OLE_MAGIC.length; index += 1) {
    if (head[index] !== OLE_MAGIC[index]) return false
  }
  return true
}

export function hasZipSignature(head: Uint8Array): boolean {
  return head.length >= 4
    && head[0] === 0x50
    && head[1] === 0x4b
    && head[2] === 0x03
    && head[3] === 0x04
}

export function isLegacyDocFile(file: { name: string }, head: Uint8Array): boolean {
  return hasLegacyDocExtension(file.name) || hasOleSignature(head)
}

export interface DocxFileMeta {
  name: string
  size: number
  type?: string
}

/**
 * 文件进入解析前的纯函数校验：返回中文错误文案，或 null 表示通过。
 * 不信任浏览器给出的 MIME（可能是空或 application/octet-stream），以扩展名 + 魔数为准。
 */
export function validateDocxFile(file: DocxFileMeta, head: Uint8Array): string | null {
  if (isLegacyDocFile(file, head)) return LEGACY_DOC_MESSAGE
  if (!hasDocxExtension(file.name)) return UNSUPPORTED_EXT_MESSAGE
  if (file.size > DOCX_MAX_IMPORT_BYTES) {
    return `${DOCX_MAX_IMPORT_BYTES_ERROR}（当前 ${formatBytes(file.size)}）`
  }
  if (file.size === 0) return INVALID_DOCX_MESSAGE
  if (!hasZipSignature(head)) return INVALID_DOCX_MESSAGE
  return null
}

function decodeZipName(bytes: Uint8Array): string {
  try {
    return new TextDecoder().decode(bytes)
  } catch {
    let out = ''
    for (let index = 0; index < bytes.length; index += 1) {
      const code = bytes[index]
      if (code !== undefined) out += String.fromCharCode(code)
    }
    return out
  }
}

/**
 * 轻量 ZIP 预检（只读 EOCD 与中央目录，不真正解压）。
 *
 * 拦截：无中央目录/截断文件、加密条目（通用标志位 bit0）、条目数或解压总量超限、
 * 极端压缩比（zip bomb），以及缺少 word/document.xml 的伪装包。
 */
export function precheckDocxZip(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 22) return INVALID_DOCX_MESSAGE
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  const minEocdOffset = Math.max(0, bytes.byteLength - 22 - 0xffff)
  let eocdOffset = -1
  for (let offset = bytes.byteLength - 22; offset >= minEocdOffset; offset -= 1) {
    if (view.getUint32(offset, true) !== EOCD_SIGNATURE) continue
    const commentLength = view.getUint16(offset + 20, true)
    if (offset + 22 + commentLength <= bytes.byteLength) {
      eocdOffset = offset
      break
    }
  }
  if (eocdOffset < 0) return INVALID_DOCX_MESSAGE

  const entriesOnDisk = view.getUint16(eocdOffset + 8, true)
  const totalEntries = view.getUint16(eocdOffset + 10, true)
  const centralDirectorySize = view.getUint32(eocdOffset + 12, true)
  const centralDirectoryOffset = view.getUint32(eocdOffset + 16, true)

  if (entriesOnDisk !== totalEntries) return INVALID_DOCX_MESSAGE
  if (totalEntries === 0) return INVALID_DOCX_MESSAGE
  if (totalEntries > DOCX_MAX_ZIP_ENTRIES) return ZIP_TOO_LARGE_MESSAGE
  if (centralDirectoryOffset + centralDirectorySize > bytes.byteLength) return INVALID_DOCX_MESSAGE

  let cursor = centralDirectoryOffset
  let totalUncompressed = 0
  let hasDocumentXml = false

  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > bytes.byteLength) return INVALID_DOCX_MESSAGE
    if (view.getUint32(cursor, true) !== CENTRAL_DIRECTORY_SIGNATURE) return INVALID_DOCX_MESSAGE

    const flags = view.getUint16(cursor + 8, true)
    const method = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLength = view.getUint16(cursor + 28, true)
    const extraLength = view.getUint16(cursor + 30, true)
    const commentLength = view.getUint16(cursor + 32, true)
    const localHeaderOffset = view.getUint32(cursor + 42, true)

    const nameStart = cursor + 46
    const nextCursor = nameStart + nameLength + extraLength + commentLength
    if (nextCursor > bytes.byteLength) return INVALID_DOCX_MESSAGE

    if ((flags & 0x1) !== 0) return ENCRYPTED_DOCX_MESSAGE
    if (method !== 0 && method !== 8) return ZIP_TOO_LARGE_MESSAGE
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) return ZIP_TOO_LARGE_MESSAGE
    if (localHeaderOffset >= bytes.byteLength) return INVALID_DOCX_MESSAGE
    if (uncompressedSize > DOCX_MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) return ZIP_TOO_LARGE_MESSAGE

    totalUncompressed += uncompressedSize
    if (totalUncompressed > DOCX_MAX_ZIP_UNCOMPRESSED_BYTES) return ZIP_TOO_LARGE_MESSAGE
    if (
      uncompressedSize > 1024 * 1024
      && (compressedSize === 0 || uncompressedSize / compressedSize > DOCX_MAX_ZIP_COMPRESSION_RATIO)
    ) {
      return ZIP_TOO_LARGE_MESSAGE
    }

    const entryName = decodeZipName(bytes.subarray(nameStart, nameStart + nameLength)).replace(/\\/g, '/')
    if (entryName.toLowerCase() === 'word/document.xml') hasDocumentXml = true

    cursor = nextCursor
  }

  if (!hasDocumentXml) return INVALID_DOCX_MESSAGE
  return null
}

// ---------------------------------------------------------------------------
// 动态加载 mammoth 的浏览器独立包（不进入首屏，也不依赖 Node 内建模块）
// ---------------------------------------------------------------------------

interface MammothBrowser {
  convertToHtml(
    input: { arrayBuffer: ArrayBuffer },
    options?: {
      convertImage?: unknown
      ignoreEmptyParagraphs?: boolean
    },
  ): Promise<{ value: string }>
  images: {
    imgElement(transform: (image: unknown) => Promise<{ src: string }>): unknown
  }
}

async function loadMammothBrowser(): Promise<MammothBrowser> {
  // mammoth 的浏览器独立包没有随包提供类型声明，用最小接口约束运行时形状
  // @ts-ignore 该子路径在包内确实存在，但缺少 .d.ts
  const loaded: unknown = await import('mammoth/mammoth.browser.min.js')
  const namespace = loaded as { default?: unknown; convertToHtml?: unknown; images?: unknown }
  const api = (namespace.default ?? namespace) as MammothBrowser
  if (
    typeof api.convertToHtml !== 'function'
    || !api.images
    || typeof api.images.imgElement !== 'function'
  ) {
    throw new Error('Word 解析组件不可用')
  }
  return api
}

/** HTML 链接白名单：仅 http/https/mailto，非法地址保留文字去掉链接 */
export function normalizeDocxLink(raw: string): string | null {
  return normalizeEditorLink(raw)
}

// ---------------------------------------------------------------------------
// HTML → TipTap JSON（DOMParser + 白名单递归）
// ---------------------------------------------------------------------------

type Mark = NonNullable<JSONContent['marks']>[number]

interface ConvertContext {
  stats: ImportStats
}

function createStats(): ImportStats {
  return {
    blocks: 0,
    headings: 0,
    paragraphs: 0,
    lists: 0,
    taskLists: 0,
    codeBlocks: 0,
    tables: 0,
    images: 0,
    links: 0,
    skippedImages: 0,
    skippedLinks: 0,
  }
}

function sameMarks(left: Mark[] | undefined, right: Mark[] | undefined): boolean {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? [])
}

function addMark(marks: Mark[], type: string, attrs?: Record<string, unknown>): Mark[] {
  if (marks.some((mark) => mark.type === type)) return marks
  return attrs ? [...marks, { type, attrs }] : [...marks, { type }]
}

function pushInlineText(out: JSONContent[], text: string, marks: Mark[]): void {
  if (!text) return
  const last = out[out.length - 1]
  if (last && last.type === 'text' && sameMarks(last.marks, marks)) {
    last.text = (last.text ?? '') + text
    return
  }
  out.push(marks.length > 0 ? { type: 'text', text, marks } : { type: 'text', text })
}

function normalizeInlineText(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw.replaceAll(String.fromCharCode(160), ' ').replace(/ /g, ' ').replace(/[ \t\r\n\f]+/g, ' ')
}

function trimInlineEdges(nodes: JSONContent[]): JSONContent[] {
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

function makeParagraph(content: JSONContent[] = []): JSONContent {
  return content.length > 0 ? { type: 'paragraph', content } : { type: 'paragraph', content: [] }
}

const IGNORED_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template',
  'svg', 'math', 'canvas', 'video', 'audio', 'map', 'area',
  'form', 'input', 'button', 'select', 'option', 'textarea',
  'link', 'meta', 'base', 'head', 'title',
  'frame', 'frameset', 'applet',
])

const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'big', 'br', 'cite', 'code', 'data', 'del',
  'dfn', 'em', 'font', 'i', 'img', 'ins', 'kbd', 'label', 'mark', 'q', 's',
  'samp', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u',
  'var', 'wbr',
])

const BLOCK_TAGS = new Set([
  'p', 'ul', 'ol', 'blockquote', 'pre', 'hr', 'table',
  'div', 'section', 'article', 'header', 'footer', 'main', 'aside', 'nav',
  'figure', 'figcaption', 'address', 'details', 'summary', 'dl', 'dt', 'dd',
  'center', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'li',
  'body', 'html', 'fieldset',
])

function isBlockTag(tag: string): boolean {
  return /^h[1-6]$/.test(tag) || BLOCK_TAGS.has(tag)
}

function convertInlineChildren(element: Element, marks: Mark[], ctx: ConvertContext, out: JSONContent[]): void {
  for (const child of Array.from(element.childNodes)) {
    if (child.nodeType === 3) {
      pushInlineText(out, normalizeInlineText(child.nodeValue), marks)
      continue
    }
    if (child.nodeType === 1) {
      convertInlineElement(child as Element, marks, ctx, out)
    }
  }
}

function convertInlineElement(element: Element, marks: Mark[], ctx: ConvertContext, out: JSONContent[]): void {
  const tag = element.tagName.toLowerCase()
  if (IGNORED_TAGS.has(tag)) return

  switch (tag) {
    case 'br':
      out.push({ type: 'hardBreak' })
      return
    case 'img': {
      ctx.stats.skippedImages += 1
      const alt = normalizeInlineText(element.getAttribute('alt')).trim()
      if (alt) pushInlineText(out, alt, marks)
      return
    }
    case 'strong':
    case 'b':
      convertInlineChildren(element, addMark(marks, 'bold'), ctx, out)
      return
    case 'em':
    case 'i':
      convertInlineChildren(element, addMark(marks, 'italic'), ctx, out)
      return
    case 'u':
      convertInlineChildren(element, addMark(marks, 'underline'), ctx, out)
      return
    case 's':
    case 'strike':
    case 'del':
      convertInlineChildren(element, addMark(marks, 'strike'), ctx, out)
      return
    case 'code':
      convertInlineChildren(element, addMark(marks, 'code'), ctx, out)
      return
    case 'a': {
      const rawHref = element.getAttribute('href') ?? ''
      if (!rawHref.trim()) {
        // 书签锚点等没有地址的 <a>：只保留文字，不算坏链接
        convertInlineChildren(element, marks, ctx, out)
        return
      }
      const href = normalizeDocxLink(rawHref)
      if (href) {
        ctx.stats.links += 1
        convertInlineChildren(element, addMark(marks, 'link', { href }), ctx, out)
      } else {
        ctx.stats.skippedLinks += 1
        convertInlineChildren(element, marks, ctx, out)
      }
      return
    }
    default:
      // 未知行内标签降级为透明：递归保留其文字
      convertInlineChildren(element, marks, ctx, out)
  }
}

function inlineContentOf(element: Element, ctx: ConvertContext): JSONContent[] {
  const out: JSONContent[] = []
  convertInlineChildren(element, [], ctx, out)
  return trimInlineEdges(out)
}

function rawPreText(node: Node): string {
  let out = ''
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) {
      out += child.nodeValue ?? ''
      continue
    }
    if (child.nodeType !== 1) continue
    const element = child as Element
    const tag = element.tagName.toLowerCase()
    if (tag === 'br') out += '\n'
    else if (!IGNORED_TAGS.has(tag)) out += rawPreText(element)
  }
  return out.replaceAll(String.fromCharCode(160), ' ').replace(/ /g, ' ')
}

function detectCodeLanguage(element: Element): string | null {
  const classes = [element.getAttribute('class') ?? '']
  for (const child of Array.from(element.children)) {
    const value = child.getAttribute('class')
    if (value) classes.push(value)
  }
  for (const value of classes) {
    const match = /(?:^|\s)language-([^\s]+)/i.exec(value)
    if (match?.[1]) {
      const normalized = normalizeCodeLanguage(match[1])
      if (normalized) return normalized
    }
  }
  return null
}

function convertPreformatted(element: Element, ctx: ConvertContext): JSONContent[] {
  const text = rawPreText(element).replace(/\r\n?/g, '\n')
  const language = detectCodeLanguage(element)
  ctx.stats.codeBlocks += 1
  return [{
    type: 'codeBlock',
    attrs: { language },
    content: text.length > 0 ? [{ type: 'text', text }] : [],
  }]
}

function convertListElement(element: Element, ordered: boolean, ctx: ConvertContext): JSONContent[] {
  const items: JSONContent[] = []
  for (const child of Array.from(element.children)) {
    if (child.tagName.toLowerCase() !== 'li') continue
    const blocks = convertBlockChildren(child, ctx)
    if (blocks.length === 0) {
      ctx.stats.paragraphs += 1
      blocks.push(makeParagraph())
    } else if (blocks[0]?.type !== 'paragraph') {
      ctx.stats.paragraphs += 1
      blocks.unshift(makeParagraph())
    }
    items.push({ type: 'listItem', content: blocks })
  }
  if (items.length === 0) return []

  ctx.stats.lists += 1
  if (ordered) {
    const parsedStart = Number(element.getAttribute('start'))
    const start = Number.isFinite(parsedStart) && parsedStart > 0 ? Math.floor(parsedStart) : 1
    return [{ type: 'orderedList', attrs: { start, type: null }, content: items }]
  }
  return [{ type: 'bulletList', content: items }]
}

function trimBlankEdges(nodes: JSONContent[], stats: ImportStats): JSONContent[] {
  const isBlankParagraph = (node: JSONContent | undefined): boolean => {
    if (!node || node.type !== 'paragraph') return false
    const content = node.content ?? []
    return !content.some((child) => {
      if (child.type === 'hardBreak') return false
      if (child.type === 'text') return (child.text ?? '').trim().length > 0
      return true
    })
  }

  let start = 0
  let end = nodes.length
  while (start < end && isBlankParagraph(nodes[start])) {
    stats.paragraphs = Math.max(0, stats.paragraphs - 1)
    start += 1
  }
  while (end > start && isBlankParagraph(nodes[end - 1])) {
    stats.paragraphs = Math.max(0, stats.paragraphs - 1)
    end -= 1
  }
  return end > start ? nodes.slice(start, end) : []
}

function convertTableCell(element: Element, isHeader: boolean, ctx: ConvertContext): JSONContent {
  const blocks = convertBlockChildren(element, ctx)
  if (blocks.length === 0) {
    ctx.stats.paragraphs += 1
    blocks.push(makeParagraph())
  } else if (!blocks.some((block) => block.type === 'paragraph')) {
    ctx.stats.paragraphs += 1
    blocks.unshift(makeParagraph())
  }
  return {
    type: isHeader ? 'tableHeader' : 'tableCell',
    content: blocks,
  }
}

function convertTableElement(element: Element, ctx: ConvertContext): JSONContent[] {
  const rowElements: Array<{ row: Element; inHead: boolean }> = []
  for (const child of Array.from(element.children)) {
    const tag = child.tagName.toLowerCase()
    if (tag === 'tr') {
      rowElements.push({ row: child, inHead: false })
      continue
    }
    if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
      const inHead = tag === 'thead'
      for (const grand of Array.from(child.children)) {
        if (grand.tagName.toLowerCase() === 'tr') rowElements.push({ row: grand, inHead })
      }
    }
  }

  const rows: JSONContent[] = []
  for (const { row, inHead } of rowElements) {
    const cells: JSONContent[] = []
    for (const cell of Array.from(row.children)) {
      const cellTag = cell.tagName.toLowerCase()
      if (cellTag !== 'td' && cellTag !== 'th') continue
      const isHeader = cellTag === 'th' || inHead
      cells.push(convertTableCell(cell, isHeader, ctx))
    }
    if (cells.length > 0) rows.push({ type: 'tableRow', content: cells })
  }
  if (rows.length === 0) return []

  ctx.stats.tables += 1
  return [{ type: 'table', content: rows }]
}

function convertBlockElement(element: Element, ctx: ConvertContext): JSONContent[] {
  const tag = element.tagName.toLowerCase()
  if (IGNORED_TAGS.has(tag)) return []

  const headingMatch = /^h([1-6])$/.exec(tag)
  if (headingMatch) {
    const level = Number(headingMatch[1] ?? '1')
    ctx.stats.headings += 1
    return [{
      type: 'heading',
      attrs: { level },
      content: inlineContentOf(element, ctx),
    }]
  }

  switch (tag) {
    case 'p': {
      ctx.stats.paragraphs += 1
      return [makeParagraph(inlineContentOf(element, ctx))]
    }
    case 'ul':
      return convertListElement(element, false, ctx)
    case 'ol':
      return convertListElement(element, true, ctx)
    case 'blockquote': {
      const inner = trimBlankEdges(convertBlockChildren(element, ctx), ctx.stats)
      if (inner.length === 0) return []
      return [{ type: 'blockquote', content: inner }]
    }
    case 'pre':
    case 'code':
      return convertPreformatted(element, ctx)
    case 'hr':
      return [{ type: 'horizontalRule' }]
    case 'table':
      return convertTableElement(element, ctx)
    default:
      // 容器与未知块级标签一律透明递归，保留内部块结构
      return convertBlockChildren(element, ctx)
  }
}

function convertBlockChildren(container: Node, ctx: ConvertContext): JSONContent[] {
  const blocks: JSONContent[] = []
  let inline: JSONContent[] = []

  const flushInline = (): void => {
    const trimmed = trimInlineEdges(inline)
    inline = []
    if (trimmed.length === 0) return
    ctx.stats.paragraphs += 1
    blocks.push(makeParagraph(trimmed))
  }

  for (const child of Array.from(container.childNodes)) {
    if (child.nodeType === 3) {
      const text = normalizeInlineText(child.nodeValue)
      if (!text) continue
      if (inline.length === 0 && text.trim().length === 0) continue
      pushInlineText(inline, text, [])
      continue
    }
    if (child.nodeType !== 1) continue

    const element = child as Element
    const tag = element.tagName.toLowerCase()
    if (IGNORED_TAGS.has(tag)) continue

    if (isBlockTag(tag)) {
      flushInline()
      blocks.push(...convertBlockElement(element, ctx))
      continue
    }
    if (tag === 'code') {
      // 块级位置的独立 <code>（不在 p/li 的行内上下文里）按代码块处理
      flushInline()
      blocks.push(...convertPreformatted(element, ctx))
      continue
    }
    if (INLINE_TAGS.has(tag)) {
      convertInlineElement(element, [], ctx, inline)
      continue
    }

    // 未知标签在块级位置按透明容器处理，避免把多个内部块压成一段
    flushInline()
    blocks.push(...convertBlockChildren(element, ctx))
  }

  flushInline()
  return blocks
}

export interface DocxHtmlOptions {
  warnings?: string[]
}

/**
 * mammoth 产出的 HTML → TipTap 顶层节点数组。
 * 纯 DOM 遍历：不写 innerHTML、不插入图片节点、不加载任何远程资源。
 */
export function docxHtmlToNodes(html: string, options: DocxHtmlOptions = {}): ImportResult {
  const stats = createStats()
  const warnings = options.warnings ?? []

  if (!html || html.trim().length === 0) {
    return { nodes: [], stats, warnings }
  }
  if (typeof DOMParser === 'undefined') {
    throw new Error('当前环境不支持解析 Word 内容')
  }

  const parsed = new DOMParser().parseFromString(html, 'text/html')
  const body = parsed.body
  if (!body) return { nodes: [], stats, warnings }

  const ctx: ConvertContext = { stats }
  const nodes = trimBlankEdges(convertBlockChildren(body, ctx), stats)
  stats.blocks = nodes.length

  if (stats.skippedImages > 0) {
    warnings.push(`已忽略 ${stats.skippedImages} 张内嵌图片（已保留替代文字）`)
  }
  if (stats.skippedLinks > 0) {
    warnings.push(`${stats.skippedLinks} 个链接地址不合法（已保留文字）`)
  }

  return { nodes, stats, warnings }
}

export interface ImportDocxOptions {
  warnings?: string[]
}

/**
 * 读取并解析一个用户选择的 Word 文件。
 * 错误信息已经转换成简洁中文，可直接用于界面提示。
 */
export async function importDocxFile(file: File, options: ImportDocxOptions = {}): Promise<ImportResult> {
  let head: Uint8Array
  try {
    head = new Uint8Array(await file.slice(0, 8).arrayBuffer())
  } catch {
    throw new Error('读取文件失败，请重试')
  }

  const metaError = validateDocxFile(file, head)
  if (metaError) throw new Error(metaError)

  let arrayBuffer: ArrayBuffer
  try {
    arrayBuffer = await file.arrayBuffer()
  } catch {
    throw new Error('读取文件失败，请重试')
  }

  const zipError = precheckDocxZip(new Uint8Array(arrayBuffer))
  if (zipError) throw new Error(zipError)

  let mammoth: MammothBrowser
  try {
    mammoth = await loadMammothBrowser()
  } catch {
    throw new Error('Word 导入组件加载失败，请刷新页面后重试')
  }

  let html: string
  try {
    const result = await mammoth.convertToHtml(
      { arrayBuffer },
      {
        // 不把内嵌图片转成 data URI；alt 仍会保留在 <img alt="..."> 上
        convertImage: mammoth.images.imgElement(() => Promise.resolve({ src: '' })),
        ignoreEmptyParagraphs: false,
      },
    )
    html = result.value
  } catch {
    throw new Error('无法解析该 Word 文档，可能已损坏或包含不支持的内容')
  }

  return docxHtmlToNodes(html, { warnings: options.warnings })
}

/** 复用 Markdown 导入的分批提交与整篇替换策略：一次 Ctrl+Z 撤回整次导入 */
export function insertDocxContent(editor: Editor, nodes: JSONContent[]): void {
  insertImportedNodes(editor, nodes)
}
