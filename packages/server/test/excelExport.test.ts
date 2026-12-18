import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EnrollAdminState } from '@colanwrite/shared/enroll'
import type { CollectForm, CollectRowData } from '@colanwrite/shared/collect'
import {
  buildCollectWorkbook, buildEnrollWorkbook, collectCellForExport,
  estimateCollectExport, estimateEnrollExport, streamCollectWorkbook, streamEnrollWorkbook,
} from '../src/excel-export.ts'
import { readZipEntries, readZipText, zipEntryText } from './xlsxZipReader.ts'

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let cursor = 0
  for (const chunk of chunks) { out.set(chunk, cursor); cursor += chunk.length }
  return out
}

const createdAt = Date.UTC(2024, 0, 2, 3, 4, 5)
const exportedAt = Date.UTC(2024, 5, 1, 8, 0, 0)

const roster = Array.from({ length: 30 }, (_, index) => `2026${String(index + 1).padStart(3, '0')}`)

function enrollState(): EnrollAdminState {
  return {
    system: {
      id: 'ABC234',
      title: '选课 <测试> & 导出',
      createdAt,
      updatedAt: createdAt,
      phase: 'open',
      startAt: null,
      startedAt: createdAt,
      closeAt: null,
      closedAt: null,
      studentIdPattern: '^[0-9]+$',
      studentIdHint: '请输入纯数字学号',
      allowlistEnabled: false,
    },
    version: 3,
    updatedAt: createdAt,
    courses: [
      {
        id: 'c1',
        title: '课程一',
        capacity: 40,
        used: roster.length,
        remaining: 40 - roster.length,
        version: 2,
        roster,
        updatedAt: createdAt,
      },
      {
        id: 'c2',
        title: '课程<二>',
        capacity: 1,
        used: 0,
        remaining: 1,
        version: 1,
        roster: [],
        updatedAt: createdAt + 60_000,
      },
    ],
    allowedStudentIds: [],
  }
}

function collectForm(): CollectForm {
  return {
    id: 'FORM12',
    title: '收集表 测试',
    createdAt,
    updatedAt: createdAt,
    shardCount: 1,
    status: 'open',
    deadlineAt: null,
    columns: [
      { id: 'c1', label: '姓名', type: 'text' },
      { id: 'c2', label: '人数', type: 'number' },
      { id: 'c3', label: '方式', type: 'select', options: ['现场', '线上'] },
      { id: 'c4', label: '到场时间', type: 'time' },
    ],
  }
}

function collectRows(): CollectRowData[] {
  return Array.from({ length: 60 }, (_, index) => ({
    id: `row-${String(index).padStart(2, '0')}`,
    createdAt: createdAt + index * 60_000,
    author: index === 0 ? '' : `填写者${index}`,
    cells: {
      c1: index === 0 ? '=SUM(A1)' : `条目-${index}`,
      c2: index % 3 === 0 ? index + 0.5 : index + 1,
      c3: index % 2 === 0 ? '现场' : '线上',
      c4: index === 0
        ? '2024-01-02T03:00'
        : index === 1
          ? '无效时间文本'
          : `2024-01-02T${String(3 + (index % 18)).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`,
    },
  }))
}

