import { test } from 'node:test'
import assert from 'node:assert/strict'
import { inflateRawSync } from 'node:zlib'
import * as docx from 'docx'
import {
  DOCX_MAX_IMPORT_BYTES,
  DOCX_MAX_ZIP_ENTRIES,
  DOCX_MAX_ZIP_UNCOMPRESSED_BYTES,
  docxHtmlToNodes,
  hasDocxExtension,
  hasLegacyDocExtension,
  hasOleSignature,
  hasZipSignature,
  isLegacyDocFile,
  normalizeDocxLink,
  precheckDocxZip,
  validateDocxFile,
} from '../src/ui/docxImport.ts'
import {
  buildDocxDocumentWithApi,
  describeImageFallback,
} from '../src/ui/export/docx.ts'

type JsonNode = Parameters<typeof buildDocxDocumentWithApi>[0]

const OLE_HEAD = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
const ZIP_HEAD = new Uint8Array([0x50, 0x4b, 0x03, 0x04])

function decode(bytes: Uint8Array | undefined): string {
  return bytes ? new TextDecoder().decode(bytes) : ''
}

/** 从 docx 的 ZIP 里按中央目录读取条目，必要时用 node:zlib 解压 raw deflate */
function readZipEntries(input: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(input.buffer, input.byteOffset, input.byteLength)
  let eocd = -1
  for (let offset = input.byteLength - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocd = offset
      break
    }
  }
  assert.notEqual(eocd, -1, '导出的 docx 应带 ZIP 结束记录')

  const totalEntries = view.getUint16(eocd + 10, true)
  const centralOffset = view.getUint32(eocd + 16, true)
  const entries = new Map<string, Uint8Array>()
  let cursor = centralOffset

  for (let index = 0; index < totalEntries; index += 1) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50, '中央目录条目头应合法')
    const method = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLength = view.getUint16(cursor + 28, true)
    const extraLength = view.getUint16(cursor + 30, true)
    const commentLength = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const name = new TextDecoder().decode(input.subarray(cursor + 46, cursor + 46 + nameLength))

    assert.equal(view.getUint32(localOffset, true), 0x04034b50, '本地文件头应合法')
    const localNameLength = view.getUint16(localOffset + 26, true)
    const localExtraLength = view.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const compressed = input.subarray(dataStart, dataStart + compressedSize)

    let data: Uint8Array
    if (method === 0) data = compressed
    else if (method === 8) data = new Uint8Array(inflateRawSync(compressed))
    else throw new Error(`不支持的 ZIP 压缩方式：${method}`)
    assert.equal(data.byteLength, uncompressedSize, '解压后长度应与目录记录一致')

    entries.set(name, data)
    cursor += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function makeCentralDirectoryZip(
  entries: Array<{
    name: string
    flags?: number
    method?: number
    compressedSize?: number
    uncompressedSize?: number
  }>,
): Uint8Array {
  const encoder = new TextEncoder()
  const parts: Uint8Array[] = []
  let centralSize = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const part = new Uint8Array(46 + nameBytes.byteLength)
    const view = new DataView(part.buffer)
    view.setUint32(0, 0x02014b50, true)
    view.setUint16(8, entry.flags ?? 0, true)
    view.setUint16(10, entry.method ?? 8, true)
    view.setUint32(20, entry.compressedSize ?? 10, true)
    view.setUint32(24, entry.uncompressedSize ?? 10, true)
    view.setUint16(28, nameBytes.byteLength, true)
    view.setUint32(42, 0, true)
    part.set(nameBytes, 46)
    parts.push(part)
    centralSize += part.byteLength
  }

  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, 0, true)

  const out = new Uint8Array(centralSize + eocd.byteLength)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  out.set(eocd, offset)
  return out
}

