import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import {
  collectShardCapacity,
  collectShardDocName,
  type CollectForm,
  type CollectRowData,
} from '@colanwrite/shared/collect'
import { CollectPersistenceError, CollectService } from '../src/forms.ts'
import { formsIndexChecksum, formsWalPathFor } from '../src/forms-store.ts'
import { sha256Hex, stableStringify } from '../src/enroll-store.ts'
import { startStack } from '../src/stack.ts'

const INPUT = {
  title: '报名表',
  columns: [
    { label: '姓名', type: 'text', required: true },
    { label: '人数', type: 'number' },
  ],
}
const OWNER_TOKEN = 'a'.repeat(64)
const OWNER_HASH = await hashPassword(OWNER_TOKEN)
const NEXT_OWNER_TOKEN = 'b'.repeat(64)
const NEXT_OWNER_HASH = await hashPassword(NEXT_OWNER_TOKEN)
const NO_TIMERS = { idleCompactMs: 0, compactIntervalMs: 0 }

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`)
    await sleep(10)
  }
}

interface SnapshotShape {
  version: number
  checksum?: string
  forms: Array<Record<string, any>>
}

interface WalLine {
  v: number
  seq: number
  ops: Array<{ type: string; record?: Record<string, any>; formId?: string }>
  checksum: string
}

function readSnapshot(file: string): SnapshotShape {
  return JSON.parse(readFileSync(file, 'utf8')) as SnapshotShape
}

function assertSnapshotChecksum(snapshot: SnapshotShape): void {
  assert.equal(snapshot.version, 2)
  assert.match(snapshot.checksum ?? '', /^[0-9a-f]{64}$/)
  assert.equal(snapshot.checksum, formsIndexChecksum(snapshot.forms))
}

function readWalLines(walPath: string): WalLine[] {
  const raw = readFileSync(walPath, 'utf8')
  return raw.split('\n').filter((line) => line.trim().length > 0).map((line) => {
    const parsed = JSON.parse(line) as WalLine
    assert.equal(parsed.checksum, sha256Hex(stableStringify({ v: parsed.v, seq: parsed.seq, ops: parsed.ops })))
    return parsed
  })
}

function makeClock(start = 1_700_000_000_000): () => number {
  let tick = 0
  return () => start + tick++
}

test('WAL 增量重放：单表单元数据只追加变更记录，崩溃重启无需关闭即可恢复', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-wal-replay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'forms.json')
  const walPath = formsWalPathFor(file)
  const clock = makeClock()
  const deadline = 1_700_000_005_000

  const s1 = new CollectService({ file, now: clock, persistence: NO_TIMERS })
  const formA = s1.create(INPUT, OWNER_HASH)
  assert.equal(existsSync(walPath), false, '首次保存直接写快照')
  const snapshotAfterA = readFileSync(file)

  const formB = s1.create({ ...INPUT, title: '表 B' }, OWNER_HASH)
  assert.equal(existsSync(walPath), true, '第二次创建开始追加 WAL')
  let lines = readWalLines(walPath)
  assert.equal(lines.length, 1)
  assert.equal(lines[0]!.ops.length, 1, '创建 B 只记录 B')
  assert.equal(lines[0]!.ops[0]!.type, 'putForm')
  assert.equal(lines[0]!.ops[0]!.record!['id'], formB.id)
  assert.deepEqual(readFileSync(file), snapshotAfterA, '创建 B 不应重写快照')

  await s1.updateSettings(formA.id, { title: '报名表改名', status: 'closed', deadlineAt: deadline })
  lines = readWalLines(walPath)
  assert.equal(lines.length, 2)
  assert.equal(lines[1]!.ops.length, 1)
  assert.equal(lines[1]!.ops[0]!.type, 'putForm')
  assert.equal(lines[1]!.ops[0]!.record!['id'], formA.id)
  assert.equal(JSON.stringify(lines[1]).includes(formB.id), false, '未变更表单不应写入 WAL')
  assert.deepEqual(readFileSync(file), snapshotAfterA, '增量更新不应重写快照')

  await s1.updateColumns(formA.id, {
    columns: [
      ...formA.columns.map((column) => ({
        id: column.id, label: column.label, type: column.type, required: column.required,
      })),
      { label: '备注', type: 'text' },
    ],
  })
  const allocated = s1.allocateNextShard(formA.id, 0)
  assert.equal(allocated.ok, true)
  await s1.rotateOwnerHash(formA.id, NEXT_OWNER_HASH)

  lines = readWalLines(walPath)
  assert.equal(lines.length, 5)
  for (const line of lines.slice(1)) {
    assert.equal(line.ops.length, 1)
    assert.equal(line.ops[0]!.type, 'putForm')
    assert.equal(line.ops[0]!.record!['id'], formA.id)
    assert.equal(JSON.stringify(line).includes(formB.id), false)
  }
  assert.deepEqual(lines.map((line) => line.seq), [1, 2, 3, 4, 5])

  // 模拟崩溃重启：不调用 close()，直接由新实例加载快照并重放 WAL
  const s2 = new CollectService({ file, now: clock, persistence: NO_TIMERS })
  const restoredA = s2.get(formA.id)!
  assert.equal(restoredA.title, '报名表改名')
  assert.equal(restoredA.status, 'closed')
  assert.equal(restoredA.deadlineAt, deadline)
  assert.equal(restoredA.shardCount, 2)
  assert.equal(restoredA.columns.length, 3)
  assert.equal(await s2.verifyOwner(formA.id, NEXT_OWNER_TOKEN), true)
  assert.equal(await s2.verifyOwner(formA.id, OWNER_TOKEN), false)
  const restoredB = s2.get(formB.id)!
  assert.equal(restoredB.title, '表 B')
  assert.equal(restoredB.status, 'open')
  assert.equal(restoredB.deadlineAt, null)
  assert.equal(restoredB.shardCount, 1)
  assert.equal(await s2.verifyOwner(formB.id, OWNER_TOKEN), true)

  s2.close()
  assert.equal(existsSync(walPath), false, '关闭压实后清理 WAL')
  const finalSnapshot = readSnapshot(file)
  assertSnapshotChecksum(finalSnapshot)
  assert.deepEqual(finalSnapshot.forms.map((form) => form['id']), [formA.id, formB.id])
  const snapshotA = finalSnapshot.forms[0]!
  assert.equal(snapshotA['title'], '报名表改名')
  assert.equal(snapshotA['shardCount'], 2)
  assert.equal(snapshotA['ownerHash'], NEXT_OWNER_HASH)
})

test('submitResponse 新分片元数据写入 WAL 并可重放；行写入失败回滚也写入 WAL', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-wal-submit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = 1_700_000_000_000

  // 正常开新分片：只追加该表单元数据 WAL，崩溃重启后恢复 shardCount
  {
    const file = join(dir, 'ok.json')
    const walPath = formsWalPathFor(file)
    const service = new CollectService({ file, now: () => now, persistence: NO_TIMERS })
    const form = service.create(INPUT, OWNER_HASH)
    const doc0 = collectShardDocName(form.id, 0)
    const rows = new Map<string, CollectRowData[]>()
    rows.set(doc0, Array.from({ length: collectShardCapacity(0) }, (_, index) => ({
      id: `seed-${index}`, createdAt: 1, author: 'seed', cells: { c1: '占位' },
    })))
    service.setRowSourceSnapshot((docName) => ({ rows: rows.get(docName) ?? [], version: 'v1' }))
    let writes = 0
    service.setRowWriter(async (docName, row) => {
      writes += 1
      rows.set(docName, [...(rows.get(docName) ?? []), row])
    })
    const submitted = await service.submitResponse(form.id, { answers: { c1: '新分片行' } })
    assert.equal(submitted.ok, true)
    assert.equal(writes, 1)
    assert.equal(service.get(form.id)!.shardCount, 2)
    const lines = readWalLines(walPath)
    assert.equal(lines.length, 1)
    assert.equal(lines[0]!.ops[0]!.type, 'putForm')
    assert.equal(lines[0]!.ops[0]!.record!['id'], form.id)
    assert.equal(lines[0]!.ops[0]!.record!['shardCount'], 2)
    // 崩溃重启无需 close(): 重放 WAL 得到追加后的分片数
    const restarted = new CollectService({ file, now: () => now, persistence: NO_TIMERS })
    assert.equal(restarted.get(form.id)!.shardCount, 2)
  }

  // 行写入失败：新增分片先持久化，随后回滚 shardCount 也追加 WAL，最终恢复一致
  {
    const file = join(dir, 'rollback.json')
    const walPath = formsWalPathFor(file)
    const service = new CollectService({ file, now: () => now, persistence: NO_TIMERS })
    const form = service.create(INPUT, OWNER_HASH)
    const doc0 = collectShardDocName(form.id, 0)
    const rows = new Map<string, CollectRowData[]>()
    rows.set(doc0, Array.from({ length: collectShardCapacity(0) }, (_, index) => ({
      id: `seed-${index}`, createdAt: 1, author: 'seed', cells: { c1: '占位' },
    })))
    service.setRowSourceSnapshot((docName) => ({ rows: rows.get(docName) ?? [], version: 'v1' }))
    let writes = 0
    service.setRowWriter(async () => {
      writes += 1
      throw new Error('写入分片失败')
    })
    await assert.rejects(
      () => service.submitResponse(form.id, { answers: { c1: '失败行' } }),
      /写入分片失败/,
    )
    assert.equal(writes, 1)
    assert.equal(service.get(form.id)!.shardCount, 1, '失败后内存回滚分片数')
    const lines = readWalLines(walPath)
    assert.equal(lines.length, 2, '开片与回滚各追加一条记录')
    assert.equal(lines[0]!.ops[0]!.record!['shardCount'], 2)
    assert.equal(lines[1]!.ops[0]!.record!['shardCount'], 1)
    const restarted = new CollectService({ file, now: () => now, persistence: NO_TIMERS })
    assert.equal(restarted.get(form.id)!.shardCount, 1, '重放 WAL 后回滚结果生效')
  }
})

test('deleteForm 触发压实清理 WAL；压实失败保留 WAL 供崩溃恢复', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-wal-delete-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = 1_700_000_000_000

  {
    const file = join(dir, 'normal.json')
    const walPath = formsWalPathFor(file)
    const service = new CollectService({ file, now: () => now, persistence: NO_TIMERS })
    const formA = service.create({ ...INPUT, title: '表 A' }, OWNER_HASH)
    const formB = service.create({ ...INPUT, title: '表 B' }, OWNER_HASH)
    await service.updateSettings(formA.id, { title: '表 A2' })
    assert.equal(existsSync(walPath), true, '删除前存在待压实 WAL')
    const removed = await service.deleteForm(formB.id)
    assert.equal(removed!.id, formB.id)
    assert.equal(existsSync(walPath), false, 'deleteForm 尽力压实后清理 WAL')
    const snapshot = readSnapshot(file)
    assertSnapshotChecksum(snapshot)
    assert.deepEqual(snapshot.forms.map((form) => form['id']), [formA.id])
    assert.equal(snapshot.forms[0]!['title'], '表 A2')
    service.close()
  }

  // 删除的 WAL 已 fsync 后压实失败（快照路径被占）：保留 WAL，修复后崩溃重放删除
  {
    const sub = join(dir, 'compact-fail')
    mkdirSync(sub)
    const file = join(sub, 'forms.json')
    const walPath = formsWalPathFor(file)
    const backup = join(sub, 'forms.backup.json')
    const service = new CollectService({ file, now: () => now, persistence: NO_TIMERS })
    const formA = service.create({ ...INPUT, title: '表 A' }, OWNER_HASH)
    const formB = service.create({ ...INPUT, title: '表 B' }, OWNER_HASH)
    await service.updateSettings(formA.id, { title: '表 A2' })
    const backupSnapshot = readFileSync(file)
    rmSync(file)
    mkdirSync(file)
    const removed = await service.deleteForm(formB.id)
    assert.equal(removed!.id, formB.id, 'WAL 已持久化删除，压实失败不应让删除报错')
    assert.equal(statSync(file).isDirectory(), true)
    assert.ok(existsSync(walPath) && statSync(walPath).size > 0, '压实失败必须保留 WAL')

    // 模拟运维修复快照路径后重启
    rmSync(file, { recursive: true, force: true })
    writeFileSync(file, backupSnapshot)
    const recovered = new CollectService({ file, now: () => now + 100, persistence: NO_TIMERS })
    assert.equal(recovered.get(formB.id), null, '删除操作可从 WAL 重放')
    assert.equal(recovered.get(formA.id)!.title, '表 A2')
    recovered.close()
    assert.equal(existsSync(walPath), false)
    assertSnapshotChecksum(readSnapshot(file))
  }
})

test('校验和损坏/损坏 WAL 拒绝启动且保持原文件不变；旧 v1/v2 无校验和兼容', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-wal-corrupt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = 1_700_000_000_000

  const sourceFile = join(dir, 'source.json')
  const setup = new CollectService({ file: sourceFile, now: () => now, persistence: NO_TIMERS })
  const form = setup.create(INPUT, OWNER_HASH)
  await setup.updateSettings(form.id, { title: '已命名', deadlineAt: now + 5000 })
  setup.close()
  const goodSnapshot = readFileSync(sourceFile, 'utf8')
  const goodParsed = readSnapshot(sourceFile)
  assertSnapshotChecksum(goodParsed)
  assert.equal(existsSync(formsWalPathFor(sourceFile)), false)

  // 1) 快照校验和不匹配：拒绝启动并保持文件字节不变
  const badChecksum = JSON.parse(goodSnapshot) as SnapshotShape
  badChecksum.checksum = (badChecksum.checksum!.startsWith('0') ? '1' : '0') + badChecksum.checksum!.slice(1)
  const checksumDir = join(dir, 'checksum')
  mkdirSync(checksumDir)
  const checksumFile = join(checksumDir, 'forms.json')
  writeFileSync(checksumFile, JSON.stringify(badChecksum), 'utf8')
  const checksumBytes = readFileSync(checksumFile)
  assert.throws(() => new CollectService({ file: checksumFile, now: () => now }), CollectPersistenceError)
  assert.deepEqual(readFileSync(checksumFile), checksumBytes)

  // 2) 快照内容被篡改但未更新校验和：同样拒绝
  const tampered = JSON.parse(goodSnapshot) as SnapshotShape
  tampered.forms[0]!['title'] = '被篡改'
  const tamperDir = join(dir, 'tamper')
  mkdirSync(tamperDir)
  const tamperFile = join(tamperDir, 'forms.json')
  writeFileSync(tamperFile, JSON.stringify(tampered), 'utf8')
  const tamperBytes = readFileSync(tamperFile)
  assert.throws(() => new CollectService({ file: tamperFile, now: () => now }), CollectPersistenceError)
  assert.deepEqual(readFileSync(tamperFile), tamperBytes)

  // 3) 旧 v2 快照没有 checksum 字段仍可加载
  const oldV2 = JSON.parse(goodSnapshot) as SnapshotShape
  delete oldV2.checksum
  const oldDir = join(dir, 'old-v2')
  mkdirSync(oldDir)
  const oldFile = join(oldDir, 'forms.json')
  writeFileSync(oldFile, JSON.stringify(oldV2), 'utf8')
  const oldService = new CollectService({ file: oldFile, now: () => now, persistence: NO_TIMERS })
  assert.equal(oldService.get(form.id)!.title, '已命名')
  oldService.close()

  // 4) 旧 v1 无 ownerHash：可加载；首次保存升级为 v2 带校验和快照
  const legacyFile = join(dir, 'legacy-v1.json')
  writeFileSync(legacyFile, JSON.stringify({
    version: 1,
    forms: [{
      id: 'ABC234', title: '旧表', createdAt: 10, updatedAt: 10, shardCount: 1,
      columns: [{ id: 'c1', label: '姓名', type: 'text' }],
    }],
  }))
  const legacy = new CollectService({ file: legacyFile, now: () => now, persistence: NO_TIMERS })
  assert.equal(legacy.get('ABC234')!.title, '旧表')
  assert.equal(legacy.get('ABC234')!.status, 'open')
  assert.equal(legacy.get('ABC234')!.deadlineAt, null)
  assert.equal(legacy.publicForm('ABC234'), null)
  await legacy.rotateOwnerHash('ABC234', NEXT_OWNER_HASH)
  assert.equal(existsSync(formsWalPathFor(legacyFile)), false, 'v1 首次保存直接重写快照')
  const upgraded = readSnapshot(legacyFile)
  assertSnapshotChecksum(upgraded)
  assert.equal(upgraded.forms.length, 1)
  assert.equal(upgraded.forms[0]!['ownerHash'], NEXT_OWNER_HASH)
  const legacyReloaded = new CollectService({ file: legacyFile, now: () => now, persistence: NO_TIMERS })
  assert.equal(await legacyReloaded.verifyOwner('ABC234', NEXT_OWNER_TOKEN), true)
  legacy.close()
  legacyReloaded.close()

  // 生成包含两条记录的真实 WAL 供后续损坏测试
  const liveDir = join(dir, 'live')
  mkdirSync(liveDir)
  const liveFile = join(liveDir, 'forms.json')
  writeFileSync(liveFile, goodSnapshot, 'utf8')
  const live = new CollectService({
    file: liveFile, now: () => now,
    persistence: { ...NO_TIMERS, compactAfterRecords: 10_000, compactAfterBytes: 10_000_000 },
  })
  const secondForm = live.create({ ...INPUT, title: '第二条' }, OWNER_HASH)
  await live.updateSettings(form.id, { title: '再次改名' })
  const walPath = formsWalPathFor(liveFile)
  const walTwoLines = readFileSync(walPath, 'utf8')
  assert.equal(walTwoLines.trim().split('\n').length, 2)
  const walLines = walTwoLines.trim().split('\n')
  const snapshotBytes = readFileSync(liveFile)

  const makeWalCase = (name: string, walContent: string): string => {
    const caseDir = join(dir, name)
    mkdirSync(caseDir)
    const caseFile = join(caseDir, 'forms.json')
    writeFileSync(caseFile, snapshotBytes)
    const caseWal = formsWalPathFor(caseFile)
    writeFileSync(caseWal, walContent, 'utf8')
    return caseFile
  }

  // 5) WAL 记录校验和不匹配：拒绝且不改动快照/WAL
  const walRecord = JSON.parse(walLines[0]!) as WalLine
  const originalWalChecksum = walRecord.checksum
  walRecord.checksum = (originalWalChecksum.startsWith('0') ? '1' : '0') + originalWalChecksum.slice(1)
  const badWalChecksum = makeWalCase('wal-checksum', JSON.stringify(walRecord) + '\n' + walLines[1]! + '\n')
  const badWalPath = formsWalPathFor(badWalChecksum)
  const badWalBytes = readFileSync(badWalPath)
  assert.throws(
    () => new CollectService({ file: badWalChecksum, now: () => now }),
    CollectPersistenceError,
  )
  assert.deepEqual(readFileSync(badWalPath), badWalBytes)
  assert.deepEqual(readFileSync(badWalChecksum), snapshotBytes)

  // 6) 非末尾记录格式损坏（完整换行行）：拒绝且保留文件
  const malformedMid = makeWalCase('wal-mid', '{"not":"a record"}\n' + walLines[0]! + '\n')
  const malformedMidWal = formsWalPathFor(malformedMid)
  const malformedMidBytes = readFileSync(malformedMidWal)
  assert.throws(
    () => new CollectService({ file: malformedMid, now: () => now }),
    CollectPersistenceError,
  )
  assert.deepEqual(readFileSync(malformedMidWal), malformedMidBytes)

  // 7) 末尾完整行损坏（带换行）不是残行，也必须拒绝且不截断
  const malformedTail = makeWalCase('wal-tail', walTwoLines + '{"v":1,"seq":3,"ops":[]}\n')
  const malformedTailWal = formsWalPathFor(malformedTail)
  const malformedTailBytes = readFileSync(malformedTailWal)
  assert.throws(
    () => new CollectService({ file: malformedTail, now: () => now }),
    CollectPersistenceError,
  )
  assert.deepEqual(readFileSync(malformedTailWal), malformedTailBytes)

  // 8) 旧 v2 无校验和 + 合法 WAL 仍能正常重放
  const oldBase = makeWalCase('old-v2-wal', walTwoLines)
  const oldBaseSnapshot = readSnapshot(oldBase)
  delete oldBaseSnapshot.checksum
  writeFileSync(oldBase, JSON.stringify(oldBaseSnapshot), 'utf8')
  const oldReplayed = new CollectService({ file: oldBase, now: () => now, persistence: NO_TIMERS })
  assert.equal(oldReplayed.get(form.id)!.title, '再次改名')
  assert.equal(oldReplayed.get(secondForm.id)!.title, '第二条')
  oldReplayed.close()
})

test('WAL 末尾半行残行：截断/忽略残行、保留已提交记录并允许继续追加', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-wal-torn-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'forms.json')
  const walPath = formsWalPathFor(file)
  const clock = makeClock()

  const s1 = new CollectService({ file, now: clock, persistence: NO_TIMERS })
  const formA = s1.create({ ...INPUT, title: '表 A' }, OWNER_HASH)
  const formB = s1.create({ ...INPUT, title: '表 B' }, OWNER_HASH)
  await s1.updateSettings(formA.id, { title: '表 A2' })
  const committed = readFileSync(walPath)
  assert.equal(committed.toString('utf8').trim().split('\n').length, 2)

  // 在末尾追加崩溃时未写完的半行记录（无换行、JSON 不完整）
  const tornSuffix = Buffer.from('{"v":1,"seq":3,"ops":[{"type":"putForm","record":')
  writeFileSync(walPath, Buffer.concat([committed, tornSuffix]))

  const s2 = new CollectService({ file, now: clock, persistence: NO_TIMERS })
  assert.equal(s2.get(formA.id)!.title, '表 A2')
  assert.equal(s2.get(formB.id)!.title, '表 B')
  assert.deepEqual(readFileSync(walPath), committed, '残行应被截断到已提交记录末尾，不丢已提交记录')

  await s2.updateSettings(formB.id, { title: '表 B2' })
  const s3 = new CollectService({ file, now: clock, persistence: NO_TIMERS })
  assert.equal(s3.get(formB.id)!.title, '表 B2')
  assert.equal(s3.get(formA.id)!.title, '表 A2')

  // 合法但缺少末尾换行的最后一条记录：视为已提交记录保留，下一次追加不能把两条记录粘在一起
  const withNewline = readFileSync(walPath)
  writeFileSync(walPath, withNewline.subarray(0, withNewline.length - 1))
  const s4 = new CollectService({ file, now: clock, persistence: NO_TIMERS })
  assert.equal(s4.get(formA.id)!.title, '表 A2')
  assert.equal(s4.get(formB.id)!.title, '表 B2')
  await s4.updateSettings(formA.id, { title: '表 A3' })
  const s5 = new CollectService({ file, now: clock, persistence: NO_TIMERS })
  assert.equal(s5.get(formA.id)!.title, '表 A3')
  assert.equal(s5.get(formB.id)!.title, '表 B2')
  s5.close()
  assert.equal(existsSync(walPath), false)
  assertSnapshotChecksum(readSnapshot(file))

  // 仅有残行（快照后首次写入中途崩溃）也能恢复并截断为空日志
  const onlyTornDir = join(dir, 'only-torn')
  mkdirSync(onlyTornDir)
  const onlyTornFile = join(onlyTornDir, 'forms.json')
  const onlyTornWal = formsWalPathFor(onlyTornFile)
  const fresh = new CollectService({ file: onlyTornFile, now: clock, persistence: NO_TIMERS })
  const freshForm = fresh.create({ ...INPUT, title: '仅残行' }, OWNER_HASH)
  writeFileSync(onlyTornWal, '{"v":1,"seq":2', 'utf8')
  const recovered = new CollectService({ file: onlyTornFile, now: clock, persistence: NO_TIMERS })
  assert.equal(recovered.get(freshForm.id)!.title, '仅残行')
  assert.equal(statSync(onlyTornWal).size, 0, '仅有残行时截断为空文件')
  await recovered.updateSettings(freshForm.id, { title: '恢复后' })
  const after = new CollectService({ file: onlyTornFile, now: clock, persistence: NO_TIMERS })
  assert.equal(after.get(freshForm.id)!.title, '恢复后')
  after.close()
})

test('压实：记录数/字节数/空闲/周期与关闭触发，快照带校验和并清理 WAL', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-wal-compact-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = 1_700_000_000_000

  // 记录数触发
  {
    const sub = join(dir, 'records')
    mkdirSync(sub)
    const file = join(sub, 'forms.json')
    const walPath = formsWalPathFor(file)
    const service = new CollectService({
      file, now: () => now,
      persistence: { compactAfterRecords: 3, idleCompactMs: 0, compactIntervalMs: 0 },
    })
    const form = service.create({ ...INPUT, title: '初始' }, OWNER_HASH)
    assert.equal(existsSync(walPath), false, '首次保存直接写快照')
    assertSnapshotChecksum(readSnapshot(file))
    await service.updateSettings(form.id, { title: 't1' }) // record 1
    await service.updateSettings(form.id, { title: 't2' }) // record 2
    assert.ok(statSync(walPath).size > 0)
    assert.equal(readSnapshot(file).forms[0]!['title'], '初始', '未到阈值不压实')
    await service.updateSettings(form.id, { title: 't3' }) // record 3 -> compact
    assert.equal(existsSync(walPath), false, '达到记录数阈值后压实并删除 WAL')
    const snapshot = readSnapshot(file)
    assertSnapshotChecksum(snapshot)
    assert.equal(snapshot.forms[0]!['title'], 't3')
    // 之后继续变更重新产生 WAL；显式关闭时再次压实
    await service.updateSettings(form.id, { title: 't4' })
    assert.ok(existsSync(walPath))
    service.close()
    assert.equal(existsSync(walPath), false, '关闭时压实')
    const afterClose = readSnapshot(file)
    assertSnapshotChecksum(afterClose)
    assert.equal(afterClose.forms[0]!['title'], 't4')
  }

  // 字节数触发
  {
    const sub = join(dir, 'bytes')
    mkdirSync(sub)
    const file = join(sub, 'forms.json')
    const walPath = formsWalPathFor(file)
    const service = new CollectService({
      file, now: () => now,
      persistence: { compactAfterBytes: 64, compactAfterRecords: 10_000, idleCompactMs: 0, compactIntervalMs: 0 },
    })
    const form = service.create({ ...INPUT, title: '字节' }, OWNER_HASH)
    await service.updateSettings(form.id, { title: '字节压实' })
    assert.equal(existsSync(walPath), false, '达到字节阈值后压实')
    const snapshot = readSnapshot(file)
    assertSnapshotChecksum(snapshot)
    assert.equal(snapshot.forms[0]!['title'], '字节压实')
    service.close()
  }

  // 空闲压实
  {
    const sub = join(dir, 'idle')
    mkdirSync(sub)
    const file = join(sub, 'forms.json')
    const walPath = formsWalPathFor(file)
    const service = new CollectService({
      file, now: () => now,
      persistence: { idleCompactMs: 25, compactAfterRecords: 10_000, compactIntervalMs: 0 },
    })
    t.after(() => service.close())
    const form = service.create({ ...INPUT, title: '空闲' }, OWNER_HASH)
    await service.updateSettings(form.id, { title: '空闲压实' })
    assert.ok(existsSync(walPath))
    await waitFor(() => !existsSync(walPath), '空闲压实清理 WAL')
    const snapshot = readSnapshot(file)
    assertSnapshotChecksum(snapshot)
    assert.equal(snapshot.forms[0]!['title'], '空闲压实')
  }

  // 周期压实
  {
    const sub = join(dir, 'periodic')
    mkdirSync(sub)
    const file = join(sub, 'forms.json')
    const walPath = formsWalPathFor(file)
    const service = new CollectService({
      file, now: () => now,
      persistence: { compactIntervalMs: 25, compactAfterRecords: 10_000, idleCompactMs: 0 },
    })
    t.after(() => service.close())
    const form = service.create({ ...INPUT, title: '周期' }, OWNER_HASH)
    await service.updateSettings(form.id, { title: '周期压实' })
    assert.ok(existsSync(walPath))
    await waitFor(() => !existsSync(walPath), '周期压实清理 WAL')
    const snapshot = readSnapshot(file)
    assertSnapshotChecksum(snapshot)
    assert.equal(snapshot.forms[0]!['title'], '周期压实')
  }
})

test('WAL 追加失败回滚内存并抛 CollectPersistenceError；恢复后可重试', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-wal-fail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sub = join(dir, 'store')
  mkdirSync(sub)
  const storeDir = join(sub, 'data')
  mkdirSync(storeDir)
  const file = join(storeDir, 'forms.json')
  const walPath = formsWalPathFor(file)
  const now = 1_700_000_000_000

  const service = new CollectService({ file, now: () => now, persistence: NO_TIMERS })
  const form = service.create(INPUT, OWNER_HASH)
  const original = service.get(form.id)!
  const snapshotBefore = readFileSync(file)

  // 用文件占住数据目录路径，使 WAL 追加与快照写入都失败
  const backupDir = join(sub, 'data-backup')
  renameSync(storeDir, backupDir)
  writeFileSync(storeDir, 'blocker', 'utf8')

  await assert.rejects(
    () => service.updateSettings(form.id, { title: '失败改名', status: 'closed' }),
    CollectPersistenceError,
  )
  assert.equal(service.get(form.id)!.title, original.title)
  assert.equal(service.get(form.id)!.status, original.status)
  assert.equal(service.get(form.id)!.updatedAt, original.updatedAt)

  await assert.rejects(
    () => service.updateColumns(form.id, {
      columns: [...original.columns, { label: '失败新列', type: 'text' }],
    }),
    CollectPersistenceError,
  )
  assert.deepEqual(service.get(form.id)!.columns, original.columns)

  await assert.rejects(() => service.rotateOwnerHash(form.id, NEXT_OWNER_HASH), CollectPersistenceError)
  assert.equal(await service.verifyOwner(form.id, OWNER_TOKEN), true)
  assert.equal(await service.verifyOwner(form.id, NEXT_OWNER_TOKEN), false)

  assert.throws(() => service.create({ ...INPUT, title: '失败新表' }, OWNER_HASH), CollectPersistenceError)
  assert.equal(service.adminList().length, 1, '创建失败不能留下内存记录')

  assert.throws(() => service.allocateNextShard(form.id, 0), CollectPersistenceError)
  assert.equal(service.get(form.id)!.shardCount, original.shardCount)

  const doc0 = collectShardDocName(form.id, 0)
  const rows = new Map<string, CollectRowData[]>()
  rows.set(doc0, Array.from({ length: collectShardCapacity(0) }, (_, index) => ({
    id: `seed-${index}`, createdAt: 1, author: 'seed', cells: { c1: '占位' },
  })))
  service.setRowSourceSnapshot((docName) => ({ rows: rows.get(docName) ?? [], version: 'v1' }))
  let rowWrites = 0
  service.setRowWriter(async () => { rowWrites += 1 })
  await assert.rejects(
    () => service.submitResponse(form.id, { answers: { c1: '失败新片' } }),
    CollectPersistenceError,
  )
  assert.equal(rowWrites, 0, '元数据未持久化时不应写入行')
  assert.equal(service.get(form.id)!.shardCount, original.shardCount)

  // 恢复数据目录：内存未留下半修改状态，相同操作可成功并持久化
  rmSync(storeDir, { force: true })
  renameSync(backupDir, storeDir)
  assert.deepEqual(readFileSync(file), snapshotBefore, '失败操作不能改动原快照')
  await service.updateSettings(form.id, { title: '成功改名', status: 'closed' })
  assert.ok(existsSync(walPath), '恢复后更新写入 WAL')
  const reloaded = new CollectService({ file, now: () => now, persistence: NO_TIMERS })
  assert.equal(reloaded.get(form.id)!.title, '成功改名')
  assert.equal(reloaded.get(form.id)!.status, 'closed')
  reloaded.close()
  service.close()
  assert.equal(existsSync(walPath), false)
  const finalSnapshot = readSnapshot(file)
  assertSnapshotChecksum(finalSnapshot)
  assert.equal(finalSnapshot.forms[0]!['title'], '成功改名')
})

test('HTTP 元数据持久化失败返回 503 且回滚；停服关闭时压实收集表 WAL', { timeout: 15_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-wal-api-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  t.mock.method(console, 'log', () => {})
  const file = join(dir, 'forms.json')
  const walPath = formsWalPathFor(file)
  const stack = await startStack({
    port: 0, tls: false, collab: false, signaling: false, api: true, staticDir: null,
    enrollFile: null, formsFile: file,
  })
  try {
    const address = stack.server.address() as AddressInfo
    const base = `http://127.0.0.1:${address.port}`
    const created = await fetch(base + '/api/forms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(INPUT),
    })
    assert.equal(created.status, 201)
    const payload = await created.json() as { form: CollectForm; ownerToken: string }
    const formId = payload.form.id
    const ownerToken = payload.ownerToken
    assert.equal(existsSync(walPath), false, '创建首次写快照')

    // 占住 WAL 路径使更新无法持久化
    mkdirSync(walPath)
    const failed = await fetch(base + `/api/forms/${formId}/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ title: '失败改名' }),
    })
    assert.equal(failed.status, 503)
    const failedBody = await failed.json() as { error: string }
    assert.match(failedBody.error, /暂时无法保存/)
    const afterFail = await fetch(base + `/api/forms/${formId}`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })
    const afterFailBody = await afterFail.json() as { form: CollectForm }
    assert.equal(afterFailBody.form.title, INPUT.title, '失败后内存回滚')

    // 修复后可重试；更新先写 WAL，停服关闭时压入快照
    rmSync(walPath, { recursive: true, force: true })
    const ok = await fetch(base + `/api/forms/${formId}/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ title: '成功改名' }),
    })
    assert.equal(ok.status, 200)
    assert.ok(existsSync(walPath), '成功更新写入 WAL')
    assert.equal(readSnapshot(file).forms[0]!['title'], INPUT.title, '压实前快照尚未更新')
    await stack.close()
    assert.equal(existsSync(walPath), false, '停服关闭压实并清理 WAL')
    const snapshot = readSnapshot(file)
    assertSnapshotChecksum(snapshot)
    assert.equal(snapshot.forms[0]!['title'], '成功改名')
  } finally {
    await stack.close()
  }
})
