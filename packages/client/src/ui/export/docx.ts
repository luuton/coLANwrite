import type { JSONContent } from '@tiptap/core'
import type { IParagraphOptions, IRunOptions } from 'docx'
import { normalizeEditorLink } from '../../editor/link.ts'
import { normalizeImageUrl } from '../../editor/image.ts'
import { buildFileName, downloadBlob } from './download.ts'

/**
 * ProseMirror JSON → Word (.docx)。
 *
 * 映射逻辑是纯函数（通过 docx 模块参数注入），可以在 Node 下直接 Packer.toBuffer 做结构测试；
 * 浏览器入口 exportDocxDocument 才动态 import('docx')，保证 docx 不进首屏包。
 * 导出只读编辑器快照，不写文档、不产生协作更新，只读观察者也能用。
 */

export type DocxModule = typeof import('docx')
type DocxDocument = InstanceType<DocxModule['Document']>
type DocxParagraph = InstanceType<DocxModule['Paragraph']>
type DocxTable = InstanceType<DocxModule['Table']>
type DocxTextRun = InstanceType<DocxModule['TextRun']>
type DocxInline = DocxTextRun | InstanceType<DocxModule['ExternalHyperlink']>
type DocxBlock = DocxParagraph | DocxTable

// docx 的选项类型字段都是 readonly；构造前需要按条件补字段，这里只去掉顶层 readonly
type MutableParagraphOptions = { -readonly [K in keyof IParagraphOptions]: IParagraphOptions[K] }
type MutableRunOptions = { -readonly [K in keyof IRunOptions]: IRunOptions[K] }

const MONO_FONT = 'Consolas'

interface OrderedReference {
  reference: string
  level: number
  start: number
}

interface BuildState {
  docx: DocxModule
  orderedRefs: Map<string, OrderedReference>
  nextInstance: number
}

interface InlineOptions {
  forceBold?: boolean
}

interface BlockOptions extends InlineOptions {
  indentLeft?: number
  quote?: boolean
}

function orderedStartOf(node: JSONContent): number {
  const raw = node.attrs?.['start']
  const value = typeof raw === 'number' ? raw : Number(raw)
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : 1
}

function orderedReferenceFor(state: BuildState, level: number, start: number): string {
  const key = `${level}:${start}`
  const existing = state.orderedRefs.get(key)
  if (existing) return existing.reference
  const reference = `colanwrite-ol-${level}-${start}`
  state.orderedRefs.set(key, { reference, level, start })
  return reference
}

function headingLevelFor(level: number, docx: DocxModule) {
  switch (level) {
    case 2: return docx.HeadingLevel.HEADING_2
    case 3: return docx.HeadingLevel.HEADING_3
    case 4: return docx.HeadingLevel.HEADING_4
    case 5: return docx.HeadingLevel.HEADING_5
    case 6: return docx.HeadingLevel.HEADING_6
    default: return docx.HeadingLevel.HEADING_1
  }
}

/** 图片不抓取，也不发起任何请求：用清晰文本标记替代 */
export function describeImageFallback(attrs: JSONContent['attrs']): string {
  const alt = typeof attrs?.['alt'] === 'string' ? attrs['alt'].trim() : ''
  const rawSrc = typeof attrs?.['src'] === 'string' ? attrs['src'].trim() : ''
  const safeSrc = normalizeImageUrl(rawSrc)
  if (alt && safeSrc && alt !== safeSrc) return `[图片：${alt}（${safeSrc}）]`
  if (alt) return `[图片：${alt}]`
  if (safeSrc) return `[图片：${safeSrc}]`
  return '[图片]'
}

function applyExtraParagraphOptions(options: MutableParagraphOptions, opts: BlockOptions, docx: DocxModule): void {
  if (opts.quote) {
    options.indent = { left: opts.indentLeft ?? 720 }
    options.border = {
      left: { style: docx.BorderStyle.SINGLE, size: 12, color: '94A3B8', space: 8 },
    }
    options.shading = { fill: 'F8FAFC' }
    return
  }
  if (opts.indentLeft !== undefined && opts.indentLeft > 0) {
    options.indent = { left: opts.indentLeft }
  }
}

