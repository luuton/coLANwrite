import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  COLLECT_SINGLE_SHARD_LIMIT, assignCollectColumnIds, collectShardCapacity, collectShardDocName,
  compareCollectRows, computeVisibleRange, normalizeCollectColumnsDraft, normalizeCollectFormInput,
  normalizeStoredCollectColumns, parseCollectShardDocName, parseCollectCellInput, sanitizeCollectCellValue,
  sortCollectRows, summarizeCollectValues, type CollectColumn,
} from '../src/collect.ts'

test('收集表输入校验：标题、列类型、选项去重与稳定列 ID', () => {
  const form = normalizeCollectFormInput({
    title: '  报名表  ',
    columns: [
      { label: ' 姓名 ', type: 'text', required: true },
      { label: '人数', type: 'number' },
      { label: '方式', type: 'select', options: ['现场', ' 线上 '] },
      { label: '时间', type: 'time' },
    ],
  })
  assert.equal(form.ok, true)
  if (!form.ok) return
  assert.equal(form.value.title, '报名表')
  assert.deepEqual(form.value.columns[0], { label: '姓名', type: 'text', required: true })
  assert.deepEqual(form.value.columns[2], { label: '方式', type: 'select', options: ['现场', '线上'], required: false })
  const columns = assignCollectColumnIds(form.value.columns)
  assert.deepEqual(columns.map((c) => c.id), ['c1', 'c2', 'c3', 'c4'])

  assert.equal(normalizeCollectFormInput({ title: '', columns: form.value.columns }).ok, false)
  assert.equal(normalizeCollectFormInput({ title: 'x', columns: [] }).ok, false)
  const duplicate = normalizeCollectColumnsDraft([
    { label: '方式', type: 'select', options: ['A', 'A'] },
  ])
  assert.equal(duplicate.ok, false)
  assert.equal(normalizeCollectColumnsDraft([{ label: 'x', type: 'select' }]).ok, false)
  assert.equal(normalizeCollectColumnsDraft([{ label: 'x', type: 'unknown' }]).ok, false)
  // 存储校验要求列 ID 连续 c1、c2…
  assert.equal(normalizeStoredCollectColumns(columns).ok, true)
  assert.equal(normalizeStoredCollectColumns([{ ...columns[0], id: 'c2' }]).ok, false)
})

test('列名到分片文档名：编码/解析往返与容量策略', () => {
  assert.equal(collectShardDocName('ABC234', 0), 'collect-ABC234-shard-0')
  assert.deepEqual(parseCollectShardDocName('collect-ABC234-shard-12'), { formId: 'ABC234', index: 12 })
  assert.equal(parseCollectShardDocName('collect-abc234-shard-1'), null)
  assert.equal(parseCollectShardDocName('collect-ABC234-shard-01'), null)
  assert.equal(parseCollectShardDocName('collect-ABC234-shard-1000'), null)
  assert.equal(parseCollectShardDocName('ABC234'), null)
  assert.equal(collectShardCapacity(0), COLLECT_SINGLE_SHARD_LIMIT)
  assert.equal(collectShardCapacity(1), 500)
})

test('单元格解析按列类型限制：数字、选项、时间与文本上限', () => {
  const columns: CollectColumn[] = assignCollectColumnIds([
    { label: '姓名', type: 'text', required: true },
    { label: '人数', type: 'number' },
    { label: '方式', type: 'select', options: ['现场', '线上'] },
    { label: '时间', type: 'time' },
  ])
  const [name, number, select, time] = columns
  assert.deepEqual(parseCollectCellInput(name!, '张三'), { ok: true, value: '张三' })
  assert.equal(parseCollectCellInput(name!, 'x'.repeat(501)).ok, false)
  assert.deepEqual(parseCollectCellInput(number!, ' 12.5 '), { ok: true, value: 12.5 })
  assert.deepEqual(parseCollectCellInput(number!, ''), { ok: true, value: null })
  assert.equal(parseCollectCellInput(number!, 'abc').ok, false)
  assert.deepEqual(parseCollectCellInput(select!, '线上'), { ok: true, value: '线上' })
  assert.equal(parseCollectCellInput(select!, '其他').ok, false)
  assert.deepEqual(parseCollectCellInput(time!, '2026-12-17T09:30'), { ok: true, value: '2026-12-17T09:30' })
  assert.deepEqual(parseCollectCellInput(time!, '2026-12-17T09:30:45'), { ok: true, value: '2026-12-17T09:30' })
  assert.equal(parseCollectCellInput(time!, '2026-13-40T99:99').ok, false)
  assert.equal(parseCollectCellInput(time!, 'not-time').ok, false)
  // 读取异常旧值时回退 null / 规范化，不让脏数据污染汇总
  assert.equal(sanitizeCollectCellValue(select!, '不存在'), null)
  assert.equal(sanitizeCollectCellValue(number!, '3'), 3)
  assert.equal(sanitizeCollectCellValue(time!, '2026-12-17T09:30:00.000Z'), '2026-12-17T09:30')
})

