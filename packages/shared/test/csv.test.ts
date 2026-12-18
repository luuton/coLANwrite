import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  CSV_MIME, buildCsv, buildCsvBytes, csvChunks, escapeCsvField,
  formatCsvRow, neutralizeCsvFormula, sanitizeCsvFilename,
  type CsvRow,
} from '../src/csv.ts'

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let cursor = 0
  for (const chunk of chunks) { out.set(chunk, cursor); cursor += chunk.length }
  return out
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes)
}

test('CSV 转义：逗号、双引号、CR/LF 使用 RFC4180 引号规则与 CRLF 行尾', () => {
  assert.equal(CSV_MIME, 'text/csv; charset=utf-8')
  assert.equal(
    formatCsvRow(['plain', 'a,b', 'say "hi"', 'line1\nline2', 'cr\rhere', '', '中文,内容']),
    'plain,"a,b","say ""hi""","line1\nline2","cr\rhere",,"中文,内容"\r\n',
  )
  // 引号内保留原始换行符（CRLF/LF/CR），行尾固定 CRLF
  assert.equal(formatCsvRow(['a\r\nb', 'c\nd', 'e\rf']), '"a\r\nb","c\nd","e\rf"\r\n')
  const built = buildCsv([[1, 2], ['x']])
  assert.equal(built.charCodeAt(0), 0xFEFF)
  assert.equal(built.slice(1), '1,2\r\nx\r\n')
})

test('CSV BOM：默认写入 UTF-8 BOM，可通过 bom:false 关闭', () => {
  const withBom = buildCsvBytes([[1, 2], ['中文']])
  assert.deepEqual([...withBom.subarray(0, 3)], [0xEF, 0xBB, 0xBF])
  assert.equal(decode(withBom), '1,2\r\n中文\r\n')

  const noBom = buildCsvBytes([[1, 2], ['中文']], { bom: false })
  assert.notDeepEqual([...noBom.subarray(0, 3)], [0xEF, 0xBB, 0xBF])
  assert.equal(decode(noBom), '1,2\r\n中文\r\n')
  assert.equal(buildCsv([], { bom: false }), '')
  // 空输入（含表头由上层负责）在启用 BOM 时仍产出仅 BOM 字节
  assert.deepEqual([...buildCsvBytes([])], [0xEF, 0xBB, 0xBF])
})

test('公式注入防护：仅文本前加单引号，数字负数与安全文本保持原样', () => {
  for (const dangerous of ['=SUM(A1)', '+1+1', '-2+3', '@cmd', '\t=1', '\r=1', '\n=1', '  =x', ' \t=x']) {
    assert.equal(
      neutralizeCsvFormula(dangerous),
      `'${dangerous}`,
      `应给文本加前缀：${JSON.stringify(dangerous)}`,
    )
  }
  assert.equal(neutralizeCsvFormula('hello'), 'hello')
  assert.equal(neutralizeCsvFormula('  hello'), '  hello')
  assert.equal(neutralizeCsvFormula('2026001'), '2026001')
  assert.equal(neutralizeCsvFormula('张三'), '张三')
  assert.equal(neutralizeCsvFormula("'already"), "'already")

  assert.equal(escapeCsvField('=SUM(A1)'), "'=SUM(A1)")
  assert.equal(escapeCsvField('=a,b'), "\"'=a,b\"")
  assert.equal(escapeCsvField('\r=1'), "\"'\r=1\"")
  assert.equal(escapeCsvField('safe'), 'safe')
  assert.equal(escapeCsvField('2026001'), '2026001')
  // 数值类型原样输出，负数不加前缀
  assert.equal(escapeCsvField(-3), '-3')
  assert.equal(escapeCsvField(-3.5), '-3.5')
  assert.equal(escapeCsvField(0), '0')
  // 文本形式的 "-3" 仍按文本防护
  assert.equal(escapeCsvField('-3'), "'-3")
  assert.equal(escapeCsvField(true), 'true')
  assert.equal(escapeCsvField(false), 'false')
  assert.equal(escapeCsvField(null), '')
  assert.equal(escapeCsvField(undefined), '')
  assert.equal(escapeCsvField(Number.NaN), '')
  assert.equal(escapeCsvField(Number.POSITIVE_INFINITY), '')
  assert.equal(formatCsvRow(['-3', -3, true, false, null]), "'-3,-3,true,false,\r\n")
})

