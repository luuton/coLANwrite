import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import {
  COLLECT_CLIENT_TOKEN_MAX_LENGTH, COLLECT_CLIENT_TOKEN_MIN_LENGTH, COLLECT_DEFAULT_MAX_TOTAL_ROWS,
  COLLECT_MAX_COLUMNS, COLLECT_MAX_DEADLINE_MS,
  collectShardDocName, isCollectFormStatus, isValidCollectClientToken, normalizeCollectDeadlineAt,
  summarizeCollectValues,
  type CollectColumn, type CollectRowData, type CollectSummary,
} from '@colanwrite/shared/collect'
import {
  COLLECT_SUBMIT_TOKEN_MAX, COLLECT_SUBMIT_TOKEN_TTL_MS,
  CollectClosedError, CollectLimitError, CollectNotFoundError, CollectPersistenceError,
  CollectService, CollectValidationError,
  type CollectRowMutation,
} from '../src/forms.ts'
import { formsWalPathFor } from '../src/forms-store.ts'

const require = createRequire(import.meta.url)
const Y = require('yjs') as typeof import('yjs')

// collect-rows 在模块加载时读取 DATA_DIR；本文件把它指向临时目录以安全测试磁盘 .ydoc 快照
const SNAPSHOT_DIR = mkdtempSync(join(tmpdir(), 'colanwrite-rows-'))
process.env['COLANWRITE_DATA_DIR'] = SNAPSHOT_DIR
after(() => { rmSync(SNAPSHOT_DIR, { recursive: true, force: true }) })
const { readCollectRowsSnapshot, readCollectRows } = await import('../src/collect-rows.ts')

const INPUT = {
  title: '报名表',
  columns: [
    { label: '姓名', type: 'text', required: true },
    { label: '人数', type: 'number' },
    { label: '方式', type: 'select', options: ['现场', '线上'] },
    { label: '时间', type: 'time' },
  ],
}
const OWNER_TOKEN = 'a'.repeat(64)
const OWNER_HASH = await hashPassword(OWNER_TOKEN)
const NEW_TOKEN = 'b'.repeat(64)
const NEW_HASH = await hashPassword(NEW_TOKEN)

function row(id: string, createdAt: number, author: string, cells: CollectRowData['cells']): CollectRowData {
  return { id, createdAt, author, cells }
}

function stripGenerated(summary: CollectSummary): Omit<CollectSummary, 'generatedAt'> {
  return {
    formId: summary.formId,
    totalRows: summary.totalRows,
    authors: summary.authors,
    shards: summary.shards,
    columns: summary.columns,
  }
}

function expectedSummary(
  formId: string,
  columns: readonly CollectColumn[],
  shardRows: readonly CollectRowData[][],
): Omit<CollectSummary, 'generatedAt'> {
  const allRows = shardRows.flat()
  return {
    formId,
    totalRows: allRows.length,
    authors: new Set(allRows.map((item) => item.author).filter((name) => name.length > 0)).size,
    shards: shardRows.map((rows, index) => ({ index, rows: rows.length })),
    columns: summarizeCollectValues(columns, allRows),
  }
}

function appendRowToDoc(doc: InstanceType<typeof Y.Doc>, item: CollectRowData): void {
  const rows = doc.getArray('rows')
  const map = new Y.Map<unknown>()
  rows.push([map])
  map.set('_id', item.id)
  map.set('_createdAt', item.createdAt)
  map.set('_author', item.author)
  map.set('_deleted', false)
  for (const [key, value] of Object.entries(item.cells)) {
    if (value === null) continue
    map.set(key, value)
  }
}

test('readCollectRowsSnapshot：活跃 Y.Doc 返回状态向量版本，行变化/删除后版本与内容同步', () => {
  const docName = collectShardDocName('ACT234', 0)
  const doc = new Y.Doc()
  appendRowToDoc(doc, row('r1', 10, '张三', { c1: '张三', c2: 3 }))

  const first = readCollectRowsSnapshot(docName, doc)
  assert.match(first.version, /^sv:/)
  assert.deepEqual(first.rows, [row('r1', 10, '张三', { c1: '张三', c2: 3 })])
  assert.deepEqual(first.rows, readCollectRows(docName, doc), '保留旧读取接口一致性')
  const stable = readCollectRowsSnapshot(docName, doc)
  assert.equal(stable.version, first.version, '无变更时版本稳定')
  assert.equal(stable.rows, first.rows, '状态向量未变时复用缓存行，不重复解析 Y.Array')

  const map = doc.getArray('rows').get(0) as InstanceType<typeof Y.Map>
  map.set('c2', 9)
  const second = readCollectRowsSnapshot(docName, doc)
  assert.notEqual(second.version, first.version)
  assert.equal(second.rows[0]!.cells['c2'], 9)

  map.delete('c2')
  const cleared = readCollectRowsSnapshot(docName, doc)
  assert.notEqual(cleared.version, second.version)
  assert.deepEqual(cleared.rows[0]!.cells, { c1: '张三' })

  map.set('_deleted', true)
  const third = readCollectRowsSnapshot(docName, doc)
  assert.notEqual(third.version, cleared.version)
  assert.deepEqual(third.rows, [])

  appendRowToDoc(doc, row('r2', 11, '', { c1: '李四' }))
  const fourth = readCollectRowsSnapshot(docName, doc)
  assert.equal(fourth.rows.length, 1)
  assert.equal(fourth.rows[0]!.id, 'r2')
  assert.equal(readCollectRows(docName, doc).length, 1)
})

test('readCollectRowsSnapshot：磁盘 .ydoc 缺失安全返回 missing，stat 不变复用缓存，变更与损坏处理', () => {
  const docName = collectShardDocName('DSK234', 0)
  const file = join(SNAPSHOT_DIR, `${encodeURIComponent(docName)}.ydoc`)

  const missing = readCollectRowsSnapshot(docName)
  assert.deepEqual(missing, { rows: [], version: 'missing' })

  const doc = new Y.Doc()
  appendRowToDoc(doc, row('r1', 20, '甲', { c1: '甲', c2: 1 }))
  writeFileSync(file, Y.encodeStateAsUpdate(doc))
  const stat = statSync(file)
  const expectedVersion = `${stat.mtimeMs}:${stat.size}`

  const first = readCollectRowsSnapshot(docName)
  assert.equal(first.version, expectedVersion)
  assert.deepEqual(first.rows, [row('r1', 20, '甲', { c1: '甲', c2: 1 })])

  // 文件 stat 未变时命中缓存，直接复用同一 rows 数组引用，不重复读盘/解析
  const second = readCollectRowsSnapshot(docName)
  assert.equal(second.version, expectedVersion)
  assert.equal(second.rows, first.rows)

  appendRowToDoc(doc, row('r2', 21, '乙', { c1: '乙', c2: 2 }))
  writeFileSync(file, Y.encodeStateAsUpdate(doc))
  const changed = readCollectRowsSnapshot(docName)
  assert.notEqual(changed.version, first.version)
  assert.equal(changed.rows.length, 2)
  assert.notEqual(changed.rows, first.rows)

  // 损坏文件：告警并返回安全空快照，版本带 error: 前缀（服务层不缓存）
  writeFileSync(file, Buffer.from([0xff, 0xff, 0xff, 0xff, 0x00]))
  const corrupted = readCollectRowsSnapshot(docName)
  assert.deepEqual(corrupted.rows, [])
  assert.match(corrupted.version, /^error:/)

  unlinkSync(file)
  assert.deepEqual(readCollectRowsSnapshot(docName), { rows: [], version: 'missing' })
})