test('扩展名、旧版 .doc 与 OLE 魔数判定', () => {
  assert.equal(DOCX_MAX_IMPORT_BYTES, 5 * 1024 * 1024)
  assert.equal(hasDocxExtension('报告.DOCX'), true)
  assert.equal(hasDocxExtension('报告.doc'), false)
  assert.equal(hasLegacyDocExtension('报告.DOC'), true)
  assert.equal(hasLegacyDocExtension('报告.docx'), false)

  assert.equal(hasOleSignature(OLE_HEAD), true)
  assert.equal(hasOleSignature(ZIP_HEAD), false)
  assert.equal(hasOleSignature(new Uint8Array([0xd0, 0xcf])), false)
  assert.equal(hasZipSignature(ZIP_HEAD), true)
  assert.equal(hasZipSignature(OLE_HEAD), false)

  assert.equal(isLegacyDocFile({ name: '旧文件.doc' }, new Uint8Array()), true)
  assert.equal(isLegacyDocFile({ name: '伪装.docx' }, OLE_HEAD), true)
  assert.equal(isLegacyDocFile({ name: '正常.docx' }, ZIP_HEAD), false)

  const legacyMessage = '暂不支持旧版 .doc，请在 Word/WPS 中另存为 .docx 后再导入'
  assert.equal(validateDocxFile({ name: '旧文件.doc', size: 100 }, ZIP_HEAD), legacyMessage)
  assert.equal(validateDocxFile({ name: '伪装.docx', size: 100 }, OLE_HEAD), legacyMessage)
  assert.equal(validateDocxFile({ name: '纯文本.txt', size: 100 }, ZIP_HEAD), '只能导入 .docx 格式的 Word 文档')
  assert.ok(validateDocxFile({ name: '报告.docx', size: 100 }, new Uint8Array([1, 2, 3, 4])))
  assert.ok(validateDocxFile({ name: '空.docx', size: 0 }, ZIP_HEAD))
  const tooLargeMessage = validateDocxFile({ name: '过大.docx', size: DOCX_MAX_IMPORT_BYTES + 1 }, ZIP_HEAD)
  assert.ok(tooLargeMessage)
  assert.ok(tooLargeMessage?.includes('5MB'))
  assert.equal(validateDocxFile({ name: '正好.docx', size: DOCX_MAX_IMPORT_BYTES }, ZIP_HEAD), null)
})

test('ZIP 预检：结构、加密、条目数、解压总量、压缩比与 document.xml', () => {
  assert.equal(
    precheckDocxZip(makeCentralDirectoryZip([{ name: 'word/document.xml', compressedSize: 120, uncompressedSize: 2000 }])),
    null,
  )
  assert.ok(precheckDocxZip(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0])))
  assert.ok(precheckDocxZip(makeCentralDirectoryZip([{ name: 'word/styles.xml' }])))
  assert.ok(precheckDocxZip(makeCentralDirectoryZip([
    { name: 'word/document.xml', flags: 0x1 },
  ]))?.includes('加密'))
  assert.ok(precheckDocxZip(makeCentralDirectoryZip([
    { name: 'word/document.xml', compressedSize: 10, uncompressedSize: DOCX_MAX_ZIP_UNCOMPRESSED_BYTES + 1 },
  ])))
  assert.ok(precheckDocxZip(makeCentralDirectoryZip(
    Array.from({ length: DOCX_MAX_ZIP_ENTRIES + 1 }, (_, index) => ({ name: `word/part${index}.xml` })),
  )))
  assert.ok(precheckDocxZip(makeCentralDirectoryZip([
    { name: 'word/document.xml', compressedSize: 1000, uncompressedSize: 4 * 1024 * 1024 },
  ])), '极端压缩比应被拦截')
  assert.ok(precheckDocxZip(new Uint8Array()) !== null)
})

test('HTML 转节点：无 DOM 时空内容仍可安全返回', () => {
  const result = docxHtmlToNodes('')
  assert.deepEqual(result.nodes, [])
  assert.equal(result.stats.blocks, 0)
  assert.deepEqual(result.warnings, [])
})