test('选课工作簿：默认 DEFLATE 压缩更小且有效，日期/数字语义样式与回退', () => {
  const state = enrollState()
  const compressed = buildEnrollWorkbook(state, exportedAt)
  const stored = buildEnrollWorkbook(state, exportedAt, { compress: false })
  assert.equal(compressed.filename, '选课结果-ABC234.xlsx')
  assert.equal(compressed.asciiFilename, 'enroll-ABC234.xlsx')
  assert.deepEqual(compressed.filename, stored.filename)
  assert.ok(
    compressed.bytes.length < stored.bytes.length,
    `服务端压缩后应更小：${compressed.bytes.length} vs ${stored.bytes.length}`,
  )
  // 确定性
  assert.deepEqual(buildEnrollWorkbook(state, exportedAt).bytes, compressed.bytes)

  const compressedEntries = readZipEntries(compressed.bytes)
  const storedEntries = readZipEntries(stored.bytes)
  for (const [name, entry] of compressedEntries) {
    assert.equal(entry.method, 8, `${name} 应使用 DEFLATE method 8`)
    assert.equal(entry.flags, 0, '同步压缩条目本地头大小已知')
    assert.equal(entry.versionNeeded, 20)
    assert.deepEqual(entry.data, storedEntries.get(name)!.data, `${name} 解压后应与 STORED 版本一致`)
  }
  for (const entry of storedEntries.values()) assert.equal(entry.method, 0)

  const sheet1 = zipEntryText(compressed.bytes, 'xl/worksheets/sheet1.xml')
  const sheet2 = zipEntryText(compressed.bytes, 'xl/worksheets/sheet2.xml')
  const sheet3 = zipEntryText(compressed.bytes, 'xl/worksheets/sheet3.xml')
  const styles = zipEntryText(compressed.bytes, 'xl/styles.xml')
  // 样式：默认 + 表头 + datetime(22) + integer(1)（未启用 date/decimal2）
  assert.match(styles, /<cellXfs count="4">/)
  assert.match(styles, /<xf numFmtId="22"/)
  assert.match(styles, /<xf numFmtId="1"/)
  assert.equal(styles.includes('numFmtId="14"'), false)
  assert.equal(styles.includes('numFmtId="2"'), false)

  // 系统信息：创建时间行 B5 为 Excel 日期时间序列号（UTC 换算，numFmt 22 = style 2）
  assert.match(sheet1, /<c r="B5" s="2"><v>45293\.1278356482<\/v><\/c>/)
  // startAt 为 null → 可读回退为空 → 省略单元格
  assert.equal(sheet1.includes('<c r="B6"'), false)
  // 导出时间同样为日期时间单元格（2024-06-01 08:00 UTC → 45444.3333333333）
  assert.match(sheet1, /<c r="B11" s="2"><v>45444\.3333333333<\/v><\/c>/)
  // 文本仍为 inlineStr 且转义
  assert.match(sheet1, /选课 &lt;测试&gt; &amp; 导出/)
  assert.equal(sheet1.includes('<f'), false)

  // 课程汇总：容量/人数/剩余/版本为整数样式（style 3），更新时间日期样式；< 转义
  assert.match(sheet2, /<c r="C2" s="3"><v>40<\/v><\/c>/)
  assert.match(sheet2, /<c r="D2" s="3"><v>30<\/v><\/c>/)
  assert.match(sheet2, /<c r="G2" s="2"><v>45293\.1278356482<\/v><\/c>/)
  assert.match(sheet2, /课程&lt;二&gt;/)
  // 选课名单：座位整数样式、学号文本；30 个学生 + 表头
  assert.match(sheet3, /<c r="C2" s="3"><v>1<\/v><\/c>/)
  assert.match(sheet3, /<c r="D2" t="inlineStr"><is><t xml:space="preserve">2026001<\/t><\/is><\/c>/)
  assert.match(sheet3, /<c r="C31" s="3"><v>30<\/v><\/c>/)

  // 损坏某个压缩工作表条目必须被检测（解压失败或 CRC 校验失败）
  const target = compressedEntries.get('xl/worksheets/sheet1.xml')!
  const bad = compressed.bytes.slice()
  const view = new DataView(bad.buffer, bad.byteOffset, bad.byteLength)
  const nameLen = view.getUint16(target.localOffset + 26, true)
  const dataStart = target.localOffset + 30 + nameLen
  const corruptAt = dataStart + Math.floor(target.compressedSize / 2)
  bad[corruptAt] = (bad[corruptAt] ?? 0) ^ 0xff
  assert.throws(() => readZipEntries(bad), /解压|CRC|incorrect|invalid|unexpected|data|header/i)
})