test('行快照源缓存：版本未变复用分片行/统计，变化分片重算，汇总/导出与全量扫描一致', async () => {
  const service = new CollectService({ now: () => 7000 })
  const form = service.create(INPUT, OWNER_HASH)
  const id = form.id
  service.allocateNextShard(id, 0)
  const doc0 = collectShardDocName(id, 0)
  const doc1 = collectShardDocName(id, 1)

  const rows0a: CollectRowData[] = [
    row('r1', 1, '张三', { c1: '张三', c2: 0.1, c3: '现场', c4: '2026-12-17T09:30' }),
    row('r2', 2, '李四', { c1: '李四', c2: 0.2, c3: '线上', c4: '2026-12-17T08:00' }),
    row('r3', 3, '', { c1: '   ', c2: null, c3: '未知', c4: 'bad' }),
  ]
  const rows1a: CollectRowData[] = [
    row('r4', 4, '张三', { c1: '王五', c2: 0.3, c3: '现场' }),
  ]
  const rowsByDoc = new Map<string, CollectRowData[]>([[doc0, rows0a], [doc1, rows1a]])
  const versions = new Map<string, string>([[doc0, 'v1'], [doc1, 'v1']])
  let calls = 0
  service.setRowSourceSnapshot((docName) => {
    calls += 1
    return { rows: rowsByDoc.get(docName) ?? [], version: versions.get(docName) ?? 'v1' }
  })

  const first = service.summary(id)!
  assert.deepEqual(stripGenerated(first), expectedSummary(id, form.columns, [rows0a, rows1a]))
  assert.equal(calls, 2, '每个分片各取一次快照')
  assert.deepEqual(service.shards(id)!.shards.map((shard) => shard.rows), [3, 1])
  assert.equal(calls, 4)

  // 相同版本下即使源返回全新的行对象，缓存仍复用第一次的行（不重新汇总）
  const rows0b = rows0a.map((item) => ({ ...item, cells: { ...item.cells } }))
  rowsByDoc.set(doc0, rows0b)
  const cachedExport = service.exportData(id)!
  assert.equal(calls, 6)
  assert.equal(cachedExport.rows[0], rows0a[0], '版本未变复用缓存行')
  assert.notEqual(cachedExport.rows[0], rows0b[0])
  assert.deepEqual(stripGenerated(cachedExport.summary), expectedSummary(id, form.columns, [rows0a, rows1a]))
  const second = service.summary(id)!
  assert.deepEqual(stripGenerated(second), expectedSummary(id, form.columns, [rows0a, rows1a]))
  assert.equal(calls, 8)

  // 只让分片 1 版本变化并更新内容：分片 0 继续复用缓存行，分片 1 重算
  const rows1b: CollectRowData[] = [
    row('r4', 4, '张三', { c1: '王五', c2: 0.7, c3: '线上', c4: '2026-12-17T10:00' }),
    row('r5', 5, '李四', { c1: '赵六', c2: 0.4, c3: '现场' }),
  ]
  rowsByDoc.set(doc1, rows1b)
  versions.set(doc1, 'v2')
  const third = service.summary(id)!
  assert.deepEqual(stripGenerated(third), expectedSummary(id, form.columns, [rows0a, rows1b]))
  assert.equal(calls, 10)
  const exportThird = service.exportData(id)!
  assert.equal(calls, 12)
  assert.equal(exportThird.rows[0], rows0a[0], '未变化分片仍复用缓存行')
  assert.equal(exportThird.rows[3], rows1b[0], '变化分片使用新行')
  assert.deepEqual(exportThird.summary, third)
  assert.deepEqual(exportThird.rows, [...rows0a, ...rows1b])

  // rotateOwnerHash 不影响行缓存
  const rows0c = rows0a.map((item) => ({ ...item, cells: { ...item.cells } }))
  const rows1c = rows1b.map((item) => ({ ...item, cells: { ...item.cells } }))
  rowsByDoc.set(doc0, rows0c)
  rowsByDoc.set(doc1, rows1c)
  await service.rotateOwnerHash(id, NEW_HASH)
  assert.equal(await service.verifyOwner(id, NEW_TOKEN), true)
  assert.equal(await service.verifyOwner(id, OWNER_TOKEN), false)
  const afterRotate = service.exportData(id)!
  assert.equal(calls, 14)
  assert.equal(afterRotate.rows[0], rows0a[0], 'rotateOwnerHash 不应清空行缓存')
  assert.equal(afterRotate.rows[3], rows1b[0])

  // 表单设置（标题）变化清空缓存；相同版本的新行对象被采用
  const rows0d = rows0a.map((item) => ({ ...item, cells: { ...item.cells } }))
  const rows1d = rows1b.map((item) => ({ ...item, cells: { ...item.cells } }))
  rowsByDoc.set(doc0, rows0d)
  rowsByDoc.set(doc1, rows1d)
  await service.updateSettings(id, { title: '报名表（改）' })
  const afterSettings = service.exportData(id)!
  assert.equal(calls, 16)
  assert.equal(afterSettings.rows[0], rows0d[0])
  assert.equal(afterSettings.rows[3], rows1d[0])
  assert.equal(afterSettings.form.title, '报名表（改）')

  // 列定义变化清空缓存，旧行数据仍按列 ID 对应且汇总使用新标题
  const rows0e = rows0a.map((item) => ({ ...item, cells: { ...item.cells } }))
  const rows1e = rows1b.map((item) => ({ ...item, cells: { ...item.cells } }))
  rowsByDoc.set(doc0, rows0e)
  rowsByDoc.set(doc1, rows1e)
  const current = service.get(id)!
  await service.updateColumns(id, {
    columns: current.columns.map((column) => ({
      id: column.id,
      label: column.id === 'c1' ? '姓名（改）' : column.label,
    })),
  })
  const afterColumns = service.exportData(id)!
  assert.equal(calls, 18)
  assert.equal(afterColumns.rows[0], rows0e[0])
  assert.equal(afterColumns.rows[3], rows1e[0])
  assert.equal(afterColumns.summary.columns[0]!.label, '姓名（改）')
  assert.deepEqual(
    stripGenerated(afterColumns.summary),
    expectedSummary(id, service.get(id)!.columns, [rows0e, rows1e]),
  )
})