test('流式 csvChunks 与同步输出逐字节一致，支持同步/异步输入与分块', async () => {
  const rows: CsvRow[] = [
    ['表头', '数字', '说明'],
    ...Array.from({ length: 120 }, (_, index) => [
      `=公式,${index}`,
      index - 60,
      `说明 "引号"\n第二行 ${index}`,
      index % 2 === 0,
    ] as CsvRow),
  ]
  const expected = buildCsvBytes(rows)
  assert.deepEqual([...expected.subarray(0, 3)], [0xEF, 0xBB, 0xBF])

  const syncChunks: Uint8Array[] = []
  for await (const chunk of csvChunks(rows, { batchChars: 512 })) syncChunks.push(chunk)
  assert.ok(syncChunks.length > 1, `应分多块输出，实际 ${syncChunks.length} 块`)
  assert.deepEqual(concatChunks(syncChunks), expected)

  async function* asyncRows(): AsyncGenerator<CsvRow, void, void> {
    for (const row of rows) yield row
  }
  const asyncChunks: Uint8Array[] = []
  for await (const chunk of csvChunks(asyncRows(), { batchChars: 512 })) asyncChunks.push(chunk)
  assert.ok(asyncChunks.length > 1)
  assert.deepEqual(concatChunks(asyncChunks), expected)

  // bom:false 与同步输出一致
  const noBomExpected = buildCsvBytes(rows, { bom: false })
  const noBomChunks: Uint8Array[] = []
  for await (const chunk of csvChunks(rows, { bom: false, batchChars: 512 })) noBomChunks.push(chunk)
  assert.deepEqual(concatChunks(noBomChunks), noBomExpected)

  // 空输入
  const emptyWithBom: Uint8Array[] = []
  for await (const chunk of csvChunks([], { batchChars: 512 })) emptyWithBom.push(chunk)
  assert.deepEqual(concatChunks(emptyWithBom), buildCsvBytes([]))
  assert.deepEqual([...concatChunks(emptyWithBom)], [0xEF, 0xBB, 0xBF])
  const emptyNoBom: Uint8Array[] = []
  for await (const chunk of csvChunks([], { bom: false })) emptyNoBom.push(chunk)
  assert.equal(emptyNoBom.length, 0)
})

test('sanitizeCsvFilename：移除非法字符、保留/补齐 .csv 扩展名与安全回退', () => {
  assert.equal(
    sanitizeCsvFilename('收集表-ABC123-收集表 测试.csv'),
    '收集表-ABC123-收集表-测试.csv',
  )
  assert.equal(sanitizeCsvFilename('report.csv'), 'report.csv')
  assert.equal(sanitizeCsvFilename('report'), 'report.csv')
  assert.equal(sanitizeCsvFilename('a/b:c?.csv'), 'a-b-c-.csv')
  assert.equal(sanitizeCsvFilename('..\\..\\evil.csv', 'fallback.csv'), 'evil.csv')
  assert.equal(sanitizeCsvFilename('line\nbreak.csv'), 'line-break.csv')
  assert.equal(sanitizeCsvFilename('   ', 'fallback.csv'), 'fallback.csv')
  assert.equal(sanitizeCsvFilename('', 'export.csv'), 'export.csv')
  // 非 csv 扩展名不会被当作 xlsx 处理
  assert.equal(sanitizeCsvFilename('data.xlsx'), 'data.xlsx.csv')
})