test('选课流式导出：分块压缩输出有效、与同步 XML 一致，并返回估算元数据', async () => {
  const state = enrollState()
  const sync = buildEnrollWorkbook(state, exportedAt)
  const syncEntries = readZipEntries(sync.bytes)

  const streaming = streamEnrollWorkbook(state, { exportedAt })
  assert.equal(streaming.filename, sync.filename)
  assert.equal(streaming.asciiFilename, sync.asciiFilename)
  // 11 行系统信息 + 3 行课程汇总（2 门课）+ 31 行名单（1 表头 + 30 学生）= 45
  assert.equal(streaming.stats.rowCount, 45)
  assert.equal(streaming.stats.sheetCount, 3)
  assert.equal(streaming.stats.maxColumns, 7)
  assert.equal(streaming.stats.nonEmptyCellCount > 0, true)
  assert.ok(streaming.stats.estimatedUncompressedBytes > streaming.stats.estimatedCompressedBytes)
  assert.deepEqual(streaming.stats.warnings, [])
  assert.deepEqual(streaming.stats, estimateEnrollExport(state, { exportedAt }))

  const chunks: Uint8Array[] = []
  for await (const chunk of streaming.chunks) chunks.push(chunk)
  assert.ok(chunks.length > 3, `应分块产出，实际 ${chunks.length} 块`)
  const bytes = concatChunks(chunks)
  const entries = readZipEntries(bytes)
  for (const [name, entry] of entries) {
    assert.equal(entry.method, 8, `${name} 应为 DEFLATE`)
    assert.equal(entry.flags, 0x0008, '流式条目应使用 data descriptor')
    assert.equal(entry.versionNeeded, 20)
    assert.deepEqual(entry.data, syncEntries.get(name)!.data, `${name} 应与同步构建一致`)
  }
  // 流式输出确定性
  const again: Uint8Array[] = []
  for await (const chunk of streamEnrollWorkbook(state, { exportedAt }).chunks) again.push(chunk)
  assert.deepEqual(concatChunks(again), bytes)
})

