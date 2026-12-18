import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import {
  collectShardDocName, type CollectRowData,
} from '@colanwrite/shared/collect'
import {
  CollectLimitError, CollectNotFoundError, CollectPersistenceError, CollectService, CollectValidationError,
} from '../src/forms.ts'
import { formsWalPathFor } from '../src/forms-store.ts'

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

function row(id: string, createdAt: number, author: string, cells: CollectRowData['cells']): CollectRowData {
  return { id, createdAt, author, cells }
}

test('创建收集表：校验失败给出明确错误，成功分配短码、c1.. 列 ID 与创建者摘要', async () => {
  const service = new CollectService({ now: () => 1000 })
  assert.throws(() => service.create(null, OWNER_HASH), CollectValidationError)
  assert.throws(() => service.create({ title: '', columns: INPUT.columns }, OWNER_HASH), CollectValidationError)
  assert.throws(() => service.create({ title: 'x', columns: [] }, OWNER_HASH), CollectValidationError)
  assert.throws(() => service.create(INPUT, 'not-a-hash'), CollectValidationError)
  const form = service.create(INPUT, OWNER_HASH)
  assert.match(form.id, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/)
  assert.equal(form.title, '报名表')
  assert.equal(form.shardCount, 1)
  assert.deepEqual(form.columns.map((c) => c.id), ['c1', 'c2', 'c3', 'c4'])
  assert.equal(form.createdAt, 1000)
  assert.equal(service.get(form.id.toLowerCase())!.id, form.id, '短码查询大小写不敏感')
  assert.equal(await service.verifyOwner(form.id, OWNER_TOKEN), true)
  assert.equal(await service.verifyOwner(form.id, 'b'.repeat(64)), false)
  assert.equal(service.ownerCredentialForDocument(collectShardDocName(form.id, 0)), OWNER_HASH)

  // 填写者只拿到最小表头；旧版无凭证记录不暴露
  const publicForm = service.publicForm(form.id.toLowerCase())!
  assert.deepEqual(Object.keys(publicForm).sort(), ['columns', 'deadlineAt', 'id', 'status', 'title'])
  assert.equal(publicForm.status, 'open')
  assert.equal(publicForm.deadlineAt, null)
  assert.equal(form.status, 'open')
  assert.equal(form.deadlineAt, null)
  assert.equal('shardCount' in publicForm, false)
  assert.equal(service.publicForm('ZZZZZZ'), null)

  // 返回副本：调用方修改不会污染服务端元数据
  form.columns[0]!.label = '被改掉'
  assert.equal(service.get(form.id)!.columns[0]!.label, '姓名')
})

test('分片开启策略：首片满 3000 后按 500 行/片追加；并发申请共享同一新片，过期请求返回 409', () => {
  const service = new CollectService({ now: () => 2000 })
  const form = service.create(INPUT, OWNER_HASH)
  const doc0 = collectShardDocName(form.id, 0)
  const rows = new Map<string, CollectRowData[]>([[doc0, Array.from({ length: 3000 }, (_, i) => row(`r${i}`, i, 'A', {}))]])
  service.setRowSource((doc) => rows.get(doc) ?? [])

  assert.equal(service.hasDocument(doc0), true)
  assert.equal(service.hasDocument(collectShardDocName(form.id, 1)), false, '未开放的分片不能连接')
  assert.equal(service.hasDocument('collect-ABC234-shard-0'), false, '未登记的收集表不能连接')
  assert.equal(service.hasDocument('collect-ABC234-shard-99'), false)
  assert.equal(service.looksLikeDocument('collect-anything'), true)
  const shards = service.shards(form.id)!
  assert.equal(shards.shardCount, 1)
  assert.equal(shards.shards[0]!.rows, 3000)

  const first = service.allocateNextShard(form.id, 0)
  assert.deepEqual(first, { ok: true, index: 1, shardCount: 2, created: true })
  const second = service.allocateNextShard(form.id, 0)
  assert.deepEqual(second, { ok: true, index: 1, shardCount: 2, created: false })
  assert.equal(service.hasDocument(collectShardDocName(form.id, 1)), true)
  assert.equal(service.get(form.id)!.updatedAt, 2000)

  const third = service.allocateNextShard(form.id, 1)
  assert.deepEqual(third, { ok: true, index: 2, shardCount: 3, created: true })
  assert.deepEqual(service.allocateNextShard(form.id, 0), {
    ok: false, status: 409, error: '分片信息已变化，请刷新后再试', shardCount: 3,
  })
  assert.equal(service.allocateNextShard(form.id, 9).ok, false)
  assert.equal(service.allocateNextShard(form.id, -1).ok, false)
  assert.equal(service.allocateNextShard(form.id, 1.5).ok, false)
  assert.deepEqual(service.allocateNextShard('ZZZZZZ', 0), { ok: false, status: 404, error: '收集表不存在' })
})