function buildTextRun(
  text: string,
  marks: JSONContent['marks'],
  state: BuildState,
  opts: InlineOptions,
): DocxTextRun {
  const { docx } = state
  const options: MutableRunOptions = { text }
  const list = marks ?? []
  if (opts.forceBold || list.some((mark) => mark.type === 'bold')) options.bold = true
  if (list.some((mark) => mark.type === 'italic')) options.italics = true
  if (list.some((mark) => mark.type === 'underline')) {
    options.underline = { type: docx.UnderlineType.SINGLE }
  }
  if (list.some((mark) => mark.type === 'strike')) options.strike = true
  if (list.some((mark) => mark.type === 'code')) options.font = MONO_FONT
  return new docx.TextRun(options)
}

function inlineNodeToChildren(node: JSONContent, state: BuildState, opts: InlineOptions): DocxInline[] {
  const { docx } = state

  if (node.type === 'text') {
    const text = node.text ?? ''
    if (text.length === 0) return []
    const marks = node.marks ?? []
    const run = buildTextRun(text, marks, state, opts)
    const linkMark = marks.find((mark) => mark.type === 'link')
    if (linkMark) {
      const rawHref = typeof linkMark.attrs?.['href'] === 'string' ? linkMark.attrs['href'] : ''
      const href = normalizeEditorLink(rawHref)
      if (href) {
        return [new docx.ExternalHyperlink({ children: [run], link: href })]
      }
    }
    return [run]
  }

  if (node.type === 'hardBreak') {
    return [new docx.TextRun({ break: 1 })]
  }

  if (node.type === 'image') {
    return [new docx.TextRun({ text: describeImageFallback(node.attrs) })]
  }

  if (node.content && node.content.length > 0) {
    return inlineChildren(node.content, state, opts)
  }
  if (typeof node.text === 'string' && node.text.length > 0) {
    return [buildTextRun(node.text, node.marks, state, opts)]
  }
  return []
}

function inlineChildren(
  nodes: JSONContent[] | undefined,
  state: BuildState,
  opts: InlineOptions = {},
): DocxInline[] {
  const out: DocxInline[] = []
  for (const node of nodes ?? []) {
    out.push(...inlineNodeToChildren(node, state, opts))
  }
  return out
}

function convertParagraph(node: JSONContent, state: BuildState, opts: BlockOptions): DocxParagraph {
  const { docx } = state
  const options: MutableParagraphOptions = {
    children: inlineChildren(node.content, state, { forceBold: opts.forceBold }),
  }
  applyExtraParagraphOptions(options, opts, docx)
  return new docx.Paragraph(options)
}

function convertHeading(node: JSONContent, state: BuildState, opts: BlockOptions): DocxParagraph {
  const { docx } = state
  const rawLevel = node.attrs?.['level']
  const level = typeof rawLevel === 'number' && Number.isFinite(rawLevel)
    ? Math.min(6, Math.max(1, Math.floor(rawLevel)))
    : 1
  const options: MutableParagraphOptions = {
    heading: headingLevelFor(level, docx),
    children: inlineChildren(node.content, state, { forceBold: opts.forceBold }),
  }
  applyExtraParagraphOptions(options, opts, docx)
  return new docx.Paragraph(options)
}

function listMarkerParagraph(
  state: BuildState,
  inline: DocxInline[],
  level: number,
  ordered: boolean,
  reference: string,
  instance: number,
): DocxParagraph {
  const { docx } = state
  const options: MutableParagraphOptions = { children: inline }
  if (ordered) {
    options.numbering = { reference, level, instance }
  } else {
    options.bullet = { level }
  }
  return new docx.Paragraph(options)
}