test('大表重复汇总与导出互相隔离，时间戳更新，分片故障恢复后不会复用降级数据', () => {
  let now = 1000
  const service = new CollectService({ now: () => now })
  const { id } = service.create(INPUT, OWNER_HASH)
  const rows = Array.from({ length: 5000 }, (_, i) => row(String(i), i, '甲', { c2: i, c3: '现场' }))
  let failed = false
  service.setRowSourceSnapshot(() => failed ? { version: 'error:read', rows: [] } : { version: 'v1', rows })
  const first = service.summary(id)!
  assert.equal(first.columns[1]!.sum, 12497500)
  first.columns[2]!.counts!['现场'] = 0
  first.shards[0]!.rows = 0
  now = 2000
  const second = service.exportData(id)!.summary
  assert.equal(second.generatedAt, now)
  assert.equal(second.columns[2]!.counts!['现场'], 5000)
  assert.equal(second.shards[0]!.rows, 5000)
  failed = true
  assert.equal(service.summary(id)!.totalRows, 0)
  failed = false
  assert.equal(service.summary(id)!.totalRows, 5000)
})

test('行快照源容错：抛错/非法形状/error: 版本安全降级且不缓存失败结果，恢复后重算', () => {
  const service = new CollectService({ now: () => 8000 })
  const form = service.create(INPUT, OWNER_HASH)
  type Mode = 'throw' | 'invalid' | 'error-version' | 'ok' | 'missing'
  let mode: Mode = 'throw'
  let rows: CollectRowData[] = []
  let calls = 0
  service.setRowSourceSnapshot(() => {
    calls += 1
    if (mode === 'throw') throw new Error('source down')
    if (mode === 'invalid') return undefined as unknown as { rows: CollectRowData[]; version: string }
    if (mode === 'error-version') return { rows, version: 'error:disk:1' }
    if (mode === 'missing') return { rows: [], version: 'missing' }
    return { rows, version: 'v1' }
  })

  const thrown = service.summary(form.id)!
  assert.equal(calls, 1)
  assert.equal(thrown.totalRows, 0)
  assert.equal(thrown.authors, 0)
  assert.equal(thrown.columns.every((column) => column.filled === 0), true)
  assert.throws(() => service.exportData(form.id), CollectPersistenceError)

  // 恢复正常后立即可用，说明抛错结果未被缓存
  mode = 'ok'
  rows = [row('r1', 1, '甲', { c1: '甲', c2: 2 })]
  const ok = service.summary(form.id)!
  assert.equal(ok.totalRows, 1)
  assert.equal(ok.columns[1]!.sum, 2)
  assert.equal(service.exportData(form.id)!.rows[0]!.id, 'r1')

  // error: 版本即使有条目也会重算，不缓存失败结果
  mode = 'error-version'
  rows = [row('bad', 1, '坏', { c1: '坏', c2: 1 })]
  const errFirst = service.summary(form.id)!
  assert.equal(errFirst.totalRows, 1)
  assert.equal(errFirst.columns[1]!.sum, 1)
  assert.throws(() => service.exportData(form.id), CollectPersistenceError)
  rows = [row('bad', 1, '坏', { c1: '坏', c2: 5 })]
  const errSecond = service.summary(form.id)!
  assert.equal(errSecond.totalRows, 1)
  assert.equal(errSecond.columns[1]!.sum, 5, 'error: 版本未被缓存，同版本变化仍重算')

  // 非法形状（null/缺字段）安全为空
  mode = 'invalid'
  const invalid = service.summary(form.id)!
  assert.equal(invalid.totalRows, 0)
  assert.equal(invalid.columns.every((column) => column.filled === 0), true)
  assert.throws(() => service.exportData(form.id), CollectPersistenceError)

  // missing 版本可安全缓存空行；恢复 v1 后重新取到有效行
  mode = 'missing'
  assert.equal(service.summary(form.id)!.totalRows, 0)
  mode = 'ok'
  rows = [row('r2', 2, '乙', { c1: '乙', c2: 4 })]
  const recovered = service.summary(form.id)!
  assert.equal(recovered.totalRows, 1)
  assert.equal(recovered.columns[1]!.sum, 4)
  const data = service.exportData(form.id)!
  assert.equal(data.rows[0]!.id, 'r2')
  assert.equal(data.summary.totalRows, 1)
})

test('兼容旧 setRowSource：无快照版本时汇总/导出/分片统计与全量扫描一致', () => {
  const service = new CollectService({ now: () => 9000 })
  const form = service.create(INPUT, OWNER_HASH)
  service.allocateNextShard(form.id, 0)
  const doc0 = collectShardDocName(form.id, 0)
  const doc1 = collectShardDocName(form.id, 1)
  const rows0 = [
    row('r1', 1, '甲', { c1: '甲', c2: 1, c3: '现场' }),
    row('r2', 2, '乙', { c1: '乙', c2: 2, c3: '线上' }),
  ]
  const rows1 = [row('r3', 3, '甲', { c1: '丙', c2: 3, c3: '现场' })]
  const rowsByDoc = new Map<string, CollectRowData[]>([[doc0, rows0], [doc1, rows1]])
  service.setRowSource((docName) => rowsByDoc.get(docName) ?? [])

  const summary = service.summary(form.id)!
  assert.deepEqual(stripGenerated(summary), expectedSummary(form.id, form.columns, [rows0, rows1]))
  const exported = service.exportData(form.id)!
  assert.deepEqual(exported.rows, [...rows0, ...rows1])
  assert.deepEqual(stripGenerated(exported.summary), expectedSummary(form.id, form.columns, [rows0, rows1]))
  assert.deepEqual(service.shards(form.id)!.shards.map((shard) => shard.rows), [2, 1])
  service.setRowSource(() => { throw new Error('disk down') })
  assert.throws(() => service.exportData(form.id), CollectPersistenceError, '旧行源读取失败也必须取消导出')
})

