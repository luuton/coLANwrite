import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Y from 'yjs'
import { strToU8, unzipSync, zipSync, type Unzipped } from 'fflate'
import {
  addSheet,
  createEmptyWorkbook,
  setCell,
} from '@colanwrite/shared/sheet'
import { buildStoredZip } from '@colanwrite/shared/xlsx'
import {
  MAX_XLSX_IMPORT_BYTES,
  buildWorkbookXlsx,
  normalizeImportedRows,
  preflightXlsxZip,
  sheetExportRows,
} from '../src/ui/Sheet/xlsxIo.ts'

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

function readEntry(files: Unzipped, name: string): string {
  const entry = files[name]
  assert.ok(entry, `缺少条目 ${name}`)
  return decode(entry)
}

function findEocd(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let offset = bytes.length - 22; offset >= 0; offset--) {
    if (view.getUint32(offset, true) === 0x06054b50) return offset
  }
  throw new Error('未找到 ZIP 结束记录')
}

/** 只改中央目录里声明的解压大小，不真的构造大文件 */
function patchFirstCentralUncompressedSize(source: Uint8Array, size: number): Uint8Array {
  const copy = source.slice()
  const view = new DataView(copy.buffer, copy.byteOffset, copy.byteLength)
  const eocd = findEocd(copy)
  const centralOffset = view.getUint32(eocd + 16, true)
  assert.equal(view.getUint32(centralOffset, true), 0x02014b50)
  view.setUint32(centralOffset + 24, size, true)
  return copy
}

test('导出工作簿：多工作表、数字/布尔原生类型与文本防公式注入', () => {
  const doc = new Y.Doc()
  const first = createEmptyWorkbook(doc, '汇总')
  setCell(doc, first.id, 0, 0, '姓名')
  setCell(doc, first.id, 0, 1, 42)
  setCell(doc, first.id, 0, 2, true)
  setCell(doc, first.id, 0, 3, '=1+2')
  setCell(doc, first.id, 1, 0, 'A<B&C')

  const second = addSheet(doc, '明细')
  setCell(doc, second.id, 0, 0, 3.5)
  setCell(doc, second.id, 0, 1, false)
  setCell(doc, second.id, 0, 2, '文本')
  setCell(doc, second.id, 0, 3, '00123')

  assert.deepEqual(sheetExportRows(doc, first.id), [
    ['姓名', 42, true, '=1+2'],
    ['A<B&C', null, null, null],
  ])
  assert.deepEqual(sheetExportRows(doc, second.id), [[3.5, false, '文本', '00123']])
  assert.deepEqual(sheetExportRows(doc, 'missing'), [])

  const bytes = buildWorkbookXlsx(doc)
  assert.ok(bytes instanceof Uint8Array)
  assert.ok(bytes.byteLength > 0)

  const files = unzipSync(bytes)
  const workbookXml = readEntry(files, 'xl/workbook.xml')
  assert.equal((workbookXml.match(/<sheet /g) ?? []).length, 2)
  assert.ok(workbookXml.includes('name="汇总"'))
  assert.ok(workbookXml.includes('name="明细"'))

  const sheet1Xml = readEntry(files, 'xl/worksheets/sheet1.xml')
  assert.ok(sheet1Xml.includes('t="inlineStr"'))
  assert.ok(sheet1Xml.includes('<t xml:space="preserve">姓名</t>'))
  assert.ok(sheet1Xml.includes('<v>42</v>'))
  assert.ok(sheet1Xml.includes('t="b"'))
  assert.ok(sheet1Xml.includes('<v>1</v>'))
  assert.ok(sheet1Xml.includes('<t xml:space="preserve">=1+2</t>'))
  assert.ok(sheet1Xml.includes('A&lt;B&amp;C'))
  assert.ok(!sheet1Xml.includes('<f'))

  const sheet2Xml = readEntry(files, 'xl/worksheets/sheet2.xml')
  assert.ok(sheet2Xml.includes('<v>3.5</v>'))
  assert.ok(sheet2Xml.includes('<v>0</v>'))
  assert.ok(sheet2Xml.includes('<t xml:space="preserve">文本</t>'))
  assert.ok(sheet2Xml.includes('<t xml:space="preserve">00123</t>'))
})

