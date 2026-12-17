import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import * as Y from 'yjs'
import { strToU8, unzipSync, zipSync, type Unzipped } from 'fflate'
import {
  addSheet,
  createEmptyWorkbook,
  setCell,
} from '@colanwrite/shared/sheet'
import { buildStoredZip, crc32 } from '@colanwrite/shared/xlsx'
import { readZipEntries } from '../../server/test/xlsxZipReader.ts'
import {
  MAX_XLSX_IMPORT_BYTES,
  buildWorkbookXlsx,
  buildWorkbookXlsxAsync,
  normalizeImportedRows,
  preflightXlsxZip,
  sheetExportRows,
  type XlsxCompressionStream,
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

function createExportDoc(): Y.Doc {
  const doc = new Y.Doc()
  const first = createEmptyWorkbook(doc, '汇总')
  setCell(doc, first.id, 0, 0, '姓名')
  setCell(doc, first.id, 0, 1, '数量')
  setCell(doc, first.id, 0, 2, '已确认')
  setCell(doc, first.id, 0, 3, '备注')
  for (let row = 1; row < 60; row++) {
    setCell(doc, first.id, row, 0, `学生-${String(row).padStart(3, '0')}`)
    setCell(doc, first.id, row, 1, row * 10)
    setCell(doc, first.id, row, 2, row % 2 === 0)
    setCell(doc, first.id, row, 3, '重复的说明文字用于验证浏览器本地 DEFLATE 压缩')
  }
  const second = addSheet(doc, '明细')
  setCell(doc, second.id, 0, 0, '=1+2')
  setCell(doc, second.id, 1, 0, '文本')
  return doc
}

const zlibCompressStream: XlsxCompressionStream = (source) => {
  return (async function* (): AsyncGenerator<Uint8Array, void, void> {
    const parts: Uint8Array[] = []
    let total = 0
    for await (const chunk of source) {
      parts.push(chunk)
      total += chunk.byteLength
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const chunk of parts) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    yield deflateRawSync(merged)
  })()
}

function runtimeSupportsDeflateRaw(): boolean {
  if (typeof CompressionStream !== 'function') return false
  try {
    new CompressionStream('deflate-raw')
    return true
  } catch {
    return false
  }
}

test('异步导出：注入 DEFLATE 压缩流生成有效 method 8 .xlsx，内容与同步 STORED 一致', async () => {
  const doc = createExportDoc()
  const before = Y.encodeStateAsUpdate(doc)
  const stored = buildWorkbookXlsx(doc)
  const compressed = await buildWorkbookXlsxAsync(doc, { compressStream: zlibCompressStream })

  assert.deepEqual(Y.encodeStateAsUpdate(doc), before, '导出不得修改文档状态')
  assert.ok(compressed instanceof Uint8Array)
  assert.ok(compressed.byteLength > 0)
  assert.ok(compressed.byteLength < stored.byteLength, `压缩后应更小：${compressed.byteLength} vs ${stored.byteLength}`)
  assert.doesNotThrow(() => preflightXlsxZip(compressed))

  const storedEntries = readZipEntries(stored)
  const compressedEntries = readZipEntries(compressed)
  assert.deepEqual([...compressedEntries.keys()].sort(), [...storedEntries.keys()].sort())
  for (const [name, entry] of compressedEntries) {
    const storedEntry = storedEntries.get(name)
    assert.ok(storedEntry, `同步 STORED 版本缺少条目 ${name}`)
    assert.equal(entry.method, 8, `${name} 应为 DEFLATE method 8`)
    assert.equal(entry.flags, 0x0008, `${name} 应使用 data descriptor`)
    assert.equal(entry.versionNeeded, 20)
    assert.equal(entry.crc, crc32(storedEntry.data), `${name} CRC 应为未压缩数据的 CRC32`)
    assert.equal(entry.uncompressedSize, storedEntry.data.length)
    assert.equal(entry.data.length, entry.uncompressedSize)
    assert.deepEqual(entry.data, storedEntry.data, `${name} 解压后内容应与同步 STORED 一致`)
  }

  // fflate（浏览器导入所用的读取端）也能解压 data descriptor + method 8 条目
  const unzipped = unzipSync(compressed)
  assert.deepEqual(Object.keys(unzipped).sort(), [...storedEntries.keys()].sort())
  assert.equal(
    decode(unzipped['xl/worksheets/sheet1.xml']!),
    decode(storedEntries.get('xl/worksheets/sheet1.xml')!.data),
  )
  assert.ok(readEntry(unzipped, 'xl/workbook.xml').includes('name="汇总"'))

  const again = await buildWorkbookXlsxAsync(doc, { compressStream: zlibCompressStream })
  assert.deepEqual(again, compressed, '相同输入与压缩流应生成确定性字节')

  // 空工作簿走异步压缩路径仍输出最小 Sheet1
  const emptyCompressed = await buildWorkbookXlsxAsync(new Y.Doc(), { compressStream: zlibCompressStream })
  assert.doesNotThrow(() => preflightXlsxZip(emptyCompressed))
  const emptyEntries = readZipEntries(emptyCompressed)
  for (const entry of emptyEntries.values()) assert.equal(entry.method, 8)
  assert.ok(decode(emptyEntries.get('xl/workbook.xml')!.data).includes('name="Sheet1"'))
})

test('异步导出：默认探测 CompressionStream(deflate-raw)，不可用时自动回退 STORED', async () => {
  const doc = createExportDoc()
  const stored = buildWorkbookXlsx(doc)
  const bytes = await buildWorkbookXlsxAsync(doc)
  assert.doesNotThrow(() => preflightXlsxZip(bytes))

  const storedEntries = readZipEntries(stored)
  const entries = readZipEntries(bytes)
  assert.deepEqual([...entries.keys()].sort(), [...storedEntries.keys()].sort())
  if (runtimeSupportsDeflateRaw()) {
    for (const entry of entries.values()) assert.equal(entry.method, 8)
    assert.ok(bytes.byteLength < stored.byteLength)
  } else {
    for (const entry of entries.values()) assert.equal(entry.method, 0)
    assert.deepEqual(bytes, stored)
  }
  for (const [name, entry] of entries) {
    assert.deepEqual(entry.data, storedEntries.get(name)!.data)
  }
})

test('异步导出回退：CompressionStream 缺失/不支持或压缩失败时返回同步 STORED 文件', async () => {
  const doc = createExportDoc()
  const stored = buildWorkbookXlsx(doc)
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'CompressionStream')
  const restoreCompressionStream = (): void => {
    if (originalDescriptor) Object.defineProperty(globalThis, 'CompressionStream', originalDescriptor)
    else Reflect.deleteProperty(globalThis, 'CompressionStream')
  }

  // 1) 运行时完全没有 CompressionStream
  try {
    Object.defineProperty(globalThis, 'CompressionStream', {
      value: undefined,
      configurable: true,
      writable: true,
    })
    const missing = await buildWorkbookXlsxAsync(doc)
    assert.doesNotThrow(() => preflightXlsxZip(missing))
    assert.deepEqual(missing, stored)
    for (const entry of readZipEntries(missing).values()) assert.equal(entry.method, 0)
  } finally {
    restoreCompressionStream()
  }

  // 2) CompressionStream 存在但构造 deflate-raw 时抛错（格式不受支持）
  try {
    class UnsupportedCompressionStream {
      constructor() {
        throw new Error('unsupported compression format')
      }
    }
    Object.defineProperty(globalThis, 'CompressionStream', {
      value: UnsupportedCompressionStream,
      configurable: true,
      writable: true,
    })
    const unsupported = await buildWorkbookXlsxAsync(doc)
    assert.doesNotThrow(() => preflightXlsxZip(unsupported))
    assert.deepEqual(unsupported, stored)
    for (const entry of readZipEntries(unsupported).values()) assert.equal(entry.method, 0)
  } finally {
    restoreCompressionStream()
  }

  // 3) 注入的压缩流一开始就失败
  const failingStream: XlsxCompressionStream = async function* () {
    throw new Error('压缩初始化失败')
  }
  const failedStart = await buildWorkbookXlsxAsync(doc, { compressStream: failingStream })
  assert.doesNotThrow(() => preflightXlsxZip(failedStart))
  assert.deepEqual(failedStart, stored)

  // 4) 压缩流已产出部分字节后中途失败：丢弃半截输出并回退
  const partialFailStream: XlsxCompressionStream = async function* () {
    yield new Uint8Array([0x50, 0x4b, 0x03, 0x04])
    throw new Error('压缩中断')
  }
  const failedMid = await buildWorkbookXlsxAsync(doc, { compressStream: partialFailStream })
  assert.doesNotThrow(() => preflightXlsxZip(failedMid))
  assert.deepEqual(failedMid, stored)
  for (const entry of readZipEntries(failedMid).values()) assert.equal(entry.method, 0)

  // 5) 显式禁用压缩或传 compressStream: null 直接走 STORED
  assert.deepEqual(await buildWorkbookXlsxAsync(doc, { compressStream: null }), stored)
  assert.deepEqual(await buildWorkbookXlsxAsync(doc, { compress: false }), stored)
})