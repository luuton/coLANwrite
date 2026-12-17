import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildXlsx, crc32, sanitizeXlsxFilename, xlsxColumnName } from '../src/xlsx.ts'

interface ZipEntry { name: string; data: Uint8Array; crc: number }

function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

/** 最小 ZIP 读取器：只支持本项目生成器使用的 STORED 条目，并校验 CRC 与大小 */
function readStoredZip(raw: Uint8Array): Map<string, ZipEntry> {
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
    const method = view.getUint16(cursor + 10, true)
    const crc = view.getUint32(cursor + 16, true)
    const compressed = view.getUint32(cursor + 20, true)
    const uncompressed = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localOffset = view.getUint32(cursor + 42, true)
    const name = decode(raw.subarray(cursor + 46, cursor + 46 + nameLen))
    const localView = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    assert.equal(localView.getUint32(localOffset, true), 0x04034b50)
    const localNameLen = localView.getUint16(localOffset + 26, true)
    const localExtraLen = localView.getUint16(localOffset + 28, true)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const data = raw.subarray(dataStart, dataStart + compressed)
    assert.equal(method, 0, '应使用 STORED')
    assert.equal(compressed, uncompressed)
    assert.equal(crc32(data), crc, `CRC 不匹配：${name}`)
    entries.set(name, { name, data, crc })
    cursor += 46 + nameLen + extraLen + commentLen
  }
  return entries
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
    rows: [['标题'], [null, Number.NaN, Number.POSITIVE_INFINITY, long], ['x\uFFFE\uFFFFy', surrogateLong]],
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