test('导出空工作簿与空工作表：仍生成可打开的最小工作簿', () => {
  const emptyDoc = new Y.Doc()
  const emptyBytes = buildWorkbookXlsx(emptyDoc)
  assert.doesNotThrow(() => preflightXlsxZip(emptyBytes))
  const emptyFiles = unzipSync(emptyBytes)
  const emptyWorkbook = readEntry(emptyFiles, 'xl/workbook.xml')
  assert.ok(emptyWorkbook.includes('name="Sheet1"'))
  assert.ok(readEntry(emptyFiles, 'xl/worksheets/sheet1.xml').includes('<worksheet'))

  const doc = new Y.Doc()
  const sheet = createEmptyWorkbook(doc, '空表')
  assert.deepEqual(sheetExportRows(doc, sheet.id), [])
  const bytes = buildWorkbookXlsx(doc)
  assert.doesNotThrow(() => preflightXlsxZip(bytes))
  const files = unzipSync(bytes)
  assert.ok(readEntry(files, 'xl/workbook.xml').includes('name="空表"'))
  assert.ok(readEntry(files, 'xl/worksheets/sheet1.xml').includes('<worksheet'))
})

test('ZIP 预检：接受正常文件，拒绝非 ZIP、截断、条目过多与异常解压大小', () => {
  const valid = buildWorkbookXlsx(new Y.Doc())
  assert.doesNotThrow(() => preflightXlsxZip(valid))

  const compressed = zipSync({ 'a.txt': strToU8('hello') })
  assert.doesNotThrow(() => preflightXlsxZip(compressed))

  assert.throws(() => preflightXlsxZip(new Uint8Array([1, 2, 3, 4, 5])), /工作簿|损坏|文件/)
  assert.throws(() => preflightXlsxZip(valid.slice(0, valid.length - 25)), /工作簿|损坏|文件/)
  assert.throws(() => preflightXlsxZip(valid.slice(0, Math.floor(valid.length / 2))), /工作簿|损坏|文件/)

  const manyEntries = Array.from({ length: 501 }, (_, index) => ({
    name: `f${index}.txt`,
    data: new Uint8Array(0),
  }))
  assert.throws(() => preflightXlsxZip(buildStoredZip(manyEntries)), /条目过多|无法导入/)

  const smallZip = zipSync({ 'a.txt': strToU8('hello') })
  const bomb = patchFirstCentralUncompressedSize(smallZip, 15 * 1024 * 1024)
  assert.throws(() => preflightXlsxZip(bomb), /压缩内容异常|拒绝导入/)

  const huge = patchFirstCentralUncompressedSize(smallZip, 25 * 1024 * 1024)
  assert.throws(() => preflightXlsxZip(huge), /20 MB|解压后/)
})

test('normalizeImportedRows：空值、日期、数字、布尔、对象与超长文本', () => {
  const dateTime = new Date(Date.UTC(2024, 0, 2, 3, 4, 5))
  const dateOnly = new Date(Date.UTC(2024, 4, 6))
  const invalidDate = new Date(Number.NaN)
  const protoObj = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<string, unknown>
  let functionCalled = false
  const dangerousFunction = (): string => {
    functionCalled = true
    return '不应执行'
  }

  const rows = normalizeImportedRows([
    [null, undefined, 'text', 0, 42.5, true, false, dateTime, dateOnly, invalidDate],
    [
      { a: 1, fn: dangerousFunction },
      ['x', 2],
      dangerousFunction,
      Symbol('s'),
      Number.NaN,
      Number.POSITIVE_INFINITY,
      protoObj,
    ],
    ['a\u0001b', 'x'.repeat(33000)],
  ])

  assert.deepEqual(rows[0], [
    null,
    null,
    'text',
    0,
    42.5,
    true,
    false,
    '2024-01-02 03:04:05',
    '2024-05-06',
    null,
  ])

  const second = rows[1]!
  assert.equal(second[0], '{"a":1}')
  assert.equal(second[1], '["x",2]')
  assert.equal(second[2], null)
  assert.equal(second[3], null)
  assert.equal(second[4], null)
  assert.equal(second[5], null)
  assert.equal(second[6], '{"safe":1}')
  assert.equal(functionCalled, false)
  assert.equal(({} as { polluted?: unknown }).polluted, undefined)

  const third = rows[2]!
  assert.equal(third[0], 'ab')
  assert.equal(typeof third[1], 'string')
  assert.equal((third[1] as string).length, 32767)

  assert.deepEqual(normalizeImportedRows([[null], []]), [[null], []])
  assert.equal(MAX_XLSX_IMPORT_BYTES, 5 * 1024 * 1024)
})