test('链接白名单与图片降级文本', () => {
  const mailto = ['mailto:', 'reader', '@', 'example.test'].join('')
  assert.equal(normalizeDocxLink('https://example.test/doc'), 'https://example.test/doc')
  assert.equal(normalizeDocxLink('http://example.test'), 'http://example.test/')
  assert.equal(normalizeDocxLink(mailto), mailto)
  assert.equal(normalizeDocxLink('javascript:alert(1)'), null)
  assert.equal(normalizeDocxLink('data:text/html,<script>alert(1)</script>'), null)
  assert.equal(normalizeDocxLink('/relative/path'), null)
  assert.equal(normalizeDocxLink('  '), null)

  assert.equal(
    describeImageFallback({ src: 'https://example.test/x.png', alt: '示意图' }),
    '[图片：示意图（https://example.test/x.png）]',
  )
  assert.equal(describeImageFallback({ src: 'javascript:alert(1)', alt: '示意图' }), '[图片：示意图]')
  assert.equal(describeImageFallback({ src: 'data:image/png;base64,AAAA' }), '[图片]')
})

test('docx 导出：Document 经 Packer 生成 ZIP，结构、格式与降级内容正确', async () => {
  const json: JsonNode = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: '年度总结' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '普通 ' },
          { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
          { type: 'text', text: '斜体', marks: [{ type: 'italic' }] },
          { type: 'text', text: '下划', marks: [{ type: 'underline' }] },
          { type: 'text', text: '删除', marks: [{ type: 'strike' }] },
          { type: 'text', text: 'code()', marks: [{ type: 'code' }] },
          { type: 'hardBreak' },
          { type: 'text', text: '好链', marks: [{ type: 'link', attrs: { href: 'https://example.test/doc' } }] },
          { type: 'text', text: '坏链', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] },
        ],
      },
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              { type: 'paragraph', content: [{ type: 'text', text: '项一' }] },
              {
                type: 'bulletList',
                content: [{
                  type: 'listItem',
                  content: [{ type: 'paragraph', content: [{ type: 'text', text: '嵌套项' }] }],
                }],
              },
            ],
          },
          { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '项二' }] }] },
        ],
      },
      {
        type: 'orderedList',
        attrs: { start: 3 },
        content: [
          { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '第三' }] }] },
        ],
      },
      {
        type: 'taskList',
        content: [
          {
            type: 'taskItem',
            attrs: { checked: false },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '待办' }] }],
          },
          {
            type: 'taskItem',
            attrs: { checked: true },
            content: [{ type: 'paragraph', content: [{ type: 'text', text: '完成' }] }],
          },
        ],
      },
      { type: 'blockquote', content: [{ type: 'paragraph', content: [{ type: 'text', text: '引用内容' }] }] },
      { type: 'codeBlock', attrs: { language: 'javascript' }, content: [{ type: 'text', text: 'line1\nline2' }] },
      { type: 'horizontalRule' },
      {
        type: 'table',
        content: [
          {
            type: 'tableRow',
            content: [
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '表头A' }] }] },
              { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '表头B' }] }] },
            ],
          },
          {
            type: 'tableRow',
            content: [
              { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '1' }] }] },
              { type: 'tableCell', content: [] },
            ],
          },
        ],
      },
      { type: 'image', attrs: { src: 'https://example.test/x.png', alt: '示意照片' } },
    ],
  }

  const document = buildDocxDocumentWithApi(json, '年度总结', docx)
  const buffer = await docx.Packer.toBuffer(document)
  const entries = readZipEntries(buffer as unknown as Uint8Array)

  assert.ok(entries.has('word/document.xml'), 'ZIP 应包含 word/document.xml')
  assert.ok(decode(buffer as unknown as Uint8Array).includes('word/document.xml'))

  const xml = decode(entries.get('word/document.xml'))
  const rels = decode(entries.get('word/_rels/document.xml.rels'))
  const core = decode(entries.get('docProps/core.xml'))
  const numbering = decode(entries.get('word/numbering.xml'))
  const all = `${xml}\n${rels}\n${core}\n${numbering}`

  assert.ok(xml.includes('年度总结'))
  assert.ok(xml.includes('Heading1'))
  assert.ok(xml.includes('普通'))
  assert.ok(xml.includes('加粗'))
  assert.ok(/<w:b(?:\s[^>]*)?\/?>/.test(xml), '应存在粗体属性')
  assert.ok(/<w:i(?:\s[^>]*)?\/?>/.test(xml), '应存在斜体属性')
  assert.ok(/<w:u(?:\s[^>]*)?\/?>/.test(xml), '应存在下划线属性')
  assert.ok(/<w:strike(?:\s[^>]*)?\/?>/.test(xml), '应存在删除线属性')
  assert.ok(xml.includes('Consolas'), '行内代码与代码块应使用等宽字体')
  assert.ok(/<w:br(?:\s[^>]*)?\/?>/.test(xml), 'hardBreak 与代码换行应输出换行符')
  assert.ok(xml.includes('line1') && xml.includes('line2'))
  assert.ok(xml.includes('引用内容'))
  assert.ok(xml.includes('w:pBdr'), '引用与分隔线应有边框/分隔样式')
  assert.ok(xml.includes('w:tbl'), '应生成表格')
  assert.ok((xml.match(/<w:tr[ >]/g) ?? []).length >= 2, '表格应有表头与数据两行')
  assert.ok(xml.includes('E2E8F0'), '表头单元格应有底纹')
  assert.ok(xml.includes('表头A') && xml.includes('1'))
  assert.ok(xml.includes('☐') && xml.includes('☑'), '任务列表应输出未完成/完成符号')
  assert.ok(xml.includes('待办') && xml.includes('完成'))
  assert.ok(xml.includes('项一') && xml.includes('项二') && xml.includes('嵌套项'))
  assert.ok(xml.includes('第三'))
  assert.ok(xml.includes('w:numPr'), '列表应输出编号/项目符号属性')
  assert.ok(numbering.length > 0, '有序列表应生成 numbering 配置')
  assert.ok(xml.includes('好链'))
  assert.ok(xml.includes('坏链'))
  assert.ok(all.includes('https://example.test/doc'), '合法链接应写入关系文件')
  assert.ok(!all.includes('javascript:'), '非法链接地址不得出现在导出文件')

  assert.ok(rels.includes('https://example.test/doc'), '关系文件应包含合法链接地址')
  assert.ok(xml.includes('[图片：示意照片') && xml.includes('https://example.test/x.png'))
  assert.ok(!xml.includes('w:drawing'), '图片应降级为文本，不应创建内嵌图片/外链 drawing')
  assert.ok(core.includes('年度总结') || xml.includes('年度总结'))
})

test('docx 导出：空文档与空表格单元格仍可正常打包', async () => {
  const emptyDoc = buildDocxDocumentWithApi({ type: 'doc', content: [] }, '空文档', docx)
  const emptyBuffer = await docx.Packer.toBuffer(emptyDoc)
  const emptyEntries = readZipEntries(emptyBuffer as unknown as Uint8Array)
  assert.ok(emptyEntries.has('word/document.xml'))

  const tableDoc = buildDocxDocumentWithApi({
    type: 'doc',
    content: [{
      type: 'table',
      content: [{
        type: 'tableRow',
        content: [
          { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '表头' }] }] },
          { type: 'tableCell', content: [] },
        ],
      }],
    }],
  }, '表格', docx)
  const tableBuffer = await docx.Packer.toBuffer(tableDoc)
  const tableEntries = readZipEntries(tableBuffer as unknown as Uint8Array)
  const tableXml = decode(tableEntries.get('word/document.xml'))
  assert.ok(tableXml.includes('表头'))
  assert.ok(tableXml.includes('w:tc'), '空单元格仍应输出单元格与空段落')
})