function convertListItem(
  item: JSONContent,
  state: BuildState,
  depth: number,
  ordered: boolean,
  reference: string,
  instance: number,
  opts: BlockOptions,
): DocxBlock[] {
  const { docx } = state
  const level = Math.min(8, Math.max(0, depth))
  const out: DocxBlock[] = []
  let marked = false

  for (const child of item.content ?? []) {
    if (child.type === 'paragraph') {
      const inline = inlineChildren(child.content, state, { forceBold: opts.forceBold })
      if (!marked) {
        out.push(listMarkerParagraph(state, inline, level, ordered, reference, instance))
        marked = true
      } else {
        const options: MutableParagraphOptions = {
          children: inline,
          indent: { left: 720 * (level + 1) },
        }
        applyExtraParagraphOptions(options, opts, docx)
        out.push(new docx.Paragraph(options))
      }
      continue
    }

    if (child.type === 'bulletList' || child.type === 'orderedList') {
      out.push(...convertList(child, state, level + 1, opts))
      continue
    }

    out.push(...convertBlock(child, state, opts))
  }

  if (!marked) {
    out.unshift(listMarkerParagraph(state, [], level, ordered, reference, instance))
  }
  return out
}

function convertList(node: JSONContent, state: BuildState, depth: number, opts: BlockOptions): DocxBlock[] {
  const ordered = node.type === 'orderedList'
  const level = Math.min(8, Math.max(0, depth))
  let reference = ''
  let instance = 0

  if (ordered) {
    reference = orderedReferenceFor(state, level, orderedStartOf(node))
    instance = state.nextInstance
    state.nextInstance += 1
  }

  const out: DocxBlock[] = []
  for (const child of node.content ?? []) {
    if (child.type !== 'listItem') continue
    out.push(...convertListItem(child, state, level, ordered, reference, instance, opts))
  }
  return out
}

function convertTaskItem(item: JSONContent, state: BuildState, depth: number, opts: BlockOptions): DocxBlock[] {
  const { docx } = state
  const level = Math.min(8, Math.max(0, depth))
  const checked = item.attrs?.['checked'] === true
  const marker = checked ? '☑ ' : '☐ '
  const out: DocxBlock[] = []
  let marked = false

  for (const child of item.content ?? []) {
    if (child.type === 'paragraph') {
      const inline = inlineChildren(child.content, state, { forceBold: opts.forceBold })
      if (!marked) {
        const options: MutableParagraphOptions = {
          children: [new docx.TextRun({ text: marker }), ...inline],
        }
        if (level > 0) options.indent = { left: 720 * level }
        out.push(new docx.Paragraph(options))
        marked = true
      } else {
        out.push(convertParagraph(child, state, { ...opts, indentLeft: 720 * level + 360 }))
      }
      continue
    }

    if (child.type === 'taskList') {
      out.push(...convertTaskList(child, state, level + 1, opts))
      continue
    }

    if (child.type === 'bulletList' || child.type === 'orderedList') {
      out.push(...convertList(child, state, level + 1, opts))
      continue
    }

    out.push(...convertBlock(child, state, opts))
  }

  if (!marked) {
    const options: MutableParagraphOptions = { children: [new docx.TextRun({ text: marker })] }
    if (level > 0) options.indent = { left: 720 * level }
    out.unshift(new docx.Paragraph(options))
  }
  return out
}

function convertTaskList(node: JSONContent, state: BuildState, depth: number, opts: BlockOptions): DocxBlock[] {
  const out: DocxBlock[] = []
  for (const child of node.content ?? []) {
    if (child.type === 'taskItem') {
      out.push(...convertTaskItem(child, state, depth, opts))
    }
  }
  return out
}

function convertCodeBlock(node: JSONContent, state: BuildState, opts: BlockOptions): DocxParagraph {
  const { docx } = state
  const code = (node.content ?? []).map((child) => {
    if (child.type === 'hardBreak') return '\n'
    return typeof child.text === 'string' ? child.text : ''
  }).join('')
  const lines = code.split('\n')
  const runs: DocxInline[] = lines.map((line, index) => new docx.TextRun({
    text: line,
    font: MONO_FONT,
    ...(index > 0 ? { break: 1 } : {}),
  }))
  const options: MutableParagraphOptions = {
    children: runs.length > 0 ? runs : [new docx.TextRun({ text: '', font: MONO_FONT })],
    shading: { fill: 'F1F5F9' },
  }
  if (opts.quote) {
    options.indent = { left: opts.indentLeft ?? 720 }
  } else if (opts.indentLeft !== undefined && opts.indentLeft > 0) {
    options.indent = { left: opts.indentLeft }
  }
  return new docx.Paragraph(options)
}