test('共享收集表常量与校验：状态守卫、截止时间规范化、幂等令牌格式、默认总行数上限', () => {
  assert.deepEqual(
    ['open', 'closed', 'archived'].map((value) => isCollectFormStatus(value)),
    [true, true, true],
  )
  assert.equal(isCollectFormStatus('paused'), false)
  assert.equal(isCollectFormStatus(null), false)
  assert.deepEqual(normalizeCollectDeadlineAt(null), { ok: true, value: null })
  assert.deepEqual(normalizeCollectDeadlineAt(undefined), { ok: true, value: null })
  assert.deepEqual(normalizeCollectDeadlineAt(12345.9), { ok: true, value: 12345 })
  assert.deepEqual(normalizeCollectDeadlineAt(COLLECT_MAX_DEADLINE_MS), { ok: true, value: COLLECT_MAX_DEADLINE_MS })
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, COLLECT_MAX_DEADLINE_MS + 1, '123']) {
    assert.equal(normalizeCollectDeadlineAt(bad).ok, false, `应拒绝 ${String(bad)}`)
  }
  assert.equal(COLLECT_DEFAULT_MAX_TOTAL_ROWS, 20000)
  assert.equal(COLLECT_CLIENT_TOKEN_MIN_LENGTH, 8)
  assert.equal(COLLECT_CLIENT_TOKEN_MAX_LENGTH, 64)
  for (const good of ['abcdefgh', 'A_b-C9xyz', 'a'.repeat(64)]) {
    assert.equal(isValidCollectClientToken(good), true, `应接受 ${good}`)
  }
  for (const bad of ['short', 'a'.repeat(65), 'has space', 'bad/token', 'bad.token', '', null, 12345678]) {
    assert.equal(isValidCollectClientToken(bad), false, `应拒绝 ${String(bad)}`)
  }

  const service = new CollectService({ now: () => 1000 })
  const form = service.create(INPUT, OWNER_HASH)
  assert.equal(form.status, 'open')
  assert.equal(form.deadlineAt, null)
  const publicForm = service.publicForm(form.id)!
  assert.deepEqual(Object.keys(publicForm).sort(), ['columns', 'deadlineAt', 'id', 'status', 'title'])
  assert.equal(publicForm.status, 'open')
  assert.equal(publicForm.deadlineAt, null)
  assert.equal('shardCount' in publicForm, false)
  assert.equal('createdAt' in publicForm, false)
})

test('持久化兼容：旧版 v1/v2 缺少 status/deadlineAt 默认开放无截止；显式字段恢复；非法字段拒绝', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-hard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'forms.json')
  writeFileSync(file, JSON.stringify({
    version: 2,
    forms: [
      {
        id: 'ABC234', title: '缺少新字段', createdAt: 10, updatedAt: 11, shardCount: 1,
        ownerHash: OWNER_HASH,
        columns: [{ id: 'c1', label: '姓名', type: 'text' }],
      },
      {
        id: 'DEF567', title: '已设置字段', createdAt: 20, updatedAt: 21, shardCount: 2,
        ownerHash: OWNER_HASH,
        columns: [{ id: 'c1', label: '姓名', type: 'text' }],
        status: 'closed', deadlineAt: 12345.9,
      },
    ],
  }))
  const restored = new CollectService({ file })
  const missing = restored.get('ABC234')!
  assert.equal(missing.status, 'open')
  assert.equal(missing.deadlineAt, null)
  assert.equal(restored.publicForm('ABC234')!.status, 'open')
  const explicit = restored.get('DEF567')!
  assert.equal(explicit.status, 'closed')
  assert.equal(explicit.deadlineAt, 12345)
  assert.equal(restored.publicForm('DEF567')!.deadlineAt, 12345)

  // v1 无 ownerHash 也允许缺省；轮换凭证后升级为可公开/可协同
  const legacyFile = join(dir, 'legacy.json')
  writeFileSync(legacyFile, JSON.stringify({
    version: 1,
    forms: [{
      id: 'GHK789', title: '旧表', createdAt: 30, updatedAt: 31, shardCount: 1,
      columns: [{ id: 'c1', label: '姓名', type: 'text' }],
    }],
  }))
  const legacy = new CollectService({ file: legacyFile })
  assert.equal(legacy.get('GHK789')!.status, 'open')
  assert.equal(legacy.get('GHK789')!.deadlineAt, null)
  assert.equal(legacy.publicForm('GHK789'), null)
  await legacy.rotateOwnerHash('GHK789', NEW_HASH)
  assert.equal(await legacy.verifyOwner('GHK789', NEW_TOKEN), true)
  assert.equal(legacy.publicForm('GHK789')!.status, 'open')
  assert.equal(legacy.hasDocument(collectShardDocName('GHK789', 0)), true)
  const reloaded = new CollectService({ file: legacyFile })
  assert.equal(await reloaded.verifyOwner('GHK789', NEW_TOKEN), true)

  // 非法的持久化状态/截止时间不能被静默当作默认值
  for (const badForm of [
    { id: 'JKM234', title: '坏状态', createdAt: 1, updatedAt: 1, shardCount: 1, ownerHash: OWNER_HASH, columns: [{ id: 'c1', label: 'A', type: 'text' }], status: 'paused' },
    { id: 'JKM234', title: '坏截止', createdAt: 1, updatedAt: 1, shardCount: 1, ownerHash: OWNER_HASH, columns: [{ id: 'c1', label: 'A', type: 'text' }], deadlineAt: 0 },
  ]) {
    const badFile = join(dir, `bad-${Math.random().toString(36).slice(2)}.json`)
    writeFileSync(badFile, JSON.stringify({ version: 2, forms: [badForm] }))
    assert.throws(() => new CollectService({ file: badFile }), CollectPersistenceError)
  }
})

test('submitResponse：关闭/归档/截止后拒绝且不写行，错误原因与文案可区分，重新开放可恢复', async () => {
  let now = 1000
  const service = new CollectService({ now: () => now })
  const form = service.create(INPUT, OWNER_HASH)
  const writes: CollectRowData[] = []
  service.setRowWriter(async (_docName, item) => { writes.push(item) })
  const input = { answers: { c1: '张三' } }

  await service.updateSettings(form.id, { status: 'closed' })
  await assert.rejects(service.submitResponse(form.id, input), (error: unknown) => {
    assert.ok(error instanceof CollectClosedError)
    assert.equal(error.reason, 'closed')
    assert.match(error.message, /已关闭/)
    return true
  })
  assert.equal(writes.length, 0)

  await service.updateSettings(form.id, { status: 'open' })
  const reopened = await service.submitResponse(form.id, input)
  assert.equal(reopened.ok, true)
  assert.equal(writes.length, 1)

  await service.updateSettings(form.id, { status: 'archived' })
  await assert.rejects(service.submitResponse(form.id, input), (error: unknown) => {
    assert.ok(error instanceof CollectClosedError)
    assert.equal(error.reason, 'archived')
    assert.match(error.message, /已归档/)
    return true
  })
  assert.equal(writes.length, 1)

  const deadlineForm = service.create(INPUT, OWNER_HASH)
  await service.updateSettings(deadlineForm.id, { deadlineAt: 5000 })
  now = 4999
  const before = await service.submitResponse(deadlineForm.id, input)
  assert.equal(before.ok, true)
  assert.equal(writes.length, 2)
  now = 5000
  const atDeadline = await service.submitResponse(deadlineForm.id, input).then(
    () => null,
    (error: unknown) => error,
  )
  assert.ok(atDeadline instanceof CollectClosedError)
  assert.equal(atDeadline.reason, 'deadline')
  assert.match(atDeadline.message, /截止/)
  assert.notEqual(atDeadline.message, '收集表已关闭，不再接受新的填写')
  assert.equal(writes.length, 2, '截止后不写行')

  // 清除截止后恢复可提交
  await service.updateSettings(deadlineForm.id, { deadlineAt: null })
  const afterClear = await service.submitResponse(deadlineForm.id, input)
  assert.equal(afterClear.ok, true)
  assert.equal(writes.length, 3)
  const original = service.get(form.id)!
  assert.equal(original.status, 'archived')
  assert.equal(original.shardCount, 1)
})

