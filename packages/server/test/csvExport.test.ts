import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EnrollAdminState } from '@colanwrite/shared/enroll'
import type { CollectForm, CollectRowData } from '@colanwrite/shared/collect'
import {
  buildCollectCsv, buildEnrollCsv, streamCollectCsv, streamEnrollCsv,
} from '../src/csv-export.ts'

const baseTime = Date.UTC(2024, 4, 6, 7, 8, 9)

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

/** 解码并校验 CRLF 行尾，返回不含末尾空项的各行文本（TextDecoder 默认去除 BOM） */
function csvLines(bytes: Uint8Array): string[] {
  const text = decode(bytes)
  assert.equal(text.endsWith('\r\n'), true, 'CSV 应以 CRLF 结尾')
  return text.slice(0, -2).split('\r\n')
}

function assertHasBom(bytes: Uint8Array): void {
  assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF])
}

function enrollState(rosterCount = 2): EnrollAdminState {
  const roster = Array.from({ length: rosterCount }, (_, index) => `2026${String(index + 1).padStart(3, '0')}`)
  return {
    system: {
      id: 'ABC234',
      title: '选课结果,测试',
      createdAt: baseTime,
      updatedAt: baseTime,
      phase: 'open',
      startAt: null,
      startedAt: baseTime,
      closeAt: null,
      closedAt: null,
      studentIdPattern: 'pattern-secret',
      studentIdHint: 'hint-secret',
      allowlistEnabled: true,
    },
    version: 3,
    updatedAt: baseTime,
    courses: [
      {
        id: 'c1',
        title: '课程一',
        capacity: 40,
        used: rosterCount,
        remaining: 40 - rosterCount,
        version: 2,
        roster,
        updatedAt: baseTime,
      },
      {
        id: 'c2',
        title: '=课程二',
        capacity: 1,
        used: 0,
        remaining: 1,
        version: 1,
        roster: [],
        updatedAt: baseTime + 60_000,
      },
    ],
    allowedStudentIds: ['allowlist-secret'],
  }
}