function convertTableCell(
  cellNode: JSONContent,
  state: BuildState,
  opts: BlockOptions,
): InstanceType<DocxModule['TableCell']> {
  const { docx } = state
  const isHeader = cellNode.type === 'tableHeader'
  const blocks = convertBlocks(cellNode.content, state, {
    ...opts,
    forceBold: opts.forceBold || isHeader,
  })

  if (blocks.length === 0) blocks.push(new docx.Paragraph({ children: [] }))
  if (!blocks.some((block) => block instanceof docx.Paragraph)) {
    blocks.unshift(new docx.Paragraph({ children: [] }))
  }
  const last = blocks[blocks.length - 1]
  if (!last || !(last instanceof docx.Paragraph)) {
    blocks.push(new docx.Paragraph({ children: [] }))
  }

  return new docx.TableCell({
    children: blocks,
    ...(isHeader ? { shading: { fill: 'E2E8F0' } } : {}),
  })
}

function convertTable(node: JSONContent, state: BuildState, opts: BlockOptions): DocxBlock[] {
  const { docx } = state
  const rows: Array<InstanceType<DocxModule['TableRow']>> = []

  for (const rowNode of node.content ?? []) {
    if (rowNode.type !== 'tableRow') continue
    const cellNodes = (rowNode.content ?? []).filter(
      (child) => child.type === 'tableCell' || child.type === 'tableHeader',
    )
    if (cellNodes.length === 0) continue
    const isHeaderRow = cellNodes.some((cell) => cell.type === 'tableHeader')
    const cells = cellNodes.map((cell) => convertTableCell(cell, state, opts))
    rows.push(new docx.TableRow({
      children: cells,
      ...(isHeaderRow ? { tableHeader: true } : {}),
    }))
  }

  if (rows.length === 0) return []
  return [new docx.Table({
    rows,
    width: { size: 100, type: docx.WidthType.PERCENTAGE },
  })]
}

function convertUnknownBlock(node: JSONContent, state: BuildState, opts: BlockOptions): DocxBlock[] {
  const { docx } = state
  const content = node.content ?? []

  if (content.length === 0) {
    if (typeof node.text === 'string' && node.text.length > 0) {
      return [new docx.Paragraph({ children: [new docx.TextRun({ text: node.text })] })]
    }
    return []
  }

  if (content.some((child) => child.type === 'text' || child.type === 'hardBreak' || child.type === 'image')) {
    return [new docx.Paragraph({
      children: inlineChildren(content, state, { forceBold: opts.forceBold }),
    })]
  }
  return convertBlocks(content, state, opts)
}

function convertBlock(node: JSONContent, state: BuildState, opts: BlockOptions): DocxBlock[] {
  const { docx } = state

  switch (node.type) {
    case 'paragraph':
      return [convertParagraph(node, state, opts)]

    case 'heading':
      return [convertHeading(node, state, opts)]

    case 'bulletList':
    case 'orderedList':
      return convertList(node, state, 0, opts)

    case 'listItem':
      return convertListItem(node, state, 0, false, '', 0, opts)

    case 'taskList':
      return convertTaskList(node, state, 0, opts)

    case 'taskItem':
      return convertTaskItem(node, state, 0, opts)

    case 'blockquote': {
      const indent = (opts.indentLeft ?? 0) + 720
      const inner = convertBlocks(node.content, state, { ...opts, indentLeft: indent, quote: true })
      if (inner.length > 0) return inner
      return [new docx.Paragraph({
        children: [],
        indent: { left: indent },
        border: { left: { style: docx.BorderStyle.SINGLE, size: 12, color: '94A3B8', space: 8 } },
        shading: { fill: 'F8FAFC' },
      })]
    }

    case 'codeBlock':
      return [convertCodeBlock(node, state, opts)]

    case 'horizontalRule':
      return [new docx.Paragraph({
        children: [],
        spacing: { before: 120, after: 120 },
        border: { bottom: { style: docx.BorderStyle.SINGLE, size: 6, color: 'CBD5E1', space: 1 } },
      })]

    case 'table':
      return convertTable(node, state, opts)

    case 'image':
      return [new docx.Paragraph({
        children: [new docx.TextRun({ text: describeImageFallback(node.attrs) })],
      })]

    default:
      return convertUnknownBlock(node, state, opts)
  }
}