test('行排序按提交时间戳而不是 Y.Array 物理顺序，时间相同用 ID 兜底', () => {
  const rows = [
    { id: 'b', createdAt: 2000 },
    { id: 'x', createdAt: 1000 },
    { id: 'a', createdAt: 2000 },
    { id: 'c', createdAt: 1500 },
  ]
  assert.deepEqual(sortCollectRows(rows).map((r) => r.id), ['x', 'c', 'a', 'b'])
  assert.ok(compareCollectRows({ id: 'a', createdAt: 1 }, { id: 'b', createdAt: 1 }) < 0)
})

test('虚拟列表窗口只覆盖可视区域并带 overscan，边界不越界', () => {
  // 44px 行高、视口 264px（6 行），overscan=2
  assert.deepEqual(computeVisibleRange({ scrollTop: 0, viewportHeight: 264, totalRows: 3000, rowHeight: 44, overscan: 2 }), { start: 0, end: 8 })
  assert.deepEqual(computeVisibleRange({ scrollTop: 440, viewportHeight: 264, totalRows: 3000, rowHeight: 44, overscan: 2 }), { start: 8, end: 18 })
  // 接近底部时 end 被截断，start 仍包含 overscan
  assert.deepEqual(computeVisibleRange({ scrollTop: 131_736, viewportHeight: 264, totalRows: 3000, rowHeight: 44, overscan: 2 }), { start: 2992, end: 3000 })
  assert.deepEqual(computeVisibleRange({ scrollTop: 0, viewportHeight: 264, totalRows: 0, rowHeight: 44 }), { start: 0, end: 0 })
  assert.deepEqual(computeVisibleRange({ scrollTop: 999, viewportHeight: 264, totalRows: 3, rowHeight: 44, overscan: 10 }), { start: 3, end: 3 })
})

test('跨片汇总：非空计数、数字求和/均值、选项计数、时间范围', () => {
  const columns = assignCollectColumnIds([
    { label: '姓名', type: 'text' },
    { label: '人数', type: 'number' },
    { label: '方式', type: 'select', options: ['现场', '线上'] },
    { label: '时间', type: 'time' },
  ])
  const summaries = summarizeCollectValues(columns, [
    { cells: { c1: '张三', c2: 2, c3: '现场', c4: '2026-12-17T09:30' } },
    { cells: { c1: '', c2: '4', c3: '线上', c4: '2026-12-17T08:00' } },
    { cells: { c1: '李四', c2: 'bad', c3: '不存在', c4: 'bad-time' } },
    { cells: { c1: '王五', c2: 0, c3: '现场' } },
  ])
  const [name, number, select, time] = summaries
  assert.equal(name!.filled, 3, '空文本不算已填')
  assert.deepEqual({ count: number!.count, sum: number!.sum, min: number!.min, max: number!.max, avg: number!.avg, filled: number!.filled }, {
    count: 3, sum: 6, min: 0, max: 4, avg: 2, filled: 3,
  })
  assert.deepEqual(select!.counts, { 现场: 2, 线上: 1 })
  assert.equal(select!.filled, 3)
  assert.equal(time!.filled, 2)
  assert.equal(time!.earliest, '2026-12-17T08:00')
  assert.equal(time!.latest, '2026-12-17T09:30')
})