test('submitResponse：强制总行数上限 maxTotalRows 并沿用 CollectLimitError', async () => {
  const service = new CollectService({ now: () => 1000, maxTotalRows: 2 })
  const form = service.create(INPUT, OWNER_HASH)
  const writes: CollectRowData[] = []
  service.setRowSource((docName) => {
    const rows: CollectRowData[] = []
    for (const item of writes) {
      if (collectShardDocName(form.id, 0) === docName) rows.push(item)
    }
    return rows
  })
  service.setRowWriter(async (_docName, item) => { writes.push(item) })
  const input = { answers: { c1: '张三' } }

  await service.submitResponse(form.id, input)
  await service.submitResponse(form.id, input)
  await assert.rejects(service.submitResponse(form.id, input), (error: unknown) => {
    assert.ok(error instanceof CollectLimitError)
    assert.match(error.message, /上限/)
    return true
  })
  assert.equal(writes.length, 2)
  assert.equal(service.summary(form.id)!.totalRows, 2)
})

test('updateSettings：标题/状态/截止校验与持久化，archived 终态限制，返回副本', async () => {
  let now = 1000
  const service = new CollectService({ now: () => now })
  const form = service.create(INPUT, OWNER_HASH)
  await assert.rejects(service.updateSettings(form.id, {}), CollectValidationError)
  await assert.rejects(service.updateSettings(form.id, null), CollectValidationError)
  await assert.rejects(service.updateSettings(form.id, { title: '   ' }), CollectValidationError)
  await assert.rejects(service.updateSettings(form.id, { title: 'x'.repeat(81) }), CollectValidationError)
  await assert.rejects(service.updateSettings(form.id, { title: 123 }), CollectValidationError)
  await assert.rejects(service.updateSettings(form.id, { status: 'paused' }), CollectValidationError)
  for (const badDeadline of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5000']) {
    await assert.rejects(service.updateSettings(form.id, { deadlineAt: badDeadline }), CollectValidationError)
  }
  await assert.rejects(service.updateSettings('ZZZZZZ', { title: '不存在' }), CollectNotFoundError)
  assert.equal(service.get(form.id)!.updatedAt, 1000)

  now = 1500
  const updated = await service.updateSettings(form.id, {
    title: '  新标题  ', status: 'closed', deadlineAt: 5000.9,
  })
  assert.equal(updated.title, '新标题')
  assert.equal(updated.status, 'closed')
  assert.equal(updated.deadlineAt, 5000)
  assert.equal(updated.updatedAt, 1500)

  // 返回副本不影响服务端记录
  updated.columns[0]!.label = '污染'
  updated.title = '污染'
  assert.equal(service.get(form.id)!.title, '新标题')
  assert.equal(service.get(form.id)!.columns[0]!.label, '姓名')

  now = 1600
  const reopened = await service.updateSettings(form.id, { status: 'open', deadlineAt: null })
  assert.equal(reopened.status, 'open')
  assert.equal(reopened.deadlineAt, null)
  assert.equal(reopened.updatedAt, 1600)
  assert.equal(reopened.title, '新标题')

  now = 1700
  const archived = await service.updateSettings(form.id, { status: 'archived', deadlineAt: 9000 })
  assert.equal(archived.status, 'archived')
  assert.equal(archived.deadlineAt, 9000)
  assert.equal(archived.updatedAt, 1700)

  for (const input of [
    { status: 'open' }, { status: 'closed' }, { status: 'open', title: '顺便改名' },
    { deadlineAt: 9500 }, { deadlineAt: null }, { title: '改标题', deadlineAt: 9001 },
  ]) {
    await assert.rejects(service.updateSettings(form.id, input), CollectValidationError)
  }
  assert.equal(service.get(form.id)!.title, '新标题')
  assert.equal(service.get(form.id)!.status, 'archived')
  assert.equal(service.get(form.id)!.deadlineAt, 9000)
  assert.equal(service.get(form.id)!.updatedAt, 1700)

  // archived 仍允许改标题/保持 archived 与相同截止时间
  now = 1800
  const renamed = await service.updateSettings(form.id, { title: '归档后改名' })
  assert.equal(renamed.title, '归档后改名')
  assert.equal(renamed.status, 'archived')
  assert.equal(renamed.updatedAt, 1800)
  now = 1900
  const stillArchived = await service.updateSettings(form.id, { status: 'archived', deadlineAt: 9000 })
  assert.equal(stillArchived.status, 'archived')
  assert.equal(stillArchived.deadlineAt, 9000)
  assert.equal(stillArchived.updatedAt, 1900)
})