test('服务端跨分片汇总：总行数、填写人与逐列统计来自全部分片', () => {
  const service = new CollectService({ now: () => 3000 })
  const form = service.create(INPUT, OWNER_HASH)
  const id = form.id
  const shardRows = new Map<string, CollectRowData[]>([
    [collectShardDocName(id, 0), [
      row('r1', 1, '张三', { c1: '张三', c2: 2, c3: '现场', c4: '2026-12-17T09:30' }),
      row('r2', 2, '李四', { c1: '李四', c2: 4, c3: '线上', c4: '2026-12-17T08:00' }),
    ]],
  ])
  service.setRowSource((doc) => shardRows.get(doc) ?? [])
  service.allocateNextShard(id, 0)
  shardRows.set(collectShardDocName(id, 1), [
    row('r3', 3, '王五', { c1: '王五', c2: 0, c3: '现场' }),
  ])
  const summary = service.summary(id)!
  assert.equal(summary.formId, id)
  assert.equal(summary.totalRows, 3)
  assert.equal(summary.authors, 3)
  assert.deepEqual(summary.shards, [{ index: 0, rows: 2 }, { index: 1, rows: 1 }])
  const [name, number, select, time] = summary.columns
  assert.equal(name!.filled, 3)
  assert.deepEqual({ count: number!.count, sum: number!.sum, avg: number!.avg }, { count: 3, sum: 6, avg: 2 })
  assert.deepEqual(select!.counts, { 现场: 2, 线上: 1 })
  assert.equal(time!.filled, 2)
  assert.equal(time!.earliest, '2026-12-17T08:00')
  assert.equal(time!.latest, '2026-12-17T09:30')
  assert.equal(service.summary('ZZZZZZ'), null)
})