test('收集表工作簿：压缩有效、日期/数字语义与文本回退、行排序与公式安全', () => {
  const form = collectForm()
  const rows = collectRows()
  const compressed = buildCollectWorkbook(form, rows, { exportedAt })
  const stored = buildCollectWorkbook(form, rows, { exportedAt, compress: false })
  assert.equal(compressed.filename, '收集表-FORM12-收集表-测试.xlsx')
  assert.equal(compressed.asciiFilename, 'collect-FORM12.xlsx')
  assert.ok(
    compressed.bytes.length < stored.bytes.length,
    `收集表压缩后应更小：${compressed.bytes.length} vs ${stored.bytes.length}`,
  )
  assert.deepEqual(buildCollectWorkbook(form, rows, { exportedAt }).bytes, compressed.bytes)

  const entries = readZipEntries(compressed.bytes)
  const storedEntries = readZipEntries(stored.bytes)
  for (const [name, entry] of entries) {
    assert.equal(entry.method, 8)
    assert.equal(entry.flags, 0)
    assert.deepEqual(entry.data, storedEntries.get(name)!.data, `${name} 应与 STORED 版本一致`)
  }

  const dataSheet = zipEntryText(compressed.bytes, 'xl/worksheets/sheet1.xml')
  const summarySheet = zipEntryText(compressed.bytes, 'xl/worksheets/sheet2.xml')
  const optionSheet = zipEntryText(compressed.bytes, 'xl/worksheets/sheet3.xml')
  const styles = zipEntryText(compressed.bytes, 'xl/styles.xml')
  // 样式：默认 + 表头 + datetime(22)=2 + integer(1)=3 + decimal2(2)=4
  assert.match(styles, /<cellXfs count="5">/)
  assert.match(styles, /<xf numFmtId="22"/)
  assert.match(styles, /<xf numFmtId="1"/)
  assert.match(styles, /<xf numFmtId="2"/)

  // 排序后第 1 条数据（row-00）：序号整数、提交时间日期时间、人数小数、到场时间日期时间
  assert.match(dataSheet, /<c r="A2" s="3"><v>1<\/v><\/c>/)
  assert.match(dataSheet, /<c r="C2" s="2"><v>45293\.1278356482<\/v><\/c>/)
  assert.match(dataSheet, /<c r="F2" s="4"><v>0\.5<\/v><\/c>/)
  assert.match(dataSheet, /<c r="H2" s="2"><v>45293\.125<\/v><\/c>/)
  // 以 = 开头的填写内容仍为 inlineStr；空填写人回退匿名
  assert.match(dataSheet, /<c r="E2" t="inlineStr"><is><t xml:space="preserve">=SUM\(A1\)<\/t><\/is><\/c>/)
  assert.match(dataSheet, /<c r="D2" t="inlineStr"><is><t xml:space="preserve">匿名填写者<\/t><\/is><\/c>/)
  // 第 2 条数据（row-01）：整数人数用整数样式，非法时间字符串回退为可读文本
  assert.match(dataSheet, /<c r="F3" s="3"><v>2<\/v><\/c>/)
  assert.match(dataSheet, /<c r="H3" t="inlineStr"><is><t xml:space="preserve">无效时间文本<\/t><\/is><\/c>/)
  // 不写入单元格公式 <f>…</f>（dataValidations 的 <formula1> 不是单元格公式）
  assert.equal(/<f(?:\s|>)/.test(dataSheet), false)

  // 汇总/选项统计中的计数与数值保持原生数值
  assert.match(summarySheet, /<c r="D2" s="3"><v>60<\/v><\/c>/)
  assert.match(optionSheet, /<c r="A2" t="inlineStr"><is><t xml:space="preserve">c3<\/t><\/is><\/c>/)
  assert.match(optionSheet, /<c r="C2" t="inlineStr"><is><t xml:space="preserve">现场<\/t><\/is><\/c><c r="D2" s="3"><v>30<\/v><\/c>/)
  assert.match(optionSheet, /线上/)
  // 汇总时间范围仍是可读文本
  assert.match(summarySheet, /2024-01-02T03:00 ~ 2024-01-02T20:53/)

  // collectCellForExport 的纯函数语义
  const [textCol, numberCol, selectCol, timeCol] = form.columns
  assert.deepEqual(collectCellForExport(numberCol!, 42), { kind: 'number', value: 42, format: 'integer' })
  assert.deepEqual(collectCellForExport(numberCol!, 3.5), { kind: 'number', value: 3.5, format: 'decimal2' })
  assert.equal(collectCellForExport(textCol!, 7), '7')
  assert.equal(collectCellForExport(selectCol!, '现场'), '现场')
  assert.equal(collectCellForExport(selectCol!, 1), null)
  assert.deepEqual(collectCellForExport(timeCol!, '2024-01-02T03:00'), {
    kind: 'date',
    value: Date.UTC(2024, 0, 2, 3, 0),
    format: 'datetime',
    fallback: '2024-01-02T03:00',
  })
  assert.equal(collectCellForExport(timeCol!, 'not-a-time'), 'not-a-time')
  assert.equal(collectCellForExport(numberCol!, Number.NaN), null)
})

test('收集表流式导出：分块压缩输出有效、与同步 XML 一致，并返回估算元数据', async () => {
  const form = collectForm()
  const rows = collectRows()
  const sync = buildCollectWorkbook(form, rows, { exportedAt })
  const syncEntries = readZipEntries(sync.bytes)

  const streaming = streamCollectWorkbook(form, rows, { exportedAt })
  assert.equal(streaming.filename, sync.filename)
  // 60 条数据 + 1 表头；汇总 1+4；选项统计 1+2
  assert.equal(streaming.stats.rowCount, 61 + 5 + 3)
  assert.equal(streaming.stats.sheetCount, 3)
  // 汇总表有 10 列（含时间范围），为全工作簿最大列数
  assert.equal(streaming.stats.maxColumns, 10)
  assert.deepEqual(streaming.stats.warnings, [])
  assert.deepEqual(streaming.stats, estimateCollectExport(form, rows, { exportedAt }))

  const chunks: Uint8Array[] = []
  for await (const chunk of streaming.chunks) chunks.push(chunk)
  assert.ok(chunks.length > 3)
  const bytes = concatChunks(chunks)
  const entries = readZipEntries(bytes)
  for (const [name, entry] of entries) {
    assert.equal(entry.method, 8)
    assert.equal(entry.flags, 0x0008)
    assert.deepEqual(entry.data, syncEntries.get(name)!.data, `${name} 应与同步构建一致`)
  }
  // readZipText 汇总所有条目可检索（便于测试与诊断）
  const allText = readZipText(bytes)
  assert.equal(allText.includes('填写数据'), true)
  assert.equal(allText.includes('统计汇总'), true)
  assert.equal(allText.includes('选项统计'), true)
  assert.equal(allText.includes('=SUM(A1)'), true)
})