test('updateColumns：已有列保留 ID/类型，可改标题必填、追加选项与追加新列，拒绝删列/改类型/删选项/越界', async () => {
  let now = 2000
  const service = new CollectService({ now: () => now })
  const form = service.create(INPUT, OWNER_HASH)
  const id = form.id

  await assert.rejects(service.updateColumns(id, null), CollectValidationError)
  await assert.rejects(service.updateColumns(id, { columns: 'x' }), CollectValidationError)
  await assert.rejects(service.updateColumns(id, { columns: [] }), CollectValidationError)
  await assert.rejects(service.updateColumns('ZZZZZZ', { columns: INPUT.columns }), CollectNotFoundError)

  const baseline = service.get(id)!
  const currentColumns = baseline.columns
  const rejectCases: unknown[] = [
    { columns: currentColumns.slice(0, 3) },
    { columns: [{ label: 'X', type: 'text' }, ...currentColumns.slice(1)] },
    { columns: [currentColumns[1], currentColumns[0], currentColumns[2], currentColumns[3]] },
    { columns: currentColumns.map((column) => column.id === 'c2' ? { ...column, type: 'text' } : column) },
    { columns: currentColumns.map((column) => column.id === 'c1' ? { id: 'c1', label: '', type: 'text' } : column) },
    { columns: currentColumns.map((column) => column.id === 'c1' ? { ...column, required: 'yes' } : column) },
    { columns: currentColumns.map((column) => column.id === 'c3' ? { ...column, options: ['现场'] } : column) },
    { columns: currentColumns.map((column) => column.id === 'c3' ? { ...column, options: ['现场', '线上改'] } : column) },
    { columns: [...currentColumns, { label: '无选项', type: 'select' }] },
    { columns: [...currentColumns, { id: 'c9', label: '偷带 ID', type: 'text' }] },
  ]
  for (const input of rejectCases) {
    await assert.rejects(service.updateColumns(id, input), CollectValidationError)
  }
  assert.deepEqual(service.get(id)!.columns, baseline.columns)
  assert.equal(service.get(id)!.updatedAt, 2000)

  now = 2100
  const updated = await service.updateColumns(id, {
    columns: [
      { id: 'c1', label: ' 称呼 ', required: false },
      { id: 'c2', label: '人数', type: 'number', required: true },
      { id: 'c3', options: ['现场', '线上', '待定'] },
      { id: 'c4', label: '到场时间' },
      { label: ' 备注 ', type: 'text' },
      { label: '新选项', type: 'select', options: ['甲', '乙'], required: true },
    ],
  })
  assert.deepEqual(updated.columns.map((column) => column.id), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6'])
  assert.deepEqual(updated.columns.map((column) => column.type), ['text', 'number', 'select', 'time', 'text', 'select'])
  assert.deepEqual(updated.columns.map((column) => column.label), ['称呼', '人数', '方式', '到场时间', '备注', '新选项'])
  assert.equal(updated.columns[0]!.required, undefined)
  assert.equal(updated.columns[1]!.required, true)
  assert.equal(updated.columns[2]!.required, undefined)
  assert.deepEqual(updated.columns[2]!.options, ['现场', '线上', '待定'])
  assert.deepEqual(updated.columns[5]!.options, ['甲', '乙'])
  assert.equal(updated.columns[5]!.required, true)
  assert.equal(updated.updatedAt, 2100)

  // 返回副本：修改不污染服务端
  updated.columns[2]!.options!.push('污染')
  assert.deepEqual(service.get(id)!.columns[2]!.options, ['现场', '线上', '待定'])

  // 省略 type/options/required 时沿用已有值；只改标题不影响选项 superset 检查
  now = 2200
  const renamed = await service.updateColumns(id, {
    columns: service.get(id)!.columns.map((column) => ({
      id: column.id, label: column.id === 'c3' ? '参与方式' : column.label,
    })),
  })
  assert.equal(renamed.columns[2]!.label, '参与方式')
  assert.deepEqual(renamed.columns[2]!.options, ['现场', '线上', '待定'])
  assert.equal(renamed.columns[1]!.required, true)
  assert.equal(renamed.updatedAt, 2200)

  // 列数量上限：20 列可追加成功（c1..c20），第 21 列拒绝且不修改
  const boundary = new CollectService({ now: () => 2300 })
  const oneColumn = boundary.create({ title: '列上限', columns: [{ label: 'A', type: 'text' }] }, OWNER_HASH)
  const fillers = Array.from({ length: COLLECT_MAX_COLUMNS - 1 }, (_, index) => ({
    label: `列 ${index + 2}`, type: 'text', required: false,
  }))
  const twenty = await boundary.updateColumns(oneColumn.id, {
    columns: [{ id: 'c1', label: 'A' }, ...fillers],
  })
  assert.equal(twenty.columns.length, COLLECT_MAX_COLUMNS)
  assert.equal(twenty.columns[COLLECT_MAX_COLUMNS - 1]!.id, `c${COLLECT_MAX_COLUMNS}`)
  await assert.rejects(boundary.updateColumns(oneColumn.id, {
    columns: [...twenty.columns, { label: '溢出列', type: 'text' }],
  }), CollectValidationError)
  assert.equal(boundary.get(oneColumn.id)!.columns.length, COLLECT_MAX_COLUMNS)
  assert.equal(boundary.get(oneColumn.id)!.updatedAt, 2300)
})

test('持久化失败回滚：updateSettings/updateColumns/rotateOwnerHash 不留下半修改状态', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-rollback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'forms.json')
  let now = 3000
  const service = new CollectService({ file, now: () => now })
  const form = service.create(INPUT, OWNER_HASH)
  const original = service.get(form.id)!
  const backup = join(dir, 'forms.backup.json')
  renameSync(file, backup)
  mkdirSync(file)
  mkdirSync(formsWalPathFor(file))

  now = 3500
  await assert.rejects(service.updateSettings(form.id, { title: '失败改名', status: 'closed' }), CollectPersistenceError)
  assert.equal(service.get(form.id)!.title, original.title)
  assert.equal(service.get(form.id)!.status, original.status)
  assert.equal(service.get(form.id)!.deadlineAt, original.deadlineAt)
  assert.equal(service.get(form.id)!.updatedAt, original.updatedAt)

  await assert.rejects(service.updateColumns(form.id, {
    columns: [...original.columns, { label: '新列', type: 'text' }],
  }), CollectPersistenceError)
  assert.deepEqual(service.get(form.id)!.columns, original.columns)
  assert.equal(service.get(form.id)!.updatedAt, original.updatedAt)

  await assert.rejects(service.rotateOwnerHash(form.id, NEW_HASH), CollectPersistenceError)
  assert.equal(await service.verifyOwner(form.id, OWNER_TOKEN), true)
  assert.equal(await service.verifyOwner(form.id, NEW_TOKEN), false)

  // 恢复磁盘后可正常持久化并被重启实例读回
  rmSync(formsWalPathFor(file), { recursive: true, force: true })
  rmSync(file, { recursive: true, force: true })
  renameSync(backup, file)
  now = 3600
  await service.updateSettings(form.id, { status: 'closed', deadlineAt: 7000, title: '成功改名' })
  await service.updateColumns(form.id, {
    columns: [...original.columns, { label: '追加列', type: 'number' }],
  })
  await service.rotateOwnerHash(form.id, NEW_HASH)
  const reloaded = new CollectService({ file, now: () => 4000 })
  const restored = reloaded.get(form.id)!
  assert.equal(restored.title, '成功改名')
  assert.equal(restored.status, 'closed')
  assert.equal(restored.deadlineAt, 7000)
  assert.equal(restored.columns.length, 5)
  assert.equal(restored.columns[4]!.id, 'c5')
  assert.equal(await reloaded.verifyOwner(form.id, NEW_TOKEN), true)
  assert.equal(await reloaded.verifyOwner(form.id, OWNER_TOKEN), false)
})