test('填写者 HTTP 提交：服务端校验答案、串行选片/开片并写入 Y.Doc 行', async () => {
  const service = new CollectService({ now: () => 2500 })
  const form = service.create(INPUT, OWNER_HASH)
  const doc0 = collectShardDocName(form.id, 0)
  const rowsByDoc = new Map<string, CollectRowData[]>()
  service.setRowSource((doc) => rowsByDoc.get(doc) ?? [])
  const writes: Array<{ doc: string; row: CollectRowData }> = []
  service.setRowWriter(async (doc, nextRow) => {
    writes.push({ doc, row: nextRow })
    const list = rowsByDoc.get(doc) ?? []
    list.push(nextRow)
    rowsByDoc.set(doc, list)
  })

  const first = await service.submitResponse(form.id, {
    answers: { c1: '张三', c2: ' 2 ', c3: '现场', c4: '2026-12-17T09:30' },
    author: ' 张三 ',
  })
  assert.equal(first.ok, true)
  assert.equal(first.createdAt, 2500)
  assert.match(first.responseId, /^[0-9a-f-]{36}$/)
  assert.equal(writes.length, 1)
  assert.equal(writes[0]!.doc, doc0)
  assert.equal(writes[0]!.row.author, '张三')
  assert.deepEqual(writes[0]!.row.cells, { c1: '张三', c2: 2, c3: '现场', c4: '2026-12-17T09:30' })
  assert.equal(service.summary(form.id)!.totalRows, 1)

  await assert.rejects(() => service.submitResponse(form.id, { answers: { c2: '2' } }), CollectValidationError)
  await assert.rejects(() => service.submitResponse(form.id, { answers: { c1: '李四', c3: '其他' } }), CollectValidationError)
  await assert.rejects(() => service.submitResponse(form.id, { answers: { c1: '李四', c2: 'abc' } }), CollectValidationError)
  await assert.rejects(() => service.submitResponse(form.id, { answers: { c1: '李四' }, author: 123 }), CollectValidationError)
  await assert.rejects(() => service.submitResponse('ZZZZZZ', { answers: { c1: '李四' } }), CollectNotFoundError)
  assert.equal(writes.length, 1)

  // 主片占满后并发提交：串行队列只开一个新片，三行都落进追加片
  rowsByDoc.set(doc0, Array.from({ length: 3000 }, (_, i) => row(`fill-${i}`, i, '批量', { c1: `批量${i}` })))
  const concurrent = await Promise.all([1, 2, 3].map((i) => service.submitResponse(form.id, {
    answers: { c1: `并发${i}` }, author: '并发',
  })))
  assert.equal(new Set(concurrent.map((item) => item.responseId)).size, 3)
  assert.equal(service.get(form.id)!.shardCount, 2)
  assert.equal(rowsByDoc.get(collectShardDocName(form.id, 1))!.length, 3)
  assert.equal(writes.length, 4)
  const summary = service.summary(form.id)!
  assert.equal(summary.totalRows, 3003)
  assert.equal(summary.authors, 2)
})

test('收集表索引持久化：v2 恢复、旧版 v1 隔离、损坏文件不覆盖、写失败回滚', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'forms.json')
  const service = new CollectService({ file, now: () => 4000 })
  const form = service.create(INPUT, OWNER_HASH)
  service.allocateNextShard(form.id, 0)
  assert.equal(existsSync(file), true)
  // 分片变更先追加在 WAL；关闭压实后快照包含最新 shardCount
  service.close()
  const disk = JSON.parse(readFileSync(file, 'utf8')) as { version: number; forms: Array<{ shardCount: number; ownerHash: string }> }
  assert.equal(disk.version, 2)
  assert.equal(disk.forms[0]!.shardCount, 2)
  assert.equal(disk.forms[0]!.ownerHash, OWNER_HASH)
  assert.equal(JSON.stringify(disk).includes(OWNER_TOKEN), false, '落盘只保存创建者凭证摘要')

  const restarted = new CollectService({ file, now: () => 5000 })
  const restored = restarted.get(form.id)!
  assert.equal(restored.title, '报名表')
  assert.equal(restored.shardCount, 2)
  assert.deepEqual(restored.columns.map((c) => c.id), ['c1', 'c2', 'c3', 'c4'])
  assert.equal(restored.status, 'open')
  assert.equal(restored.deadlineAt, null)
  assert.equal(await restarted.verifyOwner(form.id, OWNER_TOKEN), true)
  assert.equal(restarted.hasDocument(collectShardDocName(form.id, 1)), true)
  assert.equal(restarted.hasDocument(collectShardDocName(form.id, 2)), false)

  const backup = join(dir, 'forms.backup.json')
  renameSync(file, backup)
  mkdirSync(file)
  mkdirSync(formsWalPathFor(file))
  assert.throws(() => restarted.create({ ...INPUT, title: '无法落盘' }, OWNER_HASH), CollectPersistenceError)
  const backupDisk = JSON.parse(readFileSync(backup, 'utf8')) as { forms: unknown[] }
  assert.equal(backupDisk.forms.length, 1, '创建失败不能留下新记录')
  assert.throws(() => restarted.allocateNextShard(form.id, 1), CollectPersistenceError)
  assert.equal(restarted.get(form.id)!.shardCount, 2)
  assert.equal(restarted.hasDocument(collectShardDocName(form.id, 2)), false)
  rmSync(formsWalPathFor(file), { recursive: true, force: true })
  rmSync(file, { recursive: true, force: true })
  renameSync(backup, file)

  // 旧版 v1 无 ownerHash：可读取避免损坏，但默认隐私下不再公开/不再允许协同或管理
  const legacyFile = join(dir, 'legacy.json')
  writeFileSync(legacyFile, JSON.stringify({
    version: 1,
    forms: [{
      id: 'ABC234', title: '旧表', createdAt: 10, updatedAt: 10, shardCount: 1,
      columns: [{ id: 'c1', label: '姓名', type: 'text' }],
    }],
  }))
  const legacy = new CollectService({ file: legacyFile })
  assert.equal(legacy.get('ABC234')!.title, '旧表')
  assert.equal(legacy.get('ABC234')!.status, 'open')
  assert.equal(legacy.get('ABC234')!.deadlineAt, null)
  assert.equal(legacy.publicForm('ABC234'), null)
  assert.equal(await legacy.verifyOwner('ABC234', OWNER_TOKEN), false)
  assert.equal(legacy.hasDocument('collect-ABC234-shard-0'), false)
  assert.notEqual(legacy.ownerCredentialForDocument('collect-ABC234-shard-0'), null)
  assert.notEqual(legacy.ownerCredentialForDocument('collect-ABC234-shard-0'), OWNER_HASH)

  // 损坏文件：不能静默覆盖成空索引
  writeFileSync(file, '{"version":2,"forms":[{"id":"bad"}]}')
  const corrupt = readFileSync(file, 'utf8')
  assert.throws(() => new CollectService({ file }), CollectPersistenceError)
  assert.equal(readFileSync(file, 'utf8'), corrupt)
})