function collectForm(): CollectForm {
  return {
    id: 'FORM12',
    title: '收集表 测试',
    createdAt: baseTime,
    updatedAt: baseTime,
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
  // 故意乱序，验证按提交时间升序（同毫秒再按行 ID）
  return [
    {
      id: 'row-b',
      createdAt: baseTime + 60_000,
      author: '李四',
      cells: { c1: '=SUM(A1)', c2: -3, c3: '线上', c4: '2024-05-06T09:30' },
    },
    {
      id: 'row-a',
      createdAt: baseTime,
      author: '',
      cells: { c1: '  =危险', c2: 0.5, c3: '现场', c4: '无效时间' },
    },
    {
      id: 'row-c',
      createdAt: baseTime + 120_000,
      author: '王五',
      cells: { c1: '张三', c2: 2, c3: '线上', c4: '2024-05-06T10:00:30' },
    },
  ]
}

test('选课 CSV：扁平名单布局、空名单课程占位行、公式安全、无私有字段与文件名', () => {
  const state = enrollState(2)
  const built = buildEnrollCsv(state)
  assert.equal(built.filename, '选课结果-ABC234.csv')
  assert.equal(built.asciiFilename, 'enroll-ABC234.csv')
  assertHasBom(built.bytes)

  const text = decode(built.bytes)
  assert.deepEqual(csvLines(built.bytes), [
    '系统短码,系统标题,课程ID,课程名称,容量,已选人数,剩余名额,学号',
    'ABC234,"选课结果,测试",c1,课程一,40,2,38,2026001',
    'ABC234,"选课结果,测试",c1,课程一,40,2,38,2026002',
    // 无人选课的课程输出一行，学号为空；标题以 = 开头时按文本加单引号前缀
    "ABC234,\"选课结果,测试\",c2,'=课程二,1,0,1,",
  ])
  // 容量 / 已选人数 / 剩余名额为数值；无名单行末为空字段
  assert.equal(text.startsWith(String.fromCharCode(0xFEFF)), false, 'TextDecoder 默认剥离 BOM 后内容不含 BOM 字符')
  for (const secret of ['pattern-secret', 'hint-secret', 'allowlist-secret', 'allowedStudentIds', 'token', 'ownerHash']) {
    assert.equal(text.includes(secret), false, `不应导出私有字段 ${secret}`)
  }
})

test('选课 CSV：空数据集仍含表头与 BOM；bom:false 可关闭 BOM', () => {
  const emptyState = { ...enrollState(0), courses: [] }
  const empty = buildEnrollCsv(emptyState)
  assertHasBom(empty.bytes)
  assert.deepEqual(csvLines(empty.bytes), ['系统短码,系统标题,课程ID,课程名称,容量,已选人数,剩余名额,学号'])
  assert.equal(empty.filename, '选课结果-ABC234.csv')

  const state = enrollState(2)
  const withBom = buildEnrollCsv(state)
  const noBom = buildEnrollCsv(state, { bom: false })
  assert.equal(noBom.bytes.length, withBom.bytes.length - 3)
  assert.notDeepEqual([...noBom.bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF])
  assert.deepEqual(csvLines(noBom.bytes), csvLines(withBom.bytes))
})

test('选课流式 CSV：分块输出与同步构建逐字节一致，统计与文件名兼容流式导出形状', async () => {
  const state = enrollState(20)
  const sync = buildEnrollCsv(state)
  const streaming = streamEnrollCsv(state, { batchChars: 512 })
  assert.equal(streaming.filename, sync.filename)
  assert.equal(streaming.asciiFilename, sync.asciiFilename)
  assert.equal(streaming.stats.sheetCount, 1)
  assert.equal(streaming.stats.rowCount, 1 + 20 + 1, '表头 + 20 名学生 + 1 个空课程行')
  assert.equal(streaming.stats.dataRowCount, 21)
  assert.equal(streaming.stats.columnCount, 8)
  assert.equal(streaming.stats.maxColumns, 8)
  assert.equal(streaming.stats.estimatedUncompressedBytes, sync.bytes.length)
  assert.equal(streaming.stats.estimatedCompressedBytes, sync.bytes.length)
  assert.deepEqual(streaming.stats.warnings, [])

  const chunks: Uint8Array[] = []
  for await (const chunk of streaming.chunks) chunks.push(chunk)
  assert.ok(chunks.length > 1, `应分块输出，实际 ${chunks.length} 块`)
  assert.deepEqual(concatChunks(chunks), sync.bytes)

  const noBomStreaming = streamEnrollCsv(state, { bom: false })
  assert.equal(noBomStreaming.stats.estimatedUncompressedBytes, buildEnrollCsv(state, { bom: false }).bytes.length)
  const noBomChunks: Uint8Array[] = []
  for await (const chunk of noBomStreaming.chunks) noBomChunks.push(chunk)
  assert.deepEqual(concatChunks(noBomChunks), buildEnrollCsv(state, { bom: false }).bytes)
})

test('收集表 CSV：固定列 + 表单列顺序、行排序、时间/数字语义、公式安全与匿名回退', () => {
  const form = collectForm()
  const rows = collectRows().map((row) => ({ ...row, ownerHash: 'owner-hash-secret' })) as CollectRowData[]
  const built = buildCollectCsv(form, rows)
  assert.equal(built.filename, '收集表-FORM12-收集表-测试.csv')
  assert.equal(built.asciiFilename, 'collect-FORM12.csv')
  assertHasBom(built.bytes)

  const text = decode(built.bytes)
  assert.deepEqual(csvLines(built.bytes), [
    '记录ID,提交时间,填写者,姓名,人数,方式,到场时间',
    // 最早行：空填写人回退匿名；前导空格后的 = 仍加单引号；小数原样
    "row-a,2024-05-06 07:08:09,匿名填写者,'  =危险,0.5,现场,无效时间",
    // 文本 =SUM(A1) 加单引号；数值 -3 保持负数原样；合法墙上时间格式化为日期时间
    "row-b,2024-05-06 07:09:09,李四,'=SUM(A1),-3,线上,2024-05-06 09:30:00",
    'row-c,2024-05-06 07:10:09,王五,张三,2,线上,2024-05-06 10:00:30',
  ])
  for (const secret of ['owner-hash-secret', 'ownerHash']) {
    assert.equal(text.includes(secret), false, `不应导出私有字段 ${secret}`)
  }
})

test('收集表 CSV：空数据集输出表头与 BOM；bom:false；流式输出与同步一致', async () => {
  const form = collectForm()
  const empty = buildCollectCsv(form, [])
  assertHasBom(empty.bytes)
  assert.deepEqual(csvLines(empty.bytes), ['记录ID,提交时间,填写者,姓名,人数,方式,到场时间'])

  const rows = collectRows()
  const sync = buildCollectCsv(form, rows)
  const noBom = buildCollectCsv(form, rows, { bom: false })
  assert.equal(noBom.bytes.length, sync.bytes.length - 3)
  assert.deepEqual(csvLines(noBom.bytes), csvLines(sync.bytes))

  const streaming = streamCollectCsv(form, rows)
  assert.equal(streaming.filename, sync.filename)
  assert.equal(streaming.asciiFilename, sync.asciiFilename)
  assert.equal(streaming.stats.sheetCount, 1)
  assert.equal(streaming.stats.rowCount, 4)
  assert.equal(streaming.stats.dataRowCount, 3)
  assert.equal(streaming.stats.columnCount, 7)
  assert.equal(streaming.stats.maxColumns, 7)
  assert.equal(streaming.stats.estimatedUncompressedBytes, sync.bytes.length)
  assert.deepEqual(streaming.stats.warnings, [])

  const chunks: Uint8Array[] = []
  for await (const chunk of streaming.chunks) chunks.push(chunk)
  assert.deepEqual(concatChunks(chunks), sync.bytes)

  // 与 xlsx 导出选项对齐的 summary / exportedAt 字段不会改变 CSV 输出
  const withCompatOptions = buildCollectCsv(form, rows, { exportedAt: baseTime + 999_999 })
  assert.deepEqual(withCompatOptions.bytes, sync.bytes)
})