test('行修改注入：updateResponse 部分列更新与 deleteResponse，校验/未就绪/不存在，缓存失效', async () => {
  let now = 5000
  const service = new CollectService({ now: () => now })
  const form = service.create(INPUT, OWNER_HASH)
  const id = form.id
  service.allocateNextShard(id, 0)
  const doc0 = collectShardDocName(id, 0)
  const doc1 = collectShardDocName(id, 1)
  const rowsByDoc = new Map<string, CollectRowData[]>([
    [doc0, [
      row('r1', 1, '张三', { c1: '张三', c2: 1, c3: '现场', c4: '2026-12-17T09:30' }),
      row('r2', 2, '李四', { c1: '李四', c2: 2, c3: '线上' }),
    ]],
    [doc1, [row('r3', 3, '王五', { c1: '王五', c2: 3, c3: '现场' })]],
  ])
  service.setRowSourceSnapshot((docName) => ({
    rows: rowsByDoc.get(docName) ?? [],
    version: 'v1',
  }))

  // 未注入 mutator：明确持久化通道未就绪
  await assert.rejects(service.updateResponse(id, 'r1', { answers: { c2: '9' } }), CollectPersistenceError)
  await assert.rejects(service.deleteResponse(id, 'r1'), CollectPersistenceError)
  await assert.rejects(service.updateResponse('ZZZZZZ', 'r1', { answers: {} }), CollectNotFoundError)
  await assert.rejects(service.deleteResponse('ZZZZZZ', 'r1'), CollectNotFoundError)

  const active = service.exportData(id)!
  assert.equal(active.rows[0]!.cells['c2'], 1)

  const calls: Array<{ docName: string; rowId: string; op: CollectRowMutation }> = []
  let forceNotFound = false
  service.setRowMutator(async (docName, rowId, op) => {
    calls.push({ docName, rowId, op })
    if (forceNotFound) return 'not-found'
    const list = rowsByDoc.get(docName) ?? []
    const index = list.findIndex((item) => item.id === rowId)
    if (index < 0) return 'not-found'
    if (op.type === 'delete') {
      rowsByDoc.set(docName, list.filter((item) => item.id !== rowId))
      return 'ok'
    }
    const target = list[index]!
    const cells = { ...target.cells }
    for (const [key, value] of Object.entries(op.cells)) {
      if (value === null) delete cells[key]
      else cells[key] = value
    }
    const next = list.slice()
    next[index] = { ...target, cells }
    rowsByDoc.set(docName, next)
    return 'ok'
  })

  // 部分列更新：只改 c2，其余列保留；服务端转换数字类型
  const updated = await service.updateResponse(id, 'r1', { answers: { c2: '39' } })
  assert.deepEqual(calls[0], { docName: doc0, rowId: 'r1', op: { type: 'update', cells: { c2: 39 } } })
  assert.equal(updated.ok, true)
  assert.equal(updated.id, 'r1')
  assert.equal(updated.shardIndex, 0)
  assert.equal(updated.row.cells['c1'], '张三')
  assert.equal(updated.row.cells['c2'], 39)
  assert.equal(updated.row.cells['c3'], '现场')
  assert.equal(updated.row.cells['c4'], '2026-12-17T09:30')

  // 成功后缓存失效，下一次导出直接读到新行
  const afterUpdate = service.exportData(id)!
  assert.notEqual(afterUpdate.rows[0], active.rows[0])
  assert.equal(afterUpdate.rows[0]!.cells['c2'], 39)
  assert.equal(afterUpdate.summary.columns[1]!.sum, 39 + 2 + 3)

  // 跨分片定位；空值清除可选列为 null
  const cleared = await service.updateResponse(id, 'r3', { answers: { c2: '' } })
  assert.deepEqual(calls[1], { docName: doc1, rowId: 'r3', op: { type: 'update', cells: { c2: null } } })
  assert.equal(cleared.shardIndex, 1)
  assert.equal(cleared.row.cells['c2'], null)
  assert.equal(cleared.row.cells['c1'], '王五')

  // 校验失败不触发 mutator
  const callCount = calls.length
  for (const badInput of [
    null,
    {},
    { answers: null },
    { answers: { c9: 'x' } },
    { answers: { c1: '' } },
    { answers: { c2: 'abc' } },
    { answers: { c3: '未知选项' } },
    { answers: { c4: 'not-time' } },
    { answers: { c2: 12 } },
  ]) {
    await assert.rejects(service.updateResponse(id, 'r1', badInput), CollectValidationError)
  }
  assert.equal(calls.length, callCount)
  await assert.rejects(service.updateResponse(id, 'missing', { answers: { c2: '1' } }), CollectNotFoundError)
  assert.equal(calls.length, callCount)
  await assert.rejects(service.updateResponse(id, '', { answers: { c2: '1' } }), CollectNotFoundError)
  forceNotFound = true
  await assert.rejects(service.updateResponse(id, 'r1', { answers: { c2: '1' } }), (error: unknown) => {
    assert.ok(error instanceof CollectNotFoundError)
    assert.equal(error.message, '填写记录不存在')
    return true
  })
  forceNotFound = false

  const callsBeforeDelete = calls.length
  const deleted = await service.deleteResponse(id, 'r2')
  assert.deepEqual(deleted, { ok: true, id: 'r2', shardIndex: 0 })
  assert.deepEqual(calls[callsBeforeDelete], { docName: doc0, rowId: 'r2', op: { type: 'delete' } })
  const afterDelete = service.exportData(id)!
  assert.deepEqual(afterDelete.rows.map((item) => item.id), ['r1', 'r3'])
  assert.equal(afterDelete.summary.totalRows, 2)
  await assert.rejects(service.deleteResponse(id, 'r2'), CollectNotFoundError)
  forceNotFound = true
  await assert.rejects(service.deleteResponse(id, 'r1'), CollectNotFoundError)
  forceNotFound = false
  await assert.rejects(service.deleteResponse(id, ''), CollectNotFoundError)
  await assert.rejects(service.updateResponse('ZZZZZZ', '', { answers: {} }), CollectNotFoundError)
  now += 1
})