test('收集表索引校验和：新文件写入并校验，篡改拒绝，旧文件无校验和兼容', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-checksum-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'forms.json')
  const service = new CollectService({ file, now: () => 4000 })
  const form = service.create(INPUT, OWNER_HASH)
  const raw = readFileSync(file, 'utf8')
  const disk = JSON.parse(raw) as { version: number; forms: Array<Record<string, unknown>>; checksum?: string }
  assert.equal(disk.version, 2)
  assert.match(disk.checksum ?? '', /^[0-9a-f]{64}$/)
  assert.equal(raw.includes(OWNER_TOKEN), false)

  const tampered = join(dir, 'tampered.json')
  writeFileSync(tampered, JSON.stringify({ ...disk, forms: [{ ...disk.forms[0]!, title: '被篡改' }] }), 'utf8')
  const tamperedBefore = readFileSync(tampered, 'utf8')
  assert.throws(() => new CollectService({ file: tampered }), CollectPersistenceError)
  assert.equal(readFileSync(tampered, 'utf8'), tamperedBefore, '校验失败不能覆盖原文件')

  const wrongChecksum = join(dir, 'wrong-checksum.json')
  writeFileSync(wrongChecksum, JSON.stringify({ ...disk, checksum: '0'.repeat(64) }), 'utf8')
  assert.throws(() => new CollectService({ file: wrongChecksum }), CollectPersistenceError)

  const legacy = join(dir, 'no-checksum.json')
  const { checksum: _omit, ...legacyDisk } = disk
  writeFileSync(legacy, JSON.stringify(legacyDisk), 'utf8')
  const restarted = new CollectService({ file: legacy })
  assert.equal(restarted.get(form.id)!.title, '报名表', '旧版无校验和 v2 文件可继续读取')
})

test('短码分配避开磁盘上已有 .ydoc，达到数量上限后明确报错', () => {
  const service = new CollectService({ documentExists: () => true })
  assert.throws(() => service.create(INPUT, OWNER_HASH), CollectLimitError)
  const ready = new CollectService({ documentExists: (name) => name === 'never' })
  const form = ready.create(INPUT, OWNER_HASH)
  assert.equal(ready.publicForm(form.id)!.title, '报名表')
})