function convertBlocks(
  nodes: JSONContent[] | undefined,
  state: BuildState,
  opts: BlockOptions,
): DocxBlock[] {
  const out: DocxBlock[] = []
  for (const node of nodes ?? []) {
    out.push(...convertBlock(node, state, opts))
  }
  return out
}

/** 纯映射：走注入的 docx 模块构造 Document，便于 Node 单测直接检查生成结果 */
export function buildDocxDocumentWithApi(
  json: JSONContent,
  title: string,
  docx: DocxModule,
): DocxDocument {
  const state: BuildState = {
    docx,
    orderedRefs: new Map(),
    nextInstance: 1,
  }

  const children = convertBlocks(json?.content, state, {})
  if (children.length === 0) children.push(new docx.Paragraph({ children: [] }))

  const numberingConfig = Array.from(state.orderedRefs.values()).map((def) => ({
    reference: def.reference,
    levels: Array.from({ length: 9 }, (_, index) => ({
      level: index,
      format: docx.LevelFormat.DECIMAL,
      text: `%${index + 1}.`,
      start: index === def.level ? def.start : 1,
      style: {
        paragraph: {
          indent: { left: 720 * (index + 1), hanging: 360 },
        },
      },
    })),
  }))

  return new docx.Document({
    creator: 'coLANwrite',
    ...(title ? { title } : {}),
    description: '由 coLANwrite 导出',
    ...(numberingConfig.length > 0 ? { numbering: { config: numberingConfig } } : {}),
    sections: [{ children }],
  })
}

/**
 * 兼容两种用法：
 * - 传入 docx 模块：同步返回 Document（纯映射，测试用）；
 * - 不传：动态 import('docx') 后返回 Promise<Document>（调用方需 await）。
 */
export function buildDocxDocument(json: JSONContent, title: string, docx: DocxModule): DocxDocument
export function buildDocxDocument(json: JSONContent, title: string): Promise<DocxDocument>
export function buildDocxDocument(
  json: JSONContent,
  title: string,
  docx?: DocxModule,
): DocxDocument | Promise<DocxDocument> {
  if (docx) return buildDocxDocumentWithApi(json, title, docx)
  return import('docx').then((module) => buildDocxDocumentWithApi(json, title, module))
}

export interface DocxExportResult {
  fileName: string
  bytes: number
}

export interface DocxExportOptions {
  title?: string
}

/**
 * 浏览器导出入口：动态加载 docx、生成 Blob 并触发下载。
 * 全程只读 JSON 快照，不触碰编辑器状态。
 */
export async function exportDocxDocument(
  json: JSONContent,
  room: string,
  options: DocxExportOptions = {},
): Promise<DocxExportResult> {
  let docx: DocxModule
  try {
    docx = await import('docx')
  } catch {
    throw new Error('Word 导出组件加载失败，请刷新页面后重试')
  }

  let blob: Blob
  try {
    const document = buildDocxDocumentWithApi(json, options.title ?? `coLANwrite ${room}`, docx)
    blob = await docx.Packer.toBlob(document)
  } catch (cause) {
    if (cause instanceof Error && /[一-鿿]/.test(cause.message)) throw cause
    throw new Error('生成 Word 文档失败，请稍后重试')
  }

  const fileName = buildFileName({ code: room, extension: 'docx' })
  downloadBlob(fileName, blob)
  return { fileName, bytes: blob.size }
}
