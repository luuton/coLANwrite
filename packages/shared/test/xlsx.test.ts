import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import {
  XLSX_ALL_STYLE_PRESENCE, XLSX_PREFLIGHT_WARN_ROWS, buildStoredZip, buildXlsx, crc32,
  createXlsxStyleTable, estimateXlsx, estimateXlsxExport, sanitizeXlsxFilename,
  streamWorksheetXml, streamXlsx, streamZip, xlsxColumnName, xlsxDateCell,
  xlsxDateSerial, xlsxNumberCell,
  type XlsxCellValue, type XlsxSheet, type XlsxStreamSheet,
} from '../src/xlsx.ts'

interface ZipEntry {
  name: string
  data: Uint8Array
  crc: number
  method: number
  flags: number
  versionNeeded: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
  dosTime: number
  dosDate: number
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let cursor = 0
  for (const chunk of chunks) { out.set(chunk, cursor); cursor += chunk.length }
  return out
}

/**
 * 测试用 ZIP 读取器：读取中央目录，支持 STORED(0) 与 DEFLATE(8)，
 * 校验本地头/中央目录字段、CRC、大小以及 data descriptor（流式条目）。
 */
function readZip(raw: Uint8Array, expectedMethod?: 0 | 8 | 'mixed'): Map<string, ZipEntry> {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  let eocd = -1
  for (let i = raw.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  assert.notEqual(eocd, -1, '缺少 ZIP EOCD')
  const count = view.getUint16(eocd + 10, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  let cursor = cdOffset
  const entries = new Map<string, ZipEntry>()
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50)
    const versionMadeBy = view.getUint16(cursor + 4, true)
    const versionNeeded = view.getUint16(cursor + 6, true)
    const flags = view.getUint16(cursor + 8, true)
    const method = view.getUint16(cursor + 10, true)
    const dosTime = view.getUint16(cursor + 12, true)
    const dosDate = view.getUint16(cursor + 14, true)
    const crc = view.getUint32(cursor + 16, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const name = decode(raw.subarray(cursor + 46, cursor + 46 + nameLen))
    const localView = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    assert.equal(localView.getUint32(localOffset, true), 0x04034b50, `本地文件头签名错误：${name}`)
    const localVersionNeeded = localView.getUint16(localOffset + 4, true)
    const localFlags = localView.getUint16(localOffset + 6, true)
    const localMethod = localView.getUint16(localOffset + 8, true)
    const localTime = localView.getUint16(localOffset + 10, true)
    const localDate = localView.getUint16(localOffset + 12, true)
    const localCrc = localView.getUint32(localOffset + 14, true)
    const localCompressed = localView.getUint32(localOffset + 18, true)
    const localUncompressed = localView.getUint32(localOffset + 22, true)
    const localNameLen = localView.getUint16(localOffset + 26, true)
    const localExtraLen = localView.getUint16(localOffset + 28, true)
    assert.equal(versionNeeded, 20)
    assert.equal(localVersionNeeded, 20)
    assert.equal(versionMadeBy, 20)
    assert.equal(localFlags, flags)
    assert.equal(localMethod, method)
    assert.equal(localTime, dosTime, '应使用固定 DOS 时间戳')
    assert.equal(localDate, dosDate, '应使用固定 DOS 时间戳')
    assert.equal(decode(raw.subarray(localOffset + 30, localOffset + 30 + localNameLen)), name)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = raw.subarray(dataStart, dataStart + compressedSize)
    const hasDescriptor = (flags & 0x0008) !== 0
    if (hasDescriptor) {
      assert.equal(localCrc, 0, 'data descriptor 条目本地头 CRC 应为 0')
      assert.equal(localCompressed, 0)
      assert.equal(localUncompressed, 0)
      const descOffset = dataStart + compressedSize
      assert.equal(localView.getUint32(descOffset, true), 0x08074b50, `缺少 data descriptor：${name}`)
      assert.equal(localView.getUint32(descOffset + 4, true), crc)
      assert.equal(localView.getUint32(descOffset + 8, true), compressedSize)
      assert.equal(localView.getUint32(descOffset + 12, true), uncompressedSize)
    } else {
      assert.equal(localCrc, crc)
      assert.equal(localCompressed, compressedSize)
      assert.equal(localUncompressed, uncompressedSize)
    }
    if (expectedMethod !== undefined && expectedMethod !== 'mixed') {
      assert.equal(method, expectedMethod, `${name} 应使用 ZIP method ${expectedMethod}`)
    }
    let data: Uint8Array
    if (method === 0) {
      assert.equal(compressedSize, uncompressedSize)
      data = compressed
    } else if (method === 8) {
      assert.notEqual(compressedSize, compressed.length + 1, 'sanity')
      const inflated = inflateRawSync(compressed)
      data = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength)
      assert.equal(data.length, uncompressedSize, `解压大小不匹配：${name}`)
    } else {
      throw new Error(`不支持的 ZIP method ${method}`)
    }
    assert.equal(crc32(data), crc, `CRC 不匹配：${name}`)
    entries.set(name, {
      name, data, crc, method, flags, versionNeeded, compressedSize, uncompressedSize,
      localOffset, dosTime, dosDate,
    })
    cursor += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/** 最小 ZIP 读取器：只支持 STORED 条目（保留旧测试入口语义） */
function readStoredZip(raw: Uint8Array): Map<string, ZipEntry> {
  return readZip(raw, 0)
}

test('xlsx：生成最小 OOXML 包，ZIP 条目与 CRC 正确，包含多工作表与冻结首行', () => {
  const bytes = buildXlsx([
    {
      name: '课程汇总',
      rows: [
        ['课程ID', '课程标题', '容量'],
        ['c1', '分布式系统 & <设计>', 30],
        ['c2', "O'Reilly \"书\"", true],
      ],
    },
    {
      name: '名单',
      rows: [['课程ID', '学生']],
    },
  ])
  assert.equal(bytes[0], 0x50)
  assert.equal(bytes[1], 0x4b)
  const entries = readStoredZip(bytes)
  const required = [
    '[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels',
    'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml',
  ]
  for (const name of required) assert.ok(entries.has(name), `缺少条目 ${name}`)
  const workbook = decode(entries.get('xl/workbook.xml')!.data)
  assert.match(workbook, /name="课程汇总"/)
  assert.match(workbook, /name="名单"/)
  const sheet1 = decode(entries.get('xl/worksheets/sheet1.xml')!.data)
  assert.match(sheet1, /<dimension ref="A1:C3"\/>/)
  assert.match(sheet1, /state="frozen"/)
  assert.match(sheet1, /分布式系统 &amp; &lt;设计&gt;/)
  assert.match(sheet1, /O&apos;Reilly &quot;书&quot;/)
  // 数字与布尔值是原生单元格，不是字符串
  assert.match(sheet1, /<c r="C2"><v>30<\/v><\/c>/)
  assert.match(sheet1, /<c r="C3" t="b"><v>1<\/v><\/c>/)
  assert.match(sheet1, /<c r="A2" t="inlineStr"><is><t xml:space="preserve">c1<\/t><\/is><\/c>/)
  // 表头加粗样式
  assert.match(sheet1, /<c r="A1" s="1" t="inlineStr">/)
  const contentTypes = decode(entries.get('[Content_Types].xml')!.data)
  assert.match(contentTypes, /sheet2\.xml/)
  const styles = decode(entries.get('xl/styles.xml')!.data)
  assert.match(styles, /<cellXfs count="2">/)
  // 默认输出确定性
  assert.deepEqual(buildXlsx([
    {
      name: '课程汇总',
      rows: [
        ['课程ID', '课程标题', '容量'],
        ['c1', '分布式系统 & <设计>', 30],
        ['c2', "O'Reilly \"书\"", true],
      ],
    },
    {
      name: '名单',
      rows: [['课程ID', '学生']],
    },
  ]), bytes)
})

test('xlsx：列名转换、非法工作表名/重复名与文件名清洗', () => {
  assert.equal(xlsxColumnName(0), 'A')
  assert.equal(xlsxColumnName(25), 'Z')
  assert.equal(xlsxColumnName(26), 'AA')
  assert.equal(xlsxColumnName(701), 'ZZ')
  assert.equal(xlsxColumnName(702), 'AAA')
  assert.throws(() => xlsxColumnName(-1))
  assert.throws(() => buildXlsx([]), /至少需要一个工作表/)
  assert.throws(() => buildXlsx([{ name: '', rows: [] }]), /缺少名称/)
  assert.throws(() => buildXlsx([{ name: 'a/b', rows: [] }]), /不允许的字符/)
  assert.throws(() => buildXlsx([{ name: '同名', rows: [] }, { name: '同名', rows: [] }]), /重复/)
  assert.throws(() => buildXlsx([{ name: 'x'.repeat(32), rows: [] }]), /不能超过 31/)
  assert.equal(sanitizeXlsxFilename('选课结果/2026:春?.xlsx'), '选课结果-2026-春-.xlsx')
  assert.equal(sanitizeXlsxFilename('***', 'fallback.xlsx'), 'fallback.xlsx')
  assert.equal(sanitizeXlsxFilename('report'), 'report.xlsx')
})

test('xlsx：空行/非法数字与超长文本不会破坏 XML', () => {
  const long = 'a'.repeat(33000)
  const surrogateLong = `${'a'.repeat(32766)}😀`
  const bytes = buildXlsx([{
    name: '边界',
    rows: [['标题'], [null, Number.NaN, Number.POSITIVE_INFINITY, long], ['x￾￿y', surrogateLong]],
  }])
  const entries = readStoredZip(bytes)
  const sheet = decode(entries.get('xl/worksheets/sheet1.xml')!.data)
  assert.match(sheet, /<dimension ref="A1:D3"\/>/)
  assert.equal(sheet.includes('a'.repeat(32768)), false)
  assert.ok(sheet.includes('a'.repeat(32767)))
  assert.equal(sheet.includes('NaN'), false)
  assert.equal(sheet.includes('Infinity'), false)
  assert.equal(sheet.includes('xy'), true, '非法 XML 字符 U+FFFE/U+FFFF 应被移除')
  assert.equal(sheet.includes('�'), false, '代理对截断不应产生替换字符')
  assert.ok(sheet.includes(`${'a'.repeat(32766)}`) && !sheet.includes(`${'a'.repeat(32766)}😀`))
})

test('ZIP：可注入 compressor 生成 DEFLATE method 8，CRC/大小/版本正确且确定性可复现', () => {
  const encoder = new TextEncoder()
  const entries = [
    { name: 'a.txt', data: encoder.encode('coLANwrite '.repeat(200)) },
    { name: 'dir/b.xml', data: encoder.encode('<root>表格内容</root>'.repeat(100)) },
  ]
  const compress = (data: Uint8Array): Uint8Array => deflateRawSync(data)
  const zip = buildStoredZip(entries, { compress })
  const zipAgain = buildStoredZip(entries, { compress })
  assert.deepEqual(zip, zipAgain, '相同输入 + 相同压缩器输出应确定性一致')

  const parsed = readZip(zip, 8)
  for (const entry of entries) {
    const got = parsed.get(entry.name)!
    assert.equal(got.flags, 0, '同步压缩条目使用本地头已知大小，不需要 data descriptor')
    assert.equal(got.versionNeeded, 20)
    assert.equal(got.dosTime, 0)
    assert.equal(got.dosDate, (1 << 5) | 1, '固定 DOS 1980-01-01')
    assert.equal(got.crc, crc32(entry.data), 'CRC 必须是未压缩数据的 CRC32')
    assert.equal(got.uncompressedSize, entry.data.length)
    assert.equal(got.compressedSize, deflateRawSync(entry.data).length)
    assert.ok(got.compressedSize < got.uncompressedSize, '可压缩条目体积应更小')
    assert.deepEqual(got.data, entry.data)
  }

  // 压缩器返回 null 时保持 STORED
  const stored = buildStoredZip(entries, { compress: () => null })
  const parsedStored = readZip(stored, 0)
  assert.equal(parsedStored.get('a.txt')!.flags, 0)
  assert.deepEqual(parsedStored.get('a.txt')!.data, entries[0]!.data)

  // 损坏压缩流（或 CRC 不匹配）必须被读取器检测
  const bad = zip.slice()
  const target = parsed.get('a.txt')!
  const localNameLen = new DataView(bad.buffer, bad.byteOffset, bad.byteLength).getUint16(target.localOffset + 26, true)
  const dataStart = target.localOffset + 30 + localNameLen
  const corruptAt = dataStart + Math.floor(target.compressedSize / 2)
  bad[corruptAt] = (bad[corruptAt] ?? 0) ^ 0xff
  assert.throws(() => readZip(bad, 8), /CRC|incorrect|invalid|unexpected|data|header/i)
})

test('ZIP：非 ASCII 文件名设置 UTF-8 标志位，ASCII 条目保持 flags=0', () => {
  const encoder = new TextEncoder()
  const ascii = { name: 'plain.txt', data: encoder.encode('ascii') }
  const unicode = { name: '选课系统-课程表-20261218.xlsx', data: encoder.encode('中文内容') }
  const zip = buildStoredZip([ascii, unicode])
  const parsed = readZip(zip, 0)
  assert.equal(parsed.get(ascii.name)!.flags, 0)
  assert.equal(parsed.get(unicode.name)!.flags, 0x0800, '含非 ASCII 字符应设置 EFS bit 11')
  assert.deepEqual(parsed.get(unicode.name)!.data, unicode.data)
  // 仅文件名非 ASCII 不应改变压缩路径与确定性
  const compressed = buildStoredZip([ascii, unicode], { compress: deflateRawSync })
  const parsedCompressed = readZip(compressed, 8)
  assert.equal(parsedCompressed.get(unicode.name)!.flags, 0x0800)
  assert.deepEqual(parsedCompressed.get(unicode.name)!.data, unicode.data)
})

test('xlsx：buildXlsx 可注入压缩器，压缩与 STORED 版本 XML 内容一致且默认仍 STORED', () => {
  const rows: XlsxCellValue[][] = [['名称', '数量', '说明']]
  for (let i = 0; i < 120; i++) rows.push([`条目-${i}`, i, '重复的说明文字用于压缩测试'.repeat(2)])
  const sheets: XlsxSheet[] = [{ name: '数据', rows, columnWidths: [14, 8, 40] }]
  const stored = buildXlsx(sheets)
  const storedAgain = buildXlsx(sheets)
  assert.deepEqual(stored, storedAgain, '默认 STORED 输出确定性')
  const storedEntries = readZip(stored, 0)

  const compress = (data: Uint8Array): Uint8Array => deflateRawSync(data)
  const compressed = buildXlsx(sheets, { compress })
  const compressedAgain = buildXlsx(sheets, { compress })
  assert.deepEqual(compressed, compressedAgain, '压缩输出确定性')
  assert.ok(compressed.length < stored.length, `压缩后应更小：${compressed.length} vs ${stored.length}`)
  const compressedEntries = readZip(compressed, 8)
  assert.deepEqual([...compressedEntries.keys()].sort(), [...storedEntries.keys()].sort())
  for (const [name, entry] of compressedEntries) {
    assert.equal(entry.method, 8)
    assert.equal(entry.versionNeeded, 20)
    assert.deepEqual(entry.data, storedEntries.get(name)!.data, `${name} 解压后内容应与 STORED 版本一致`)
  }
  assert.ok(decode(compressedEntries.get('xl/worksheets/sheet1.xml')!.data).includes('条目-119'))
})

test('xlsx：Excel 日期序列号时区无关且边界正确', () => {
  assert.equal(xlsxDateSerial(Date.UTC(2024, 0, 1)), 45292)
  assert.equal(xlsxDateSerial(Date.UTC(2024, 4, 6)), 45418)
  assert.equal(xlsxDateSerial(new Date(Date.UTC(1970, 0, 1))), 25569)
  // 1900 历史闰年 bug：1900-02-28=59，1900-03-01=61（存在虚构的 1900-02-29=60）
  assert.equal(xlsxDateSerial(Date.UTC(1900, 0, 1)), 1)
  assert.equal(xlsxDateSerial(Date.UTC(1900, 1, 28)), 59)
  assert.equal(xlsxDateSerial(Date.UTC(1900, 2, 1)), 61)
  const serial = xlsxDateSerial(Date.UTC(2024, 0, 2, 3, 4, 5))
  assert.ok(serial !== null)
  assert.equal(Math.round(serial! * 1e10) / 1e10, 45293.1278356482)
  assert.equal(xlsxDateSerial(Number.NaN), null)
  assert.equal(xlsxDateSerial(new Date(Number.NaN)), null)
  assert.equal(xlsxDateSerial(Date.UTC(1899, 11, 31)), null)
  assert.equal(xlsxDateSerial(Date.UTC(10000, 0, 1)), null)
  // 换算只依赖 UTC 分量：本地时区变化不会改变结果
  const before = xlsxDateSerial(Date.UTC(2024, 6, 15, 12, 30, 45))
  assert.equal(xlsxDateSerial(new Date(Date.UTC(2024, 6, 15, 12, 30, 45))), before)
})

test('xlsx：语义日期/数字单元格与 number format（14/22/1/2），无效日期回退文本', () => {
  const sheets: XlsxSheet[] = [{
    name: '语义',
    rows: [
      ['事件', '日期时间', '日期', '整数', '小数', '无效日期'],
      [
        '创建',
        new Date(Date.UTC(2024, 0, 2, 3, 4, 5)),
        xlsxDateCell(Date.UTC(2024, 4, 6), 'date', '2024-05-06'),
        xlsxNumberCell(42, 'integer'),
        xlsxNumberCell(3.5, 'decimal2'),
        xlsxDateCell(Number.NaN, 'datetime', '文本回退'),
      ],
      ['空日期', xlsxDateCell(null, 'datetime', ''), '=1+2'],
    ],
    columnWidths: [10, 20, 12, 8, 8, 20],
  }]
  const entries = readStoredZip(buildXlsx(sheets))
  const sheet = decode(entries.get('xl/worksheets/sheet1.xml')!.data)
  const styles = decode(entries.get('xl/styles.xml')!.data)
  // base 2 个 xf + date=2(14) + datetime=3(22) + integer=4(1) + decimal2=5(2)
  assert.match(styles, /<cellXfs count="6">/)
  assert.match(styles, /<xf numFmtId="14"/)
  assert.match(styles, /<xf numFmtId="22"/)
  assert.match(styles, /<xf numFmtId="1"/)
  assert.match(styles, /<xf numFmtId="2"/)
  assert.match(sheet, /<c r="B2" s="3"><v>45293\.1278356482<\/v><\/c>/)
  assert.match(sheet, /<c r="C2" s="2"><v>45418<\/v><\/c>/)
  assert.match(sheet, /<c r="D2" s="4"><v>42<\/v><\/c>/)
  assert.match(sheet, /<c r="E2" s="5"><v>3\.5<\/v><\/c>/)
  assert.match(sheet, /<c r="F2" t="inlineStr"><is><t xml:space="preserve">文本回退<\/t><\/is><\/c>/)
  // 空日期省略；以 = 开头的文本仍是 inlineStr，不会被当作公式
  assert.equal(sheet.includes('<c r="B3"'), false)
  assert.match(sheet, /<c r="C3" t="inlineStr"><is><t xml:space="preserve">=1\+2<\/t><\/is><\/c>/)
  assert.equal(sheet.includes('<f'), false)
  // 表头仍是加粗样式
  assert.match(sheet, /<c r="A1" s="1" t="inlineStr">/)

  // 仅日期的样式表：dateId=2，datetime 不启用
  const dateOnly = createXlsxStyleTable({ date: true })
  assert.equal(dateOnly.dateId, 2)
  assert.equal(dateOnly.dateTimeId, null)
  assert.match(dateOnly.xml, /<cellXfs count="3">/)
  const plain = createXlsxStyleTable({})
  assert.match(plain.xml, /<cellXfs count="2">/)
})

test('流式：streamWorksheetXml 分块输出与同步工作表 XML 完全一致且按需拉取', async () => {
  const styles = createXlsxStyleTable({ integer: true })
  const rows: XlsxCellValue[][] = [['名称', '数量', '偶数', '备注']]
  for (let i = 0; i < 600; i++) {
    rows.push([`行-${i}`, xlsxNumberCell(i, 'integer'), i % 2 === 0, i % 3 === 0 ? '重复内容'.repeat(4) : 'x'])
  }
  const columnWidths = [12, 10, 8, 24]
  const sync = buildXlsx([{ name: '流式', rows, columnWidths }], { styles })
  const syncXml = decode(readStoredZip(sync).get('xl/worksheets/sheet1.xml')!.data)

  const chunks: Uint8Array[] = []
  let maxChunk = 0
  for await (const chunk of streamWorksheetXml(rows, {
    rowCount: rows.length, columnCount: 4, columnWidths, styles, batchChars: 1024,
  })) {
    chunks.push(chunk)
    maxChunk = Math.max(maxChunk, chunk.length)
  }
  assert.ok(chunks.length > 10, `应分多块输出，实际 ${chunks.length}`)
  assert.ok(maxChunk < 8192, `单块应受 batchChars 约束，最大 ${maxChunk}`)
  assert.equal(decode(concatChunks(chunks)), syncXml)
})

test('流式：异步行迭代器有界拉取（提前停止不会消耗全部行）并校验声明行数/列数', async () => {
  const styles = createXlsxStyleTable({ integer: true })
  const totalRows = 4000
  let produced = 0
  async function* source(): AsyncGenerator<XlsxCellValue[], void, void> {
    produced += 1
    yield ['序号', '值', '说明']
    for (let i = 1; i < totalRows; i++) {
      produced += 1
      yield [xlsxNumberCell(i, 'integer'), i, `第 ${i} 行内容`]
    }
  }
  let chunkCount = 0
  let maxChunk = 0
  for await (const chunk of streamWorksheetXml(source(), {
    rowCount: totalRows, columnCount: 3, columnWidths: [10, 8, 20], styles, batchChars: 512,
  })) {
    chunkCount += 1
    maxChunk = Math.max(maxChunk, chunk.length)
    if (chunkCount === 3) break
  }
  assert.equal(chunkCount, 3)
  assert.ok(produced < 100, `提前停止后生产者不应拉取过多行，实际产生 ${produced} 行`)
  assert.ok(maxChunk < 4096, `块大小应有界，最大 ${maxChunk}`)

  async function* shortSource(): AsyncGenerator<XlsxCellValue[], void, void> {
    yield ['A']
    yield ['B']
  }
  await assert.rejects(async () => {
    for await (const _chunk of streamWorksheetXml(shortSource(), {
      rowCount: 3, columnCount: 1, columnWidths: [8], styles,
    })) { /* drain */ }
  }, /不一致/)
  await assert.rejects(async () => {
    for await (const _chunk of streamWorksheetXml(shortSource(), {
      rowCount: 2, columnCount: 0, columnWidths: [], styles,
    })) { /* drain */ }
  }, /超过声明的/)
})

test('流式 ZIP/XLSX：STORED 与 DEFLATE 流式条目（data descriptor）有效、确定性且分块可拼接', async () => {
  const encoder = new TextEncoder()
  // 1) 压缩流式 ZIP（data descriptor + method 8）
  async function* compressAll(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array, void, void> {
    const parts: Uint8Array[] = []
    for await (const chunk of source) parts.push(chunk)
    yield deflateRawSync(concatChunks(parts))
  }
  const entries = [
    { name: 'a.txt', chunks: ['hello ', 'coLANwrite '.repeat(200), 'end'] },
    { name: 'b.txt', chunks: [encoder.encode('plain')] },
  ]
  const chunks: Uint8Array[] = []
  for await (const chunk of streamZip(entries, { compress: true, compressStream: compressAll })) chunks.push(chunk)
  const zipped = concatChunks(chunks)
  assert.ok(chunks.length > 2)
  const parsed = readZip(zipped, 8)
  assert.equal(parsed.get('a.txt')!.flags, 0x0008)
  assert.equal(parsed.get('a.txt')!.versionNeeded, 20)
  assert.equal(parsed.get('a.txt')!.crc, crc32(encoder.encode(`hello ${'coLANwrite '.repeat(200)}end`)))
  assert.equal(decode(parsed.get('a.txt')!.data), `hello ${'coLANwrite '.repeat(200)}end`)
  assert.equal(decode(parsed.get('b.txt')!.data), 'plain')
  // 确定性
  const chunksAgain: Uint8Array[] = []
  for await (const chunk of streamZip(entries, { compress: true, compressStream: compressAll })) chunksAgain.push(chunk)
  assert.deepEqual(concatChunks(chunksAgain), zipped)
  // 损坏流式压缩条目可检测
  const bad = zipped.slice()
  const target = parsed.get('a.txt')!
  const localView = new DataView(bad.buffer, bad.byteOffset, bad.byteLength)
  const dataStart = target.localOffset + 30 + localView.getUint16(target.localOffset + 26, true)
  bad[dataStart + 1] = (bad[dataStart + 1] ?? 0) ^ 0xff
  assert.throws(() => readZip(bad, 8), /CRC|incorrect|invalid|unexpected|data|header/i)

  // 2) 流式工作簿（STORED，多工作表含空表），与同步构建 XML 一致且分块可拼接
  const styles = createXlsxStyleTable(XLSX_ALL_STYLE_PRESENCE)
  const rows: XlsxCellValue[][] = [['名称', '时间', '数量']]
  for (let i = 0; i < 300; i++) {
    rows.push([
      `记录 ${i}`,
      xlsxDateCell(Date.UTC(2024, 0, 2, 3, 4, 5) + i * 60_000, 'datetime', ''),
      xlsxNumberCell(i, 'integer'),
    ])
  }
  const columnWidths = [16, 20, 8]
  const sheets: XlsxStreamSheetForTest[] = [
    { name: '主表', rows, columnWidths },
    { name: '空表', rows: [], rowCount: 0, columnCount: 0, columnWidths: [] },
  ]
  const sync = buildXlsx(sheets.map((sheet) => ({ name: sheet.name, rows: sheet.rows as ReadonlyArray<ReadonlyArray<XlsxCellValue>>, columnWidths: sheet.columnWidths })), { styles })
  const syncEntries = readStoredZip(sync)

  const streamChunks: Uint8Array[] = []
  for await (const chunk of streamXlsx(sheets, { styles })) streamChunks.push(chunk)
  assert.ok(streamChunks.length > 10, `流式工作簿应分多块，实际 ${streamChunks.length}`)
  const streamed = concatChunks(streamChunks)
  const streamEntries = readZip(streamed, 0)
  for (const [name, entry] of streamEntries) {
    assert.equal(entry.flags, 0x0008, '流式条目应使用 data descriptor')
    assert.deepEqual(entry.data, syncEntries.get(name)!.data, `${name} 应与同步构建一致`)
  }
  // 再次流式构建确定性
  const streamChunksAgain: Uint8Array[] = []
  for await (const chunk of streamXlsx(sheets, { styles })) streamChunksAgain.push(chunk)
  assert.deepEqual(concatChunks(streamChunksAgain), streamed)
})

interface XlsxStreamSheetForTest {
  name: string
  rows: XlsxCellValue[][]
  rowCount?: number
  columnCount?: number
  columnWidths?: number[]
}

test('导出估算：行数/列数/非空单元格/大小提示与阈值警告', () => {
  const small = estimateXlsx([{
    name: '小表',
    rows: [['列1', '列2'], ['值', 42], ['', null]],
  }])
  assert.equal(small.sheetCount, 1)
  assert.equal(small.rowCount, 3)
  assert.equal(small.maxColumns, 2)
  // 空字符串仍会写出 inlineStr 单元格（与旧版兼容），因此计入非空写法单元格
  assert.equal(small.nonEmptyCellCount, 5)
  assert.ok(small.estimatedUncompressedBytes > 0)
  assert.ok(small.estimatedCompressedBytes < small.estimatedUncompressedBytes)
  assert.deepEqual(small.warnings, [])

  // 10000 行 × 10 列：同时触发行数与单元格数提示阈值
  const bigRows: XlsxCellValue[][] = Array.from(
    { length: XLSX_PREFLIGHT_WARN_ROWS },
    (_, i) => Array.from({ length: 10 }, (_, c) => (i * 10 + c) as XlsxCellValue),
  )
  const big = estimateXlsx([{ name: '大表', rows: bigRows }])
  assert.equal(big.rowCount, XLSX_PREFLIGHT_WARN_ROWS)
  assert.equal(big.nonEmptyCellCount, XLSX_PREFLIGHT_WARN_ROWS * 10)
  assert.ok(big.warnings.some((w) => w.includes('行')))
  assert.ok(big.warnings.some((w) => w.includes('单元格')))

  // 生成器式行输入不要求物化全部行数据
  let pulled = 0
  function* lazyRows(): Generator<XlsxCellValue[], void, void> {
    yield ['标题']
    for (let i = 0; i < 5; i++) { pulled += 1; yield [`值${i}`] }
  }
  const lazy = estimateXlsxExport([{ name: '懒加载', rows: lazyRows() }])
  assert.equal(lazy.rowCount, 6)
  assert.equal(pulled, 5)
})

test('xlsx：交互式表格生成 tableN.xml、内容类型、工作表关系与 tableParts 顺序正确', () => {
  const bytes = buildXlsx([
    {
      name: '课程汇总',
      rows: [
        ['课程ID', '课程标题', '容量'],
        ['c1', '课程一', 40],
        ['c2', '课程二', 30],
      ],
      table: true,
    },
    {
      name: '名单',
      rows: [
        ['学生标识', '备注 "&"<x>'],
        ['s1', '正常'],
        ['s2', '旁听'],
      ],
      table: { name: 'RosterTable' },
    },
    { name: '空表', rows: [], table: true },
    {
      name: '仅表头',
      rows: [['只有表头']],
      table: true,
    },
    {
      name: '重复表头',
      rows: [['Id', 'id'], ['1', '2']],
      table: true,
    },
    {
      name: '混合表头',
      rows: [['名称', 42], ['a', 'b']],
      table: true,
    },
    {
      name: '空表头',
      rows: [['名称', ''], ['a', 'b']],
      table: true,
    },
  ])
  const entries = readStoredZip(bytes)
  const names = [...entries.keys()].sort()
  for (const expected of [
    '[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels',
    'xl/styles.xml', 'xl/tables/table1.xml', 'xl/tables/table2.xml',
    'xl/worksheets/_rels/sheet1.xml.rels', 'xl/worksheets/_rels/sheet2.xml.rels',
  ]) {
    assert.ok(names.includes(expected), `缺少条目 ${expected}`)
  }
  assert.equal(names.includes('xl/tables/table3.xml'), false)
  assert.equal(names.includes('xl/worksheets/_rels/sheet3.xml.rels'), false)
  assert.equal(names.includes('xl/worksheets/_rels/sheet4.xml.rels'), false)
  assert.equal(names.includes('xl/worksheets/_rels/sheet5.xml.rels'), false)
  assert.equal(names.includes('xl/worksheets/_rels/sheet6.xml.rels'), false)
  assert.equal(names.includes('xl/worksheets/_rels/sheet7.xml.rels'), false)

  const contentTypes = decode(entries.get('[Content_Types].xml')!.data)
  assert.match(
    contentTypes,
    /<Override PartName="\/xl\/tables\/table1\.xml" ContentType="application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.table\+xml"\/>/,
  )
  assert.match(contentTypes, /PartName="\/xl\/tables\/table2\.xml"/)
  assert.equal(contentTypes.includes('table3.xml'), false)

  const table1 = decode(entries.get('xl/tables/table1.xml')!.data)
  assert.match(
    table1,
    /^<\?xml version="1\.0" encoding="UTF-8" standalone="yes"\?><table xmlns="http:\/\/schemas\.openxmlformats\.org\/spreadsheetml\/2006\/main" id="1" name="Table1" displayName="Table1" ref="A1:C3" headerRowCount="1" totalsRowCount="0" totalsRowShown="0">/,
  )
  assert.match(table1, /<autoFilter ref="A1:C3"\/>/)
  assert.match(
    table1,
    /<tableColumns count="3"><tableColumn id="1" name="课程ID"\/><tableColumn id="2" name="课程标题"\/><tableColumn id="3" name="容量"\/><\/tableColumns>/,
  )
  assert.match(
    table1,
    /<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"\/><\/table>$/,
  )

  const table2 = decode(entries.get('xl/tables/table2.xml')!.data)
  assert.match(table2, /id="2" name="RosterTable" displayName="RosterTable" ref="A1:B3"/)
  assert.match(table2, /<autoFilter ref="A1:B3"\/>/)
  // 列名属性正确转义
  assert.match(table2, /<tableColumns count="2"><tableColumn id="1" name="学生标识"\/><tableColumn id="2" name="备注 &quot;&amp;&quot;&lt;x&gt;"\/><\/tableColumns>/)

  const rels1 = decode(entries.get('xl/worksheets/_rels/sheet1.xml.rels')!.data)
  assert.match(
    rels1,
    /<Relationship Id="rId1" Type="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships\/table" Target="\.\.\/tables\/table1\.xml"\/>/,
  )
  const rels2 = decode(entries.get('xl/worksheets/_rels/sheet2.xml.rels')!.data)
  assert.match(
    rels2,
    /<Relationship Id="rId1" Type="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships\/table" Target="\.\.\/tables\/table2\.xml"\/>/,
  )

  const sheet1 = decode(entries.get('xl/worksheets/sheet1.xml')!.data)
  assert.match(sheet1, /<worksheet xmlns="http:\/\/schemas\.openxmlformats\.org\/spreadsheetml\/2006\/main" xmlns:r="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships">/)
  assert.ok(sheet1.includes('</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>'))
  const sheet2 = decode(entries.get('xl/worksheets/sheet2.xml')!.data)
  assert.ok(sheet2.includes('</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>'))
  // 跳过表格的工作表不出现 xmlns:r / tableParts，也不生成关系文件
  for (let i = 3; i <= 7; i++) {
    const sheet = decode(entries.get(`xl/worksheets/sheet${i}.xml`)!.data)
    assert.equal(sheet.includes('tableParts'), false, `sheet${i} 不应包含 tableParts`)
    assert.equal(sheet.includes('xmlns:r'), false, `sheet${i} 不应声明 xmlns:r`)
  }
})

test('xlsx：表格名称全局唯一、自动命名避开显式名称，非法/重复显式名称报错', () => {
  const twoDefaults = readStoredZip(buildXlsx([
    { name: '表1', rows: [['A'], ['1']], table: true },
    { name: '表2', rows: [['B'], ['2']], table: true },
  ]))
  assert.match(decode(twoDefaults.get('xl/tables/table1.xml')!.data), /id="1" name="Table1" displayName="Table1"/)
  assert.match(decode(twoDefaults.get('xl/tables/table2.xml')!.data), /id="2" name="Table2" displayName="Table2"/)

  // 显式名称先占位：自动名称避开被显式使用的 Table1
  const collision = readStoredZip(buildXlsx([
    { name: '默认', rows: [['A'], ['1']], table: true },
    { name: '显式', rows: [['B'], ['2']], table: { name: 'Table1' } },
  ]))
  assert.match(decode(collision.get('xl/tables/table1.xml')!.data), /id="1" name="Table2" displayName="Table2"/)
  assert.match(decode(collision.get('xl/tables/table2.xml')!.data), /id="2" name="Table1" displayName="Table1"/)

  // 合法字符：下划线开头、含点与数字，最多 255 字符
  const custom = readStoredZip(buildXlsx([
    { name: '自定义', rows: [['A'], ['1']], table: { name: `_T${'.1'.repeat(40)}` } },
  ]))
  assert.match(decode(custom.get('xl/tables/table1.xml')!.data), /name="_T\.1\.1\.1/)

  assert.throws(
    () => buildXlsx([{ name: '非法', rows: [['A'], ['1']], table: { name: 'Bad Name' } }]),
    /表格名称不合法/,
  )
  assert.throws(
    () => buildXlsx([{ name: '非法', rows: [['A'], ['1']], table: { name: '1Table' } }]),
    /表格名称不合法/,
  )
  assert.throws(
    () => buildXlsx([{ name: '非法', rows: [['A'], ['1']], table: { name: 'A'.repeat(256) } }]),
    /表格名称不合法/,
  )
  assert.throws(
    () => buildXlsx([
      { name: '一', rows: [['A'], ['1']], table: { name: 'DupName' } },
      { name: '二', rows: [['B'], ['2']], table: { name: 'dupname' } },
    ]),
    /表格名称重复/,
  )
})

test('xlsx：列表数据验证的 XML 转义/公式引用/内联引用与非法条目确定性跳过', () => {
  const rows: XlsxCellValue[][] = [
    ['ID', '名称', '类型', '数量'],
    ['r1', '甲', '现场', 1],
    ['r2', '乙', '线上', 2],
    ['r3', '丙', '现场', 3],
  ]
  const bytes = buildXlsx([{
    name: '验证',
    rows,
    dataValidations: [
      { sqref: 'c2:c4', options: ['现场', '线上'] },
      { sqref: 'D2:D4', formula: '=选项!$A$1:$A$5' },
      { sqref: 'B2:B4', options: ['A"B', 'C<&>'] },
      { sqref: 'A2', options: ['是', '否'], allowBlank: false },
      { sqref: 'D3', formula: 'Lists!$A$1:$A$3', allowBlank: false },
      // 以下均应被跳过
      { sqref: 'A3', options: ['甲', '乙'], formula: '选项!$A$1:$A$2' },
      { sqref: 'A4', options: [] },
      { sqref: 'B4', options: ['换行\n项', '正常'] },
      { sqref: 'C4', options: ['含,逗号', '正常'] },
      { sqref: 'D4', options: ['x'.repeat(256)] },
      { sqref: 'Sheet1!B2:B4', options: ['a'] },
      { sqref: 'B4:B2', options: ['a'] },
      { sqref: 'D2:D5', options: ['a'] },
      { sqref: 'E2:E4', options: ['a'] },
      { sqref: 'B0:B2', options: ['a'] },
      { sqref: 'B2:B3 C2:C3', options: ['a'] },
      { sqref: 'not-a-ref', options: ['a'] },
    ],
  }])
  const entries = readStoredZip(bytes)
  const sheet = decode(entries.get('xl/worksheets/sheet1.xml')!.data)
  assert.equal(sheet.includes('tableParts'), false)
  assert.equal(sheet.includes('xmlns:r'), false, '仅有数据验证时不需要表格关系命名空间')
  assert.ok(sheet.includes('</sheetData><dataValidations count="5">'))
  assert.ok(sheet.includes('</dataValidations></worksheet>'))
  assert.ok(sheet.indexOf('</sheetData>') < sheet.indexOf('<dataValidations'))
  assert.ok(sheet.indexOf('</dataValidations>') < sheet.indexOf('</worksheet>'))

  // 内联列表小写 sqref 规范化；allowBlank 默认 1
  assert.match(
    sheet,
    /<dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" errorStyle="stop" sqref="C2:C4"><formula1>&quot;现场,线上&quot;<\/formula1><\/dataValidation>/,
  )
  // 显式公式引用去掉前导 =
  assert.match(sheet, /sqref="D2:D4"><formula1>选项!\$A\$1:\$A\$5<\/formula1><\/dataValidation>/)
  // 选项内引号双写，文本与属性 XML 转义
  assert.match(
    sheet,
    /sqref="B2:B4"><formula1>&quot;A&quot;&quot;B,C&lt;&amp;&gt;&quot;<\/formula1><\/dataValidation>/,
  )
  // 单格 sqref 与 allowBlank="0"
  assert.match(sheet, /allowBlank="0" showInputMessage="1" showErrorMessage="1" errorStyle="stop" sqref="A2"><formula1>&quot;是,否&quot;<\/formula1><\/dataValidation>/)
  assert.match(sheet, /allowBlank="0" showInputMessage="1" showErrorMessage="1" errorStyle="stop" sqref="D3"><formula1>Lists!\$A\$1:\$A\$3<\/formula1><\/dataValidation>/)
  // 被跳过的条目不应留下痕迹
  for (const sqref of ['A3', 'A4', 'B4', 'C4', 'D4', 'D2:D5', 'E2:E4', 'B0:B2']) {
    assert.equal(sheet.includes(`sqref="${sqref}"`), false, `非法条目 ${sqref} 应被跳过`)
  }
  assert.equal(sheet.includes('Sheet1!'), false)
  assert.equal(sheet.includes('换行'), false)
  assert.equal(sheet.includes('含,逗号'), false)
  assert.equal(sheet.includes('x'.repeat(100)), false)
})

test('流式：表格与数据验证的同步/流式部件一致，压缩启用时仍分块输出且不预读全部行', async () => {
  const styles = createXlsxStyleTable({ integer: true })
  const syncRowsA: XlsxCellValue[][] = [['序号', '名称', '选择']]
  for (let i = 0; i < 150; i++) syncRowsA.push([xlsxNumberCell(i + 1, 'integer'), `行-${i}`, i % 2 === 0 ? '是' : '否'])
  const syncRowsB: XlsxCellValue[][] = [['编号', '分类', '备注', '选择']]
  for (let i = 0; i < 220; i++) syncRowsB.push([i + 1, `类-${i % 5}`, '重复的说明文字'.repeat(2), '甲'])
  const widthsA = [10, 16, 10]
  const widthsB = [10, 12, 32, 10]

  const sync = buildXlsx([
    {
      name: '主表',
      rows: syncRowsA,
      columnWidths: widthsA,
      table: true,
      dataValidations: [{ sqref: 'C2:C151', options: ['是', '否'] }],
    },
    {
      name: '异步表',
      rows: syncRowsB,
      columnWidths: widthsB,
      table: { name: 'AsyncTable' },
      dataValidations: [{ sqref: 'D2:D221', options: ['甲', '乙'] }],
    },
  ], { styles })
  const syncEntries = readZip(sync, 0)

  function* rowsB(): Generator<XlsxCellValue[], void, void> {
    for (const row of syncRowsB) yield row
  }
  const streamSheets: XlsxStreamSheet[] = [
    {
      name: '主表',
      rows: syncRowsA,
      rowCount: syncRowsA.length,
      columnCount: 3,
      columnWidths: widthsA,
      table: true,
      dataValidations: [{ sqref: 'C2:C151', options: ['是', '否'] }],
    },
    {
      name: '异步表',
      rows: rowsB(),
      rowCount: syncRowsB.length,
      columnCount: 4,
      columnWidths: widthsB,
      table: { name: 'AsyncTable' },
      dataValidations: [{ sqref: 'D2:D221', options: ['甲', '乙'] }],
    },
  ]
  async function* compressAll(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array, void, void> {
    const parts: Uint8Array[] = []
    for await (const chunk of source) parts.push(chunk)
    yield deflateRawSync(concatChunks(parts))
  }
  const streamChunks: Uint8Array[] = []
  for await (const chunk of streamXlsx(streamSheets, { styles, compress: true, compressStream: compressAll, batchChars: 1024 })) {
    streamChunks.push(chunk)
  }
  assert.ok(streamChunks.length > 10, `流式工作簿应分多块，实际 ${streamChunks.length}`)
  const streamBytes = concatChunks(streamChunks)
  const streamEntries = readZip(streamBytes, 8)
  assert.deepEqual([...streamEntries.keys()].sort(), [...syncEntries.keys()].sort())
  for (const [name, entry] of streamEntries) {
    assert.equal(entry.flags, 0x0008)
    assert.equal(entry.method, 8)
    assert.deepEqual(entry.data, syncEntries.get(name)!.data, `${name} 应与同步构建一致`)
  }
  // 额外静态/小部件同时存在
  assert.ok(streamEntries.has('xl/tables/table1.xml'))
  assert.ok(streamEntries.has('xl/tables/table2.xml'))
  assert.ok(streamEntries.has('xl/worksheets/_rels/sheet1.xml.rels'))
  assert.ok(streamEntries.has('xl/worksheets/_rels/sheet2.xml.rels'))
  // 工作表内顺序：dataValidations 在 tableParts 之前
  const sheet1 = decode(streamEntries.get('xl/worksheets/sheet1.xml')!.data)
  assert.ok(sheet1.indexOf('</sheetData>') < sheet1.indexOf('<dataValidations'))
  assert.ok(sheet1.indexOf('</dataValidations>') < sheet1.indexOf('<tableParts'))

  // 单独流式工作表：异步行源 + 表格，提前停止不会拉取全部行
  let produced = 0
  async function* bigSource(): AsyncGenerator<XlsxCellValue[], void, void> {
    produced += 1
    yield ['序号', '选择']
    for (let i = 1; i < 4000; i++) {
      produced += 1
      yield [i, i % 2 === 0 ? '是' : '否']
    }
  }
  let chunkCount = 0
  let firstChunkText = ''
  for await (const chunk of streamWorksheetXml(bigSource(), {
    rowCount: 4000,
    columnCount: 2,
    columnWidths: [10, 10],
    styles,
    batchChars: 512,
    table: true,
    dataValidations: [{ sqref: 'B2:B4000', options: ['是', '否'] }],
  })) {
    if (chunkCount === 0) firstChunkText = decode(chunk)
    chunkCount += 1
    if (chunkCount === 3) break
  }
  assert.equal(chunkCount, 3)
  assert.ok(produced < 100, `提前停止后不应预读全部行，实际产生 ${produced} 行`)
  assert.match(firstChunkText, /xmlns:r="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships"/)
})

test('xlsx：未启用表格/数据验证时保持旧版条目集合与工作表 XML（不新增任何部件）', () => {
  const sheets: XlsxSheet[] = [
    { name: '普通表', rows: [['名称', '数量'], ['甲', 1]] },
    { name: '空表', rows: [] },
  ]
  const bytes = buildXlsx(sheets)
  const entries = readStoredZip(bytes)
  assert.deepEqual([...entries.keys()], [
    '[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels',
    'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml',
  ])
  const contentTypes = decode(entries.get('[Content_Types].xml')!.data)
  assert.equal(contentTypes.includes('/xl/tables/'), false)
  const sheet1 = decode(entries.get('xl/worksheets/sheet1.xml')!.data)
  assert.ok(sheet1.endsWith('</sheetData></worksheet>'))
  assert.equal(sheet1.includes('xmlns:r'), false)
  assert.equal(sheet1.includes('tableParts'), false)
  assert.equal(sheet1.includes('dataValidation'), false)

  // 显式传 false / 空数组与省略字段输出逐字节一致
  const same = buildXlsx([
    { name: '普通表', rows: [['名称', '数量'], ['甲', 1]], table: false, dataValidations: [] },
    { name: '空表', rows: [], table: false },
  ])
  assert.deepEqual(same, bytes)
})

interface Zip64ParseResult {
  entries: Map<string, ZipEntry>
  eocdCount: number
  eocdCdSize: number
  eocdCdOffset: number
  zip64: boolean
  zip64Count: number
  zip64CdOffset: number
  versions: number[]
}

function readZip64(raw: Uint8Array): Zip64ParseResult {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const readU64 = (offset: number): number =>
    view.getUint32(offset, true) + view.getUint32(offset + 4, true) * 0x1_0000_0000
  let eocd = -1
  for (let i = raw.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break }
  }
  assert.notEqual(eocd, -1, '缺少 EOCD')
  const eocdCount = view.getUint16(eocd + 10, true)
  const eocdCdSize = view.getUint32(eocd + 12, true)
  const eocdCdOffset = view.getUint32(eocd + 16, true)
  let zip64 = false
  let count = eocdCount
  let cdSize = eocdCdSize
  let cdOffset = eocdCdOffset
  let zip64Count = 0
  let zip64CdOffset = 0
  if (eocdCount === 0xffff || eocdCdOffset === 0xffffffff || eocdCdSize === 0xffffffff) {
    zip64 = true
    const locator = eocd - 20
    assert.ok(locator >= 0)
    assert.equal(view.getUint32(locator, true), 0x07064b50, '缺少 ZIP64 EOCD locator')
    assert.equal(view.getUint32(locator + 4, true), 0)
    assert.equal(view.getUint32(locator + 16, true), 1)
    const zip64Offset = readU64(locator + 8)
    assert.equal(view.getUint32(zip64Offset, true), 0x06064b50, '缺少 ZIP64 EOCD')
    assert.equal(readU64(zip64Offset + 4), 44)
    assert.equal(view.getUint16(zip64Offset + 12, true), 45)
    assert.equal(view.getUint16(zip64Offset + 14, true), 45)
    const entriesOnDisk = readU64(zip64Offset + 24)
    zip64Count = readU64(zip64Offset + 32)
    assert.equal(entriesOnDisk, zip64Count)
    cdSize = readU64(zip64Offset + 40)
    cdOffset = readU64(zip64Offset + 48)
    zip64CdOffset = cdOffset
    count = zip64Count
  }
  let cursor = cdOffset
  let centralTotal = 0
  const entries = new Map<string, ZipEntry>()
  const versions: number[] = []
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(cursor, true), 0x02014b50)
    const versionMadeBy = view.getUint16(cursor + 4, true)
    const versionNeeded = view.getUint16(cursor + 6, true)
    versions.push(versionNeeded)
    const flags = view.getUint16(cursor + 8, true)
    const method = view.getUint16(cursor + 10, true)
    const dosTime = view.getUint16(cursor + 12, true)
    const dosDate = view.getUint16(cursor + 14, true)
    const crc = view.getUint32(cursor + 16, true)
    let compressedSize = view.getUint32(cursor + 20, true)
    let uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    let localOffset = view.getUint32(cursor + 42, true)
    const name = decode(raw.subarray(cursor + 46, cursor + 46 + nameLen))
    let extraCursor = cursor + 46 + nameLen
    const extraEnd = extraCursor + extraLen
    let centralZip64 = false
    while (extraCursor + 4 <= extraEnd) {
      const id = view.getUint16(extraCursor, true)
      const size = view.getUint16(extraCursor + 2, true)
      extraCursor += 4
      if (id === 0x0001) {
        centralZip64 = true
        let field = extraCursor
        if (uncompressedSize === 0xffffffff) { uncompressedSize = readU64(field); field += 8 }
        if (compressedSize === 0xffffffff) { compressedSize = readU64(field); field += 8 }
        if (localOffset === 0xffffffff) { localOffset = readU64(field); field += 8 }
      }
      extraCursor += size
    }
    assert.equal(decode(raw.subarray(localOffset + 30, localOffset + 30 + view.getUint16(localOffset + 26, true))), name)
    const localVersionNeeded = view.getUint16(localOffset + 4, true)
    const localFlags = view.getUint16(localOffset + 6, true)
    assert.equal(localFlags, flags)
    let localCompressed = view.getUint32(localOffset + 18, true)
    let localUncompressed = view.getUint32(localOffset + 22, true)
    const localNameLen = view.getUint16(localOffset + 26, true)
    const localExtraLen = view.getUint16(localOffset + 28, true)
    let localExtraCursor = localOffset + 30 + localNameLen
    const localExtraEnd = localExtraCursor + localExtraLen
    let localZip64 = false
    while (localExtraCursor + 4 <= localExtraEnd) {
      const id = view.getUint16(localExtraCursor, true)
      const size = view.getUint16(localExtraCursor + 2, true)
      localExtraCursor += 4
      if (id === 0x0001) {
        localZip64 = true
        if (localCompressed === 0xffffffff && localUncompressed === 0xffffffff) {
          localUncompressed = readU64(localExtraCursor)
          localCompressed = readU64(localExtraCursor + 8)
        }
      }
      localExtraCursor += size
    }
    const hasDescriptor = (flags & 0x0008) !== 0
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = raw.subarray(dataStart, dataStart + compressedSize)
    if (hasDescriptor) {
      assert.equal(view.getUint32(localOffset + 14, true), 0)
      if (!localZip64) {
        assert.equal(localCompressed, 0)
        assert.equal(localUncompressed, 0)
      }
      const desc = dataStart + compressedSize
      assert.equal(view.getUint32(desc, true), 0x08074b50)
      assert.equal(view.getUint32(desc + 4, true), crc)
      if (localZip64) {
        assert.equal(readU64(desc + 8), compressedSize)
        assert.equal(readU64(desc + 16), uncompressedSize)
      } else {
        assert.equal(view.getUint32(desc + 8, true), compressedSize)
        assert.equal(view.getUint32(desc + 12, true), uncompressedSize)
      }
    } else {
      assert.equal(view.getUint32(localOffset + 14, true), crc)
      if (localZip64) {
        assert.equal(localCompressed, compressedSize)
        assert.equal(localUncompressed, uncompressedSize)
      } else {
        assert.equal(localCompressed, compressedSize)
        assert.equal(localUncompressed, uncompressedSize)
      }
    }
    if (centralZip64) assert.equal(versionMadeBy, 45)
    if (centralZip64) assert.equal(versionNeeded, 45)
    if (localZip64) assert.equal(localVersionNeeded, 45)
    const data = method === 0 ? compressed : new Uint8Array(inflateRawSync(compressed))
    assert.equal(data.length, uncompressedSize)
    assert.equal(crc32(data), crc)
    entries.set(name, {
      name, data, crc, method, flags, versionNeeded, compressedSize, uncompressedSize,
      localOffset, dosTime, dosDate,
    })
    centralTotal += 46 + nameLen + extraLen + commentLen
    cursor += 46 + nameLen + extraLen + commentLen
  }
  assert.equal(centralTotal, cdSize, '中央目录大小应与记录一致')
  return {
    entries, eocdCount, eocdCdSize, eocdCdOffset, zip64,
    zip64Count, zip64CdOffset, versions,
  }
}

test('流式 ZIP：普通和 ZIP64 归档均在本地头及中央目录标记 UTF-8 文件名', async () => {
  const entries = [
    { name: 'plain.csv', chunks: ['plain'], flags: 0x0008 },
    { name: '课程名单/报名 😀.csv', chunks: ['测试'], flags: 0x0808 },
  ]
  for (const zip64 of [false, true]) {
    const chunks: Uint8Array[] = []
    for await (const chunk of streamZip(entries, { zip64 })) chunks.push(chunk)
    const archive = concatChunks(chunks)
    const parsed = zip64 ? readZip64(archive).entries : readZip(archive)
    const bytes = new DataView(archive.buffer, archive.byteOffset, archive.byteLength)
    assert.deepEqual([...parsed.keys()], entries.map(entry => entry.name))
    for (const entry of entries) {
      const actual = parsed.get(entry.name)!
      assert.equal(actual.flags, entry.flags)
      assert.equal(bytes.getUint16(actual.localOffset + 6, true), entry.flags)
      assert.equal(new TextDecoder().decode(actual.data), entry.chunks[0])
    }
  }
})

test('ZIP64：强制 zip64 写出 EOCD64/locator、扩展字段与 64 位描述符，内容可正确读取', async () => {
  const encoder = new TextEncoder()
  const entries = [
    { name: 'a.txt', data: encoder.encode('hello zip64 '.repeat(50)) },
    { name: '中文目录/表.bin', data: encoder.encode('中文内容') },
  ]
  const sync = buildStoredZip(entries, { zip64: true, compress: deflateRawSync })
  const parsedSync = readZip64(sync)
  assert.equal(parsedSync.zip64, true)
  assert.equal(parsedSync.eocdCount, 0xffff)
  assert.equal(parsedSync.eocdCdSize, 0xffffffff)
  assert.equal(parsedSync.eocdCdOffset, 0xffffffff)
  assert.equal(parsedSync.zip64Count, 2)
  assert.deepEqual(parsedSync.versions, [45, 45])
  for (const entry of entries) {
    const got = parsedSync.entries.get(entry.name)!
    assert.deepEqual(got.data, entry.data)
    assert.equal(got.method, 8)
  }

  const streamEntries = entries.map((entry) => ({ name: entry.name, chunks: [entry.data] }))
  const chunks: Uint8Array[] = []
  for await (const chunk of streamZip(streamEntries, { zip64: true })) chunks.push(chunk)
  const streamed = concatChunks(chunks)
  const parsedStream = readZip64(streamed)
  assert.equal(parsedStream.zip64, true)
  assert.equal(parsedStream.zip64Count, 2)
  assert.deepEqual(parsedStream.versions, [45, 45])
  assert.equal(parsedStream.entries.get('a.txt')!.flags, 0x0008)
  for (const entry of entries) {
    assert.deepEqual(parsedStream.entries.get(entry.name)!.data, entry.data)
  }
})

test('ZIP64：条目数 ≥65535 自动切换到 ZIP64 EOCD 且所有条目可读', () => {
  const count = 65535
  const entries = Array.from({ length: count }, (_, index) => ({
    name: `f${index}`,
    data: index === 0 || index === count - 1 ? new Uint8Array([index & 0xff]) : new Uint8Array(0),
  }))
  const zip = buildStoredZip(entries)
  const parsed = readZip64(zip)
  assert.equal(parsed.zip64, true)
  assert.equal(parsed.zip64Count, count)
  assert.equal(parsed.eocdCount, 0xffff)
  assert.equal(parsed.entries.size, count)
  // 单个小条目自身不需要 ZIP64 扩展字段，只有 EOCD 因条目数达到 65535 切换为 ZIP64
  assert.equal(parsed.versions[0], 20)
  assert.equal(parsed.versions[count - 1], 20)
  assert.deepEqual(parsed.entries.get('f0')!.data, new Uint8Array([0]))
  assert.equal(parsed.entries.get('f32768')!.data.length, 0)
})