test('选课导出交互式表格：课程汇总/选课名单生成表格与 AutoFilter，系统信息与空名单跳过', async () => {
  const state = enrollState()
  const sync = buildEnrollWorkbook(state, exportedAt, { compress: false })
  const entries = readZipEntries(sync.bytes)
  const contentTypes = zipEntryText(sync.bytes, '[Content_Types].xml')
  assert.match(contentTypes, /PartName="\/xl\/tables\/table1\.xml"/)
  assert.match(contentTypes, /PartName="\/xl\/tables\/table2\.xml"/)
  assert.equal(contentTypes.includes('table3.xml'), false)

  // 系统信息（sheet1）不生成表格/关系
  const infoSheet = zipEntryText(sync.bytes, 'xl/worksheets/sheet1.xml')
  assert.equal(infoSheet.includes('tableParts'), false)
  assert.equal(infoSheet.includes('xmlns:r'), false)
  assert.equal(entries.has('xl/worksheets/_rels/sheet1.xml.rels'), false)

  // 课程汇总（sheet2）：2 门课程 3 行 × 7 列
  const summarySheet = zipEntryText(sync.bytes, 'xl/worksheets/sheet2.xml')
  assert.ok(summarySheet.includes('</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>'))
  const summaryRels = zipEntryText(sync.bytes, 'xl/worksheets/_rels/sheet2.xml.rels')
  assert.match(summaryRels, /Id="rId1"[^>]*relationships\/table"[^>]*Target="\.\.\/tables\/table1\.xml"/)
  const summaryTable = zipEntryText(sync.bytes, 'xl/tables/table1.xml')
  assert.match(summaryTable, /id="1" name="Table1" displayName="Table1" ref="A1:G3"/)
  assert.match(summaryTable, /<autoFilter ref="A1:G3"\/>/)
  assert.match(
    summaryTable,
    /<tableColumns count="7"><tableColumn id="1" name="课程ID"\/><tableColumn id="2" name="课程标题"\/><tableColumn id="3" name="容量"\/><tableColumn id="4" name="已选人数"\/><tableColumn id="5" name="剩余名额"\/><tableColumn id="6" name="状态版本"\/><tableColumn id="7" name="更新时间"\/><\/tableColumns>/,
  )
  assert.match(summaryTable, /<tableStyleInfo name="TableStyleMedium2"/)

  // 选课名单（sheet3）：31 行 × 5 列
  const rosterSheet = zipEntryText(sync.bytes, 'xl/worksheets/sheet3.xml')
  assert.ok(rosterSheet.includes('</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>'))
  const rosterRels = zipEntryText(sync.bytes, 'xl/worksheets/_rels/sheet3.xml.rels')
  assert.match(rosterRels, /Id="rId1"[^>]*relationships\/table"[^>]*Target="\.\.\/tables\/table2\.xml"/)
  const rosterTable = zipEntryText(sync.bytes, 'xl/tables/table2.xml')
  assert.match(rosterTable, /id="2" name="Table2" displayName="Table2" ref="A1:E31"/)
  assert.match(rosterTable, /<autoFilter ref="A1:E31"\/>/)
  assert.match(rosterTable, /<tableColumns count="5">/)
  assert.match(rosterTable, /name="座位"\/><tableColumn id="4" name="学生标识"\/><tableColumn id="5" name="名额版本"\/><\/tableColumns>/)

  // 流式导出包含同样的表格、关系和内容类型部件
  const streaming = streamEnrollWorkbook(state, { exportedAt })
  const streamChunks: Uint8Array[] = []
  for await (const chunk of streaming.chunks) streamChunks.push(chunk)
  const streamEntries = readZipEntries(concatChunks(streamChunks))
  for (const name of [
    'xl/tables/table1.xml', 'xl/tables/table2.xml',
    'xl/worksheets/_rels/sheet2.xml.rels', 'xl/worksheets/_rels/sheet3.xml.rels',
  ]) {
    assert.ok(streamEntries.has(name), `流式选课导出缺少 ${name}`)
    assert.deepEqual(streamEntries.get(name)!.data, entries.get(name)!.data, `${name} 应与同步导出一致`)
  }
  assert.deepEqual(
    streamEntries.get('[Content_Types].xml')!.data,
    entries.get('[Content_Types].xml')!.data,
  )

  // 名单为空（所有课程无人选课）：汇总仍有表格，选课名单不生成表格但保留表头
  const emptyRosterState: EnrollAdminState = {
    ...state,
    courses: state.courses.map((course) => ({
      ...course,
      roster: [],
      used: 0,
      remaining: course.capacity,
    })),
  }
  const emptyRoster = buildEnrollWorkbook(emptyRosterState, exportedAt)
  const emptyRosterEntries = readZipEntries(emptyRoster.bytes)
  const emptyRosterTypes = zipEntryText(emptyRoster.bytes, '[Content_Types].xml')
  assert.match(emptyRosterTypes, /\/xl\/tables\/table1\.xml/)
  assert.equal(emptyRosterTypes.includes('table2.xml'), false)
  assert.equal(emptyRosterEntries.has('xl/tables/table2.xml'), false)
  assert.equal(emptyRosterEntries.has('xl/worksheets/_rels/sheet3.xml.rels'), false)
  const emptyRosterSheet = zipEntryText(emptyRoster.bytes, 'xl/worksheets/sheet3.xml')
  assert.equal(emptyRosterSheet.includes('tableParts'), false)
  assert.match(emptyRosterSheet, /<dimension ref="A1:E1"\/>/)
  assert.match(emptyRosterSheet, /<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">课程ID<\/t><\/is><\/c>/)
  assert.match(zipEntryText(emptyRoster.bytes, 'xl/tables/table1.xml'), /ref="A1:G3"/)

  // 完全没有课程：汇总/名单都只有表头，整本工作簿不生成任何表格部件
  const emptyCoursesState: EnrollAdminState = { ...state, courses: [] }
  const emptyWorkbook = buildEnrollWorkbook(emptyCoursesState, exportedAt)
  const emptyEntries = readZipEntries(emptyWorkbook.bytes)
  assert.equal([...emptyEntries.keys()].some((name) => name.startsWith('xl/tables/')), false)
  assert.equal(zipEntryText(emptyWorkbook.bytes, '[Content_Types].xml').includes('/xl/tables/'), false)
  assert.equal(zipEntryText(emptyWorkbook.bytes, 'xl/worksheets/sheet2.xml').includes('tableParts'), false)
  assert.equal(zipEntryText(emptyWorkbook.bytes, 'xl/worksheets/sheet3.xml').includes('tableParts'), false)
})

test('收集表导出：填写数据/统计汇总/选项统计表格与 select 列列表数据验证', async () => {
  const form = collectForm()
  const rows = collectRows()
  const sync = buildCollectWorkbook(form, rows, { exportedAt, compress: false })
  const entries = readZipEntries(sync.bytes)

  const contentTypes = zipEntryText(sync.bytes, '[Content_Types].xml')
  for (let i = 1; i <= 3; i++) assert.match(contentTypes, new RegExp(`/xl/tables/table${i}\\.xml`))

  // 填写数据（sheet1）：表头 8 列 × 61 行，表格 + 验证顺序正确
  const dataSheet = zipEntryText(sync.bytes, 'xl/worksheets/sheet1.xml')
  assert.match(dataSheet, /xmlns:r="http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships"/)
  const sheetDataEnd = dataSheet.indexOf('</sheetData>')
  const validationStart = dataSheet.indexOf('<dataValidations count="1">')
  const validationEnd = dataSheet.indexOf('</dataValidations>')
  const tablePartsStart = dataSheet.indexOf('<tableParts count="1">')
  assert.ok(sheetDataEnd >= 0 && validationStart > sheetDataEnd)
  assert.ok(validationEnd > validationStart && tablePartsStart > validationEnd)
  assert.ok(dataSheet.endsWith('</dataValidations><tableParts count="1"><tablePart r:id="rId1"/></tableParts></worksheet>'))
  // select 列 c3 位于数据区第 6 列（G）；文本/数字/时间列不附加验证
  assert.match(
    dataSheet,
    /<dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" errorStyle="stop" sqref="G2:G61"><formula1>&quot;现场,线上&quot;<\/formula1><\/dataValidation>/,
  )
  assert.equal(dataSheet.includes('sqref="E2:'), false)
  assert.equal(dataSheet.includes('sqref="F2:'), false)
  assert.equal(dataSheet.includes('sqref="H2:'), false)
  assert.equal(/<f(?:\s|>)/.test(dataSheet), false)

  const dataRels = zipEntryText(sync.bytes, 'xl/worksheets/_rels/sheet1.xml.rels')
  assert.match(dataRels, /Id="rId1"[^>]*Target="\.\.\/tables\/table1\.xml"/)
  const dataTable = zipEntryText(sync.bytes, 'xl/tables/table1.xml')
  assert.match(dataTable, /id="1" name="Table1" displayName="Table1" ref="A1:H61"/)
  assert.match(dataTable, /<autoFilter ref="A1:H61"\/>/)
  assert.match(dataTable, /<tableColumns count="8">/)
  assert.match(dataTable, /<tableColumn id="2" name="响应ID"\/>/)
  assert.match(
    dataTable,
    /<tableColumn id="4" name="填写人"\/><tableColumn id="5" name="姓名"\/><tableColumn id="6" name="人数"\/><tableColumn id="7" name="方式"\/><tableColumn id="8" name="到场时间"\/>/,
  )

  // 统计汇总（sheet2）：5 行 × 10 列；选项统计（sheet3）：3 行 × 4 列
  const summaryTable = zipEntryText(sync.bytes, 'xl/tables/table2.xml')
  assert.match(summaryTable, /id="2" name="Table2" displayName="Table2" ref="A1:J5"/)
  assert.match(summaryTable, /<autoFilter ref="A1:J5"\/>/)
  assert.match(zipEntryText(sync.bytes, 'xl/tables/table3.xml'), /id="3" name="Table3" displayName="Table3" ref="A1:D3"/)
  assert.match(zipEntryText(sync.bytes, 'xl/worksheets/_rels/sheet2.xml.rels'), /Target="\.\.\/tables\/table2\.xml"/)
  assert.match(zipEntryText(sync.bytes, 'xl/worksheets/_rels/sheet3.xml.rels'), /Target="\.\.\/tables\/table3\.xml"/)

  // 流式导出包含同样的表格/验证/关系/内容类型部件
  const streaming = streamCollectWorkbook(form, rows, { exportedAt })
  const chunks: Uint8Array[] = []
  for await (const chunk of streaming.chunks) chunks.push(chunk)
  const streamEntries = readZipEntries(concatChunks(chunks))
  for (const name of [
    'xl/tables/table1.xml', 'xl/tables/table2.xml', 'xl/tables/table3.xml',
    'xl/worksheets/_rels/sheet1.xml.rels', 'xl/worksheets/_rels/sheet2.xml.rels',
    'xl/worksheets/_rels/sheet3.xml.rels',
  ]) {
    assert.ok(streamEntries.has(name), `流式收集表导出缺少 ${name}`)
    assert.deepEqual(streamEntries.get(name)!.data, entries.get(name)!.data, `${name} 应与同步导出一致`)
  }
  assert.deepEqual(
    streamEntries.get('xl/worksheets/sheet1.xml')!.data,
    entries.get('xl/worksheets/sheet1.xml')!.data,
  )

  // 空数据：填写数据保留表头但不生成表格/验证；统计汇总与选项统计仍有数据行故保留表格
  const emptyWorkbook = buildCollectWorkbook(form, [], { exportedAt, compress: false })
  const emptyEntries = readZipEntries(emptyWorkbook.bytes)
  const emptyDataSheet = zipEntryText(emptyWorkbook.bytes, 'xl/worksheets/sheet1.xml')
  assert.equal(emptyDataSheet.includes('tableParts'), false)
  assert.equal(emptyDataSheet.includes('dataValidations'), false)
  assert.equal(emptyEntries.has('xl/worksheets/_rels/sheet1.xml.rels'), false)
  assert.equal(emptyDataSheet.includes('方式'), true, '空数据仍应导出表头')
  assert.ok(emptyEntries.has('xl/tables/table1.xml'))
  assert.ok(emptyEntries.has('xl/tables/table2.xml'))
  assert.match(zipEntryText(emptyWorkbook.bytes, '[Content_Types].xml'), /\/xl\/tables\/table2\.xml/)
  assert.equal(zipEntryText(emptyWorkbook.bytes, '[Content_Types].xml').includes('table3.xml'), false)
})

test('收集表导出：select 选项引号转义/XML 转义，含逗号/换行/超长的选项跳过验证', () => {
  const form: CollectForm = {
    ...collectForm(),
    id: 'FORMQ1',
    title: '选项转义',
    columns: [
      { id: 'c1', label: '姓名', type: 'text' },
      { id: 'c2', label: '引号选项', type: 'select', options: ['A"B', 'C<&>'] },
      { id: 'c3', label: '逗号选项', type: 'select', options: ['含,逗号', '正常'] },
      { id: 'c4', label: '长选项', type: 'select', options: ['x'.repeat(256)] },
      { id: 'c5', label: '换行选项', type: 'select', options: ['换行\n值', '正常'] },
      { id: 'c6', label: '普通选项', type: 'select', options: ['甲', '乙'] },
    ],
  }
  const rows: CollectRowData[] = [
    {
      id: 'r1',
      createdAt: createdAt,
      author: '甲',
      cells: { c1: '甲', c2: 'A"B', c3: '正常', c4: 'x', c5: '正常', c6: '甲' },
    },
    {
      id: 'r2',
      createdAt: createdAt + 60_000,
      author: '乙',
      cells: { c1: '乙', c2: 'C<&>', c3: '正常', c4: 'x', c5: '正常', c6: '乙' },
    },
  ]
  const workbook = buildCollectWorkbook(form, rows, { exportedAt })
  const dataSheet = zipEntryText(workbook.bytes, 'xl/worksheets/sheet1.xml')
  // 数据列：E=姓名(c1), F=引号选项(c2), G=逗号选项(c3), H=长选项(c4), I=换行选项(c5), J=普通选项(c6)
  assert.match(dataSheet, /<dataValidations count="2">/)
  assert.match(
    dataSheet,
    /sqref="F2:F3"><formula1>&quot;A&quot;&quot;B,C&lt;&amp;&gt;&quot;<\/formula1><\/dataValidation>/,
  )
  assert.match(dataSheet, /sqref="J2:J3"><formula1>&quot;甲,乙&quot;<\/formula1><\/dataValidation>/)
  // 含逗号/换行/超长的验证被跳过
  for (const col of ['G', 'H', 'I']) {
    assert.equal(dataSheet.includes(`sqref="${col}2:${col}3"`), false, `列 ${col} 的不安全验证应被跳过`)
  }
  assert.equal(/<f(?:\s|>)/.test(dataSheet), false)
  // 表格表头包含全部列（含选项列），引用到 J3
  assert.match(zipEntryText(workbook.bytes, 'xl/tables/table1.xml'), /ref="A1:J3"/)
})