test('clientToken 幂等提交：重复返回首次结果不重复写行，仅成功记录，TTL 与容量上限生效', async () => {
  let now = 10_000
  const service = new CollectService({ now: () => now })
  const form = service.create(INPUT, OWNER_HASH)
  let writes = 0
  let failNext = false
  service.setRowWriter(async () => {
    writes += 1
    if (failNext) throw new Error('write failed')
  })
  const token = 'idem-token-0001'
  const input = { answers: { c1: '张三' }, author: '张三', clientToken: token }

  // 写入失败不缓存令牌
  failNext = true
  await assert.rejects(service.submitResponse(form.id, input))
  assert.equal(writes, 1)
  failNext = false
  const first = await service.submitResponse(form.id, input)
  assert.equal(writes, 2)
  now = 10_500
  const replay = await service.submitResponse(form.id, {
    answers: { c1: '不同答案' }, author: '别人', clientToken: token,
  })
  assert.deepEqual(replay, first, '同一令牌重放返回首次结果')
  assert.equal(writes, 2, '重放不重复写入')

  // 表单关闭后，已成功令牌的重放仍返回首次结果；新令牌被拒绝
  await service.updateSettings(form.id, { status: 'closed' })
  const replayClosed = await service.submitResponse(form.id, input)
  assert.deepEqual(replayClosed, first)
  assert.equal(writes, 2)
  await assert.rejects(
    service.submitResponse(form.id, { ...input, clientToken: 'idem-token-0002' }),
    (error: unknown) => {
      assert.ok(error instanceof CollectClosedError)
      assert.equal(error.reason, 'closed')
      return true
    },
  )
  assert.equal(writes, 2)

  // 校验非法令牌
  await service.updateSettings(form.id, { status: 'open' })
  for (const badToken of ['short', 'a'.repeat(65), 'bad token', 'bad/token', 'bad.token', 12345678, null]) {
    await assert.rejects(
      service.submitResponse(form.id, { answers: { c1: '张三' }, clientToken: badToken }),
      CollectValidationError,
    )
  }
  assert.equal(writes, 2)
  // 边界长度合法令牌可提交；无令牌每次都是新写入
  const maxToken = 'a'.repeat(64)
  await service.submitResponse(form.id, { answers: { c1: '李四' }, clientToken: maxToken })
  assert.equal(writes, 3)
  await service.submitResponse(form.id, { answers: { c1: '王五' } })
  await service.submitResponse(form.id, { answers: { c1: '王五' } })
  assert.equal(writes, 5)

  // TTL：恰好到期即失效
  const ttlService = new CollectService({ now: () => now })
  const ttlForm = ttlService.create(INPUT, OWNER_HASH)
  let ttlWrites = 0
  ttlService.setRowWriter(async () => { ttlWrites += 1 })
  now = 20_000
  const ttlToken = 'ttl-token-0001'
  const ttlInput = { answers: { c1: '张三' }, clientToken: ttlToken }
  const ttlFirst = await ttlService.submitResponse(ttlForm.id, ttlInput)
  now = 20_000 + COLLECT_SUBMIT_TOKEN_TTL_MS - 1
  assert.deepEqual(await ttlService.submitResponse(ttlForm.id, ttlInput), ttlFirst)
  assert.equal(ttlWrites, 1)
  now = 20_000 + COLLECT_SUBMIT_TOKEN_TTL_MS
  const afterTtl = await ttlService.submitResponse(ttlForm.id, ttlInput)
  assert.equal(ttlWrites, 2, 'TTL 到期后同令牌重新提交会重新写入')
  assert.equal(afterTtl.ok, true)

  // 容量上限：每个表单最多保留 COLLECT_SUBMIT_TOKEN_MAX 个令牌，最旧被淘汰
  const bounded = new CollectService({ now: () => 30_000 })
  const boundedForm = bounded.create(INPUT, OWNER_HASH)
  const otherForm = bounded.create(INPUT, OWNER_HASH)
  let boundedWrites = 0
  let otherWrites = 0
  bounded.setRowWriter(async () => { boundedWrites += 1 })
  const firstToken = 'tok-000000'
  for (let i = 0; i <= COLLECT_SUBMIT_TOKEN_MAX; i++) {
    const tokenValue = `tok-${String(i).padStart(6, '0')}`
    await bounded.submitResponse(boundedForm.id, {
      answers: { c1: '张三' }, clientToken: tokenValue,
    })
  }
  assert.equal(boundedWrites, COLLECT_SUBMIT_TOKEN_MAX + 1)
  // 最新令牌仍命中缓存
  await bounded.submitResponse(boundedForm.id, {
    answers: { c1: '张三' }, clientToken: `tok-${String(COLLECT_SUBMIT_TOKEN_MAX).padStart(6, '0')}`,
  })
  assert.equal(boundedWrites, COLLECT_SUBMIT_TOKEN_MAX + 1)
  // 最旧令牌已被淘汰，重新提交会再次写入
  await bounded.submitResponse(boundedForm.id, {
    answers: { c1: '张三' }, clientToken: firstToken,
  })
  assert.equal(boundedWrites, COLLECT_SUBMIT_TOKEN_MAX + 2)
  // 令牌按表单隔离
  bounded.setRowWriter(async () => { otherWrites += 1 })
  await bounded.submitResponse(otherForm.id, { answers: { c1: '张三' }, clientToken: firstToken })
  assert.equal(otherWrites, 1)
})

test('rotateOwnerHash：校验摘要格式、要求记录存在、轮换后旧凭证失效新凭证生效，失败回滚', async () => {
  const service = new CollectService({ now: () => 1000 })
  const form = service.create(INPUT, OWNER_HASH)
  assert.equal(await service.verifyOwner(form.id, OWNER_TOKEN), true)

  await assert.rejects(service.rotateOwnerHash(form.id, 'not-a-hash'), CollectValidationError)
  await assert.rejects(service.rotateOwnerHash(form.id, 'A'.repeat(64)), CollectValidationError)
  await assert.rejects(service.rotateOwnerHash(form.id, 'a'.repeat(63)), CollectValidationError)
  await assert.rejects(service.rotateOwnerHash(form.id, `${'a'.repeat(63)}g`), CollectValidationError)
  await assert.rejects(service.rotateOwnerHash('ZZZZZZ', NEW_HASH), CollectNotFoundError)
  assert.equal(await service.verifyOwner(form.id, OWNER_TOKEN), true)
  assert.equal(await service.verifyOwner(form.id, NEW_TOKEN), false)

  await service.rotateOwnerHash(form.id.toLowerCase(), NEW_HASH)
  assert.equal(await service.verifyOwner(form.id, OWNER_TOKEN), false)
  assert.equal(await service.verifyOwner(form.id, NEW_TOKEN), true)
  assert.equal(service.ownerCredentialForDocument(collectShardDocName(form.id, 0)), NEW_HASH)
  assert.equal(service.publicForm(form.id)!.id, form.id)
  assert.equal(service.get(form.id)!.status, 'open')
})
