import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import { EnrollPersistenceError, EnrollService } from '../src/enroll.ts'
import { enrollWalPathFor, sha256Hex, stableStringify } from '../src/enroll-store.ts'

const OWNER_TOKEN = 'a'.repeat(64)
const OWNER_HASH = await hashPassword(OWNER_TOKEN)
const NEXT_OWNER_TOKEN = 'b'.repeat(64)
const NEXT_OWNER_HASH = await hashPassword(NEXT_OWNER_TOKEN)

let nonceSeq = 0
function nonce(): string {
  nonceSeq += 1
  return `wal_nonce_${String(nonceSeq).padStart(6, '0')}_${Math.random().toString(36).slice(2, 8)}`
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`)
    await sleep(10)
  }
}

const NO_TIMERS = { idleCompactMs: 0, compactIntervalMs: 0 }

interface SnapshotShape {
  version: number
  checksum?: string
  systems: Array<Record<string, any>>
  nonces: unknown[]
}

function readSnapshot(file: string): SnapshotShape {
  return JSON.parse(readFileSync(file, 'utf8')) as SnapshotShape
}

function assertSnapshotChecksum(snapshot: SnapshotShape): void {
  assert.equal(snapshot.version, 2)
  assert.match(snapshot.checksum ?? '', /^[0-9a-f]{64}$/)
  assert.equal(
    snapshot.checksum,
    sha256Hex(stableStringify({ version: 2, systems: snapshot.systems, nonces: snapshot.nonces })),
  )
}

test('WAL 增量重放：重启恢复课程/名单/规则/幂等、创建者轮换与系统删除', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-wal-replay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const walPath = enrollWalPathFor(file)
  const now = 1_700_000_000_000

  const s1 = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  const sysA = s1.createSystem({ title: '系统 A', courses: [{ id: 'c1', title: '课程一', capacity: 3 }] }, OWNER_HASH)
  assert.equal(existsSync(walPath), false, '首次保存直接写快照')
  const sysB = s1.createSystem({
    title: '系统 B', courses: [{ id: 'cb', title: 'B 课程', capacity: 2 }],
  }, OWNER_HASH)
  assert.equal(existsSync(walPath), true, '第二次创建开始追加 WAL')
  await s1.startSystem(sysA.id)
  const n1 = nonce()
  assert.equal((await s1.enroll(sysA.id, { courseId: 'c1', studentId: 'S001', nonce: n1 })).ok, true)
  const n2 = nonce()
  assert.equal((await s1.enroll(sysA.id, { courseId: 'c1', studentId: 'S002', nonce: n2 })).ok, true)
  await s1.setStudentIdRule(sysA.id, {
    pattern: '^S\\d{3}$', hint: 'S+3位数字', allowedStudentIds: ['S001', 'S002'],
  })
  await s1.rotateOwnerHash(sysA.id, NEXT_OWNER_HASH)
  const dropNonce = nonce()
  assert.equal((await s1.drop(sysA.id, { courseId: 'c1', studentId: 'S001', nonce: dropNonce })).ok, true)
  await s1.startSystem(sysB.id)
  const nB = nonce()
  assert.equal((await s1.enroll(sysB.id, { courseId: 'cb', studentId: 'S009', nonce: nB })).ok, true)

  assert.equal(existsSync(walPath), true, '未压实的变更应追加在 WAL 中')
  const rawBefore = readSnapshot(file)
  assert.deepEqual(rawBefore.systems.map((system) => system.id), [sysA.id])
  const aBefore = rawBefore.systems[0]!
  assert.equal(aBefore.phase, 'pending', '快照尚未压实，WAL 中的开始/选课尚未写回快照')
  assert.deepEqual(aBefore.courses[0].roster, [])
  assert.deepEqual(rawBefore.nonces, [])

  // 模拟崩溃重启：不调用 close()，直接由新实例加载快照并重放 WAL
  const s2 = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  assert.deepEqual(s2.adminSnapshot(sysB.id)!.courses[0]!.roster, ['S009'])
  const admin = s2.adminSnapshot(sysA.id)!
  assert.equal(admin.system.phase, 'open')
  assert.deepEqual(admin.courses[0]!.roster, ['S002'])
  assert.deepEqual(admin.allowedStudentIds, ['S001', 'S002'])
  assert.equal(admin.system.studentIdHint, 'S+3位数字')
  assert.equal(await s2.verifyOwner(sysA.id, OWNER_TOKEN), false)
  assert.equal(await s2.verifyOwner(sysA.id, NEXT_OWNER_TOKEN), true)

  // 幂等 nonce 重放与失败结果也能从 WAL 恢复
  const replayDrop = await s2.drop(sysA.id, { courseId: 'c1', studentId: 'S001', nonce: dropNonce })
  assert.equal(replayDrop.ok, true)
  assert.equal(replayDrop.idempotent, true)
  assert.deepEqual(s2.adminSnapshot(sysA.id)!.courses[0]!.roster, ['S002'])
  const nFail = nonce()
  const notEnrolled = await s2.drop(sysA.id, { courseId: 'c1', studentId: 'S001', nonce: nFail })
  assert.equal(notEnrolled.ok, false)
  assert.equal(notEnrolled.reason, 'NOT_ENROLLED')

  // 模拟删除时压实失败（快照路径被占）：删除的 WAL 记录仍在，修复后可由崩溃重启重放
  const snapshotBeforeDelete = readFileSync(file)
  rmSync(file)
  mkdirSync(file)
  const deleted = await s2.deleteSystem(sysB.id)
  assert.equal(deleted.id, sysB.id)
  assert.equal(statSync(file).isDirectory(), true, '压实应因快照路径异常而失败')
  assert.ok(existsSync(walPath) && statSync(walPath).size > 0, '删除后的压实失败必须保留 WAL')
  rmSync(file, { recursive: true, force: true })
  writeFileSync(file, snapshotBeforeDelete)
  const s2b = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  assert.equal(s2b.hasSystem(sysB.id), false, '删除操作可从 WAL 重放')
  assert.deepEqual(s2b.adminSnapshot(sysA.id)!.courses[0]!.roster, ['S002'])
  // 恢复后的名单也要拦截持有旧身份的新选课，只有创建者扩充允许名单后才能加入。
  assert.equal((await s2b.enroll(sysA.id, { courseId: 'c1', studentId: 'S003', nonce: nonce() })).reason, 'NOT_ELIGIBLE')
  await s2b.setStudentIdRule(sysA.id, { allowedStudentIds: ['S001', 'S002', 'S003'] })
  const n3 = nonce()
  assert.equal((await s2b.enroll(sysA.id, { courseId: 'c1', studentId: 'S003', nonce: n3 })).ok, true)

  // 再次崩溃重启：后续 WAL 记录也完整恢复
  const s3 = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  assert.equal(s3.hasSystem(sysB.id), false)
  assert.deepEqual(s3.adminSnapshot(sysA.id)!.courses[0]!.roster, ['S002', 'S003'])
  s3.close()
  assert.equal(existsSync(walPath), false, '关闭压实后 WAL 被清理')
  const finalSnapshot = readSnapshot(file)
  assertSnapshotChecksum(finalSnapshot)
  assert.deepEqual(finalSnapshot.systems.map((item) => item.id), [sysA.id])
  assert.deepEqual(finalSnapshot.systems[0]!.courses[0].roster, ['S002', 'S003'])
  // A 的 n1/n2/dropNonce/nFail/名单拒绝/n3 共 6 条；被删除系统 B 的 nonce 必须随删除重放清除
  assert.equal(finalSnapshot.nonces.length, 6)
})

test('校验和损坏/损坏日志拒绝启动且保持原文件不变', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-wal-corrupt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = 1_700_000_000_000
  const sourceFile = join(dir, 'source.json')
  const setup = new EnrollService({ file: sourceFile, now: () => now, persistence: NO_TIMERS })
  const sys = setup.createSystem({
    title: '校验系统', courses: [{ id: 'c1', title: '课程', capacity: 2 }],
  }, OWNER_HASH)
  await setup.startSystem(sys.id)
  await setup.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  setup.close()
  const goodSnapshot = readFileSync(sourceFile, 'utf8')
  const goodParsed = JSON.parse(goodSnapshot) as SnapshotShape
  assertSnapshotChecksum(goodParsed)
  assert.equal(existsSync(enrollWalPathFor(sourceFile)), false)

  // 1) 快照校验和不匹配：拒绝启动并保持文件字节不变
  const badChecksum = JSON.parse(goodSnapshot) as SnapshotShape
  badChecksum.checksum = (badChecksum.checksum!.startsWith('0') ? '1' : '0') + badChecksum.checksum!.slice(1)
  const checksumDir = join(dir, 'checksum')
  mkdirSync(checksumDir)
  const checksumFile = join(checksumDir, 'enroll.json')
  writeFileSync(checksumFile, JSON.stringify(badChecksum), 'utf8')
  const checksumBytes = readFileSync(checksumFile)
  assert.throws(() => new EnrollService({ file: checksumFile, now: () => now }), EnrollPersistenceError)
  assert.deepEqual(readFileSync(checksumFile), checksumBytes)

  // 2) 快照内容被篡改但未更新校验和：同样拒绝
  const tampered = JSON.parse(goodSnapshot) as SnapshotShape
  tampered.systems[0]!.courses[0].roster = ['EVIL']
  const tamperDir = join(dir, 'tamper')
  mkdirSync(tamperDir)
  const tamperFile = join(tamperDir, 'enroll.json')
  writeFileSync(tamperFile, JSON.stringify(tampered), 'utf8')
  const tamperBytes = readFileSync(tamperFile)
  assert.throws(() => new EnrollService({ file: tamperFile, now: () => now }), EnrollPersistenceError)
  assert.deepEqual(readFileSync(tamperFile), tamperBytes)

  // 3) 旧 v2 快照没有 checksum 字段仍可加载
  const oldV2 = JSON.parse(goodSnapshot) as SnapshotShape
  delete oldV2.checksum
  const oldDir = join(dir, 'old-v2')
  mkdirSync(oldDir)
  const oldFile = join(oldDir, 'enroll.json')
  writeFileSync(oldFile, JSON.stringify(oldV2), 'utf8')
  const oldService = new EnrollService({ file: oldFile, now: () => now, persistence: NO_TIMERS })
  assert.deepEqual(oldService.adminSnapshot(sys.id)!.courses[0]!.roster, ['S001'])
  oldService.close()

  // 生成包含两条记录的真实 WAL 供后续损坏测试
  const liveDir = join(dir, 'live')
  mkdirSync(liveDir)
  const liveFile = join(liveDir, 'enroll.json')
  writeFileSync(liveFile, goodSnapshot, 'utf8')
  const live = new EnrollService({
    file: liveFile, now: () => now,
    persistence: { ...NO_TIMERS, compactAfterRecords: 10_000, compactAfterBytes: 10_000_000 },
  })
  await live.addCourse(sys.id, { id: 'c2', title: '第二门课', capacity: 1 })
  await live.addCourse(sys.id, { id: 'c3', title: '第三门课', capacity: 1 })
  const walPath = enrollWalPathFor(liveFile)
  const walTwoLines = readFileSync(walPath, 'utf8')
  assert.equal(walTwoLines.trim().split('\n').length, 2)
  const walLines = walTwoLines.trim().split('\n')
  const snapshotBytes = readFileSync(liveFile)

  const makeWalCase = (name: string, walContent: string): string => {
    const caseDir = join(dir, name)
    mkdirSync(caseDir)
    const caseFile = join(caseDir, 'enroll.json')
    writeFileSync(caseFile, snapshotBytes)
    const caseWal = enrollWalPathFor(caseFile)
    writeFileSync(caseWal, walContent, 'utf8')
    return caseFile
  }

  // 4) WAL 记录校验和不匹配：拒绝且不改动快照/WAL
  const walRecord = JSON.parse(walLines[0]!) as { checksum: string; [key: string]: unknown }
  walRecord.checksum = (walRecord.checksum.startsWith('0') ? '1' : '0') + walRecord.checksum.slice(1)
  const badWalChecksum = makeWalCase('wal-checksum', JSON.stringify(walRecord) + '\n' + walLines[1]! + '\n')
  const badWalPath = enrollWalPathFor(badWalChecksum)
  const badWalBytes = readFileSync(badWalPath)
  assert.throws(
    () => new EnrollService({ file: badWalChecksum, now: () => now }),
    EnrollPersistenceError,
  )
  assert.deepEqual(readFileSync(badWalPath), badWalBytes)
  assert.deepEqual(readFileSync(badWalChecksum), snapshotBytes)

  // 5) 非末尾记录格式损坏（完整换行行）：拒绝且保留文件
  const malformedMid = makeWalCase('wal-mid', '{"not":"a record"}\n' + walLines[0]! + '\n')
  const malformedMidWal = enrollWalPathFor(malformedMid)
  const malformedMidBytes = readFileSync(malformedMidWal)
  assert.throws(
    () => new EnrollService({ file: malformedMid, now: () => now }),
    EnrollPersistenceError,
  )
  assert.deepEqual(readFileSync(malformedMidWal), malformedMidBytes)

  // 6) 末尾完整行损坏（带换行）不是残行，也必须拒绝且不截断
  const malformedTail = makeWalCase('wal-tail', walTwoLines + '{"v":1,"seq":3,"ops":[]}\n')
  const malformedTailWal = enrollWalPathFor(malformedTail)
  const malformedTailBytes = readFileSync(malformedTailWal)
  assert.throws(
    () => new EnrollService({ file: malformedTail, now: () => now }),
    EnrollPersistenceError,
  )
  assert.deepEqual(readFileSync(malformedTailWal), malformedTailBytes)

  // 7) 旧 v2 无校验和 + 合法 WAL 仍能正常重放
  const oldBase = makeWalCase('old-v2-wal', walTwoLines)
  const oldBaseSnapshot = readSnapshot(oldBase)
  delete oldBaseSnapshot.checksum
  writeFileSync(oldBase, JSON.stringify(oldBaseSnapshot), 'utf8')
  const oldReplayed = new EnrollService({ file: oldBase, now: () => now, persistence: NO_TIMERS })
  assert.deepEqual(
    oldReplayed.adminSnapshot(sys.id)!.courses.map((course) => course.id),
    ['c1', 'c2', 'c3'],
  )
})

test('WAL 末尾半行残行：截断/忽略残行、保留已提交记录并允许继续追加', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-wal-torn-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const walPath = enrollWalPathFor(file)
  const now = 1_700_000_000_000

  const s1 = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  const sys = s1.createSystem({
    title: '残行测试', courses: [{ id: 'c1', title: '课程', capacity: 2 }],
  }, OWNER_HASH)
  await s1.startSystem(sys.id)
  await s1.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  const committed = readFileSync(walPath)
  assert.equal(committed.toString('utf8').trim().split('\n').length, 2)

  // 在末尾追加崩溃时未写完的半行记录（无换行、JSON 不完整）
  const tornSuffix = Buffer.from('{"v":1,"seq":3,"ops":[{"type":"putNonce","key":"')
  writeFileSync(walPath, Buffer.concat([committed, tornSuffix]))

  const s2 = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  assert.equal(s2.getSystem(sys.id)!.phase, 'open')
  assert.deepEqual(s2.adminSnapshot(sys.id)!.courses[0]!.roster, ['S001'])
  assert.deepEqual(readFileSync(walPath), committed, '残行应被截断到已提交记录末尾，不丢已提交记录')

  const n2 = nonce()
  assert.equal((await s2.enroll(sys.id, { courseId: 'c1', studentId: 'S002', nonce: n2 })).ok, true)
  const s3 = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  assert.deepEqual(s3.adminSnapshot(sys.id)!.courses[0]!.roster, ['S001', 'S002'])

  // 合法但缺少末尾换行的最后一条记录：视为已提交记录保留，下一次追加不能把两条记录粘在一起
  const withNewline = readFileSync(walPath)
  writeFileSync(walPath, withNewline.subarray(0, withNewline.length - 1))
  const s4 = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  assert.deepEqual(s4.adminSnapshot(sys.id)!.courses[0]!.roster, ['S001', 'S002'])
  await s4.updateCourse(sys.id, 'c1', { capacity: 3 })
  const s5 = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  assert.equal(s5.adminSnapshot(sys.id)!.courses[0]!.capacity, 3)
  assert.deepEqual(s5.adminSnapshot(sys.id)!.courses[0]!.roster, ['S001', 'S002'])
  s5.close()
  assert.equal(existsSync(walPath), false)
  assertSnapshotChecksum(readSnapshot(file))

  // 仅有残行（快照后首次写入中途崩溃）也能恢复并截断为空日志
  const onlyTornDir = join(dir, 'only-torn')
  mkdirSync(onlyTornDir)
  const onlyTornFile = join(onlyTornDir, 'enroll.json')
  const fresh = new EnrollService({ file: onlyTornFile, now: () => now, persistence: NO_TIMERS })
  const freshSys = fresh.createSystem({ title: '仅残行' }, OWNER_HASH)
  const freshWal = enrollWalPathFor(onlyTornFile)
  writeFileSync(freshWal, '{"v":1,"seq":2', 'utf8')
  const recovered = new EnrollService({ file: onlyTornFile, now: () => now, persistence: NO_TIMERS })
  assert.equal(recovered.getSystem(freshSys.id)!.phase, 'pending')
  assert.equal(statSync(freshWal).size, 0, '仅有残行时截断为空文件')
  await recovered.startSystem(freshSys.id)
  const after = new EnrollService({ file: onlyTornFile, now: () => now, persistence: NO_TIMERS })
  assert.equal(after.getSystem(freshSys.id)!.phase, 'open')
})

test('压实：记录数/字节数/空闲/周期与关闭触发，快照带校验和并清理 WAL', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-wal-compact-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = 1_700_000_000_000

  // 记录数触发
  {
    const sub = join(dir, 'records')
    mkdirSync(sub)
    const file = join(sub, 'enroll.json')
    const walPath = enrollWalPathFor(file)
    const svc = new EnrollService({
      file, now: () => now,
      persistence: { compactAfterRecords: 3, idleCompactMs: 0, compactIntervalMs: 0 },
    })
    const sys = svc.createSystem({
      title: '记录数压实', courses: [{ id: 'c1', title: '课程', capacity: 2 }],
    }, OWNER_HASH)
    assert.equal(existsSync(walPath), false, '首次保存直接写快照')
    assertSnapshotChecksum(readSnapshot(file))
    await svc.startSystem(sys.id) // record 1
    await svc.addCourse(sys.id, { id: 'c2', title: '课二', capacity: 1 }) // record 2
    assert.ok(statSync(walPath).size > 0)
    assert.equal(readSnapshot(file).systems[0]!.phase, 'pending', '未到阈值不压实')
    await svc.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() }) // record 3 -> compact
    assert.equal(existsSync(walPath), false, '达到记录数阈值后压实并删除 WAL')
    const snapshot = readSnapshot(file)
    assertSnapshotChecksum(snapshot)
    assert.equal(snapshot.systems[0]!.phase, 'open')
    assert.deepEqual(snapshot.systems[0]!.courses[0].roster, ['S001'])
    assert.equal(snapshot.nonces.length, 1)
    // 之后继续变更重新产生 WAL；显式关闭时再次压实
    await svc.addCourse(sys.id, { id: 'c3', title: '课三', capacity: 1 })
    assert.ok(existsSync(walPath))
    svc.close()
    assert.equal(existsSync(walPath), false, '关闭时压实')
    const afterClose = readSnapshot(file)
    assertSnapshotChecksum(afterClose)
    assert.deepEqual(afterClose.systems[0]!.courses.map((course: { id: string }) => course.id), ['c1', 'c2', 'c3'])
  }

  // 字节数触发
  {
    const sub = join(dir, 'bytes')
    mkdirSync(sub)
    const file = join(sub, 'enroll.json')
    const walPath = enrollWalPathFor(file)
    const svc = new EnrollService({
      file, now: () => now,
      persistence: { compactAfterBytes: 64, compactAfterRecords: 10_000, idleCompactMs: 0, compactIntervalMs: 0 },
    })
    const sys = svc.createSystem({ title: '字节数压实' }, OWNER_HASH)
    await svc.startSystem(sys.id)
    assert.equal(existsSync(walPath), false, '达到字节阈值后压实')
    const snapshot = readSnapshot(file)
    assertSnapshotChecksum(snapshot)
    assert.equal(snapshot.systems[0]!.phase, 'open')
    svc.close()
  }

  // 空闲压实
  {
    const sub = join(dir, 'idle')
    mkdirSync(sub)
    const file = join(sub, 'enroll.json')
    const walPath = enrollWalPathFor(file)
    const svc = new EnrollService({
      file, now: () => now,
      persistence: { idleCompactMs: 25, compactAfterRecords: 10_000, compactIntervalMs: 0 },
    })
    t.after(() => svc.close())
    const sys = svc.createSystem({ title: '空闲压实' }, OWNER_HASH)
    await svc.startSystem(sys.id)
    assert.ok(existsSync(walPath))
    await waitFor(() => !existsSync(walPath), '空闲压实清理 WAL')
    const snapshot = readSnapshot(file)
    assertSnapshotChecksum(snapshot)
    assert.equal(snapshot.systems[0]!.phase, 'open')
  }

  // 周期压实
  {
    const sub = join(dir, 'periodic')
    mkdirSync(sub)
    const file = join(sub, 'enroll.json')
    const walPath = enrollWalPathFor(file)
    const svc = new EnrollService({
      file, now: () => now,
      persistence: { compactIntervalMs: 25, compactAfterRecords: 10_000, idleCompactMs: 0 },
    })
    t.after(() => svc.close())
    const sys = svc.createSystem({ title: '周期压实' }, OWNER_HASH)
    await svc.startSystem(sys.id)
    assert.ok(existsSync(walPath))
    await waitFor(() => !existsSync(walPath), '周期压实清理 WAL')
    assert.equal(readSnapshot(file).systems[0]!.phase, 'open')
    assertSnapshotChecksum(readSnapshot(file))
  }
})

test('压实失败保留可恢复 WAL；WAL 追加失败回滚内存且恢复后可重试同一 nonce', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-wal-fail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = 1_700_000_000_000

  // 压实失败：快照替换失败时 WAL 保留，崩溃恢复后变更仍然存在
  {
    const sub = join(dir, 'compact-fail')
    mkdirSync(sub)
    const file = join(sub, 'enroll.json')
    const walPath = enrollWalPathFor(file)
    const svc = new EnrollService({
      file, now: () => now,
      persistence: { compactAfterRecords: 2, idleCompactMs: 0, compactIntervalMs: 0 },
    })
    const sys = svc.createSystem({
      title: '压实失败', courses: [{ id: 'c1', title: '课程', capacity: 2 }],
    }, OWNER_HASH)
    await svc.startSystem(sys.id) // WAL record 1
    const snapshotBefore = readFileSync(file)
    rmSync(file)
    mkdirSync(file) // 把快照路径变成目录，原子替换必然失败
    const result = await svc.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
    assert.equal(result.ok, true, 'WAL 已 fsync，压实失败不应让已持久化变更失败')
    assert.equal(statSync(file).isDirectory(), true, '快照替换失败（目录未被覆盖）')
    assert.ok(existsSync(walPath), '压实失败必须保留 WAL')
    assert.ok(statSync(walPath).size > 0)
    // 模拟运维修复快照路径后重启
    rmSync(file, { recursive: true, force: true })
    writeFileSync(file, snapshotBefore)
    const recovered = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
    assert.equal(recovered.getSystem(sys.id)!.phase, 'open')
    assert.deepEqual(recovered.adminSnapshot(sys.id)!.courses[0]!.roster, ['S001'])
  }

  // WAL 追加失败：回滚内存并保留原 WAL 状态，恢复目录后同一 nonce 可重试且不产生幂等重放
  {
    const sub = join(dir, 'append-fail')
    const storeDir = join(sub, 'store')
    mkdirSync(storeDir, { recursive: true })
    const file = join(storeDir, 'enroll.json')
    const svc = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
    const sys = svc.createSystem({
      title: '追加失败', courses: [{ id: 'c1', title: '课程', capacity: 2 }],
    }, OWNER_HASH)
    await svc.startSystem(sys.id)
    const backup = join(sub, 'store-backup')
    renameSync(storeDir, backup)
    writeFileSync(storeDir, 'blocker', 'utf8')
    const n = nonce()
    await assert.rejects(
      () => svc.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: n }),
      EnrollPersistenceError,
    )
    assert.equal(svc.adminSnapshot(sys.id)!.courses[0]!.used, 0, '失败后名单回滚')
    assert.equal(svc.adminSnapshot(sys.id)!.version, 1)
    rmSync(storeDir, { force: true })
    renameSync(backup, storeDir)
    const retry = await svc.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: n })
    assert.equal(retry.ok, true)
    assert.equal(retry.idempotent, undefined, '失败时写入的 nonce 已回滚')
    svc.close()
    assert.equal(existsSync(enrollWalPathFor(file)), false)
    const snapshot = readSnapshot(file)
    assertSnapshotChecksum(snapshot)
    assert.deepEqual(snapshot.systems[0]!.courses[0].roster, ['S001'])
    assert.equal(snapshot.nonces.length, 1)
  }
})

test('候补队列从旧快照升级，WAL 重放保留排名、递补与幂等，写入失败整笔回滚', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-waitlist-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const wal = enrollWalPathFor(file)
  const options = { file, persistence: NO_TIMERS }
  const initial = new EnrollService(options)
  const { id } = initial.createSystem({ title: '课程', courses: [{ id: 'c1', title: '课', capacity: 1 }] }, OWNER_HASH)
  await initial.startSystem(id)
  initial.close()
  const legacy = readSnapshot(file)
  delete legacy.systems[0]!.courses[0].waitlist
  delete legacy.checksum
  writeFileSync(file, JSON.stringify(legacy))
  const first = new EnrollService(options)
  assert.deepEqual(first.adminSnapshot(id)!.courses[0]!.waitlist, [])
  const input = (studentId: string) => ({ studentId, courseId: 'c1', nonce: nonce() })
  await first.enroll(id, input('A'))
  const b = input('B')
  await first.joinWaitlist(id, b)
  await first.joinWaitlist(id, input('C'))
  // 用未压实的文件构造崩溃后的副本，再关闭原服务，避免同时写同一目录。
  const rawSnapshot = readFileSync(file)
  const rawWal = readFileSync(wal)
  first.close()
  writeFileSync(file, rawSnapshot)
  writeFileSync(wal, rawWal)
  const second = new EnrollService(options)
  const before = second.adminSnapshot(id)!
  assert.deepEqual(before.courses[0]!.waitlist, ['B', 'C'])
  const replay = await second.joinWaitlist(id, b)
  assert.equal(replay.idempotent, true)
  assert.equal(replay.position, 1)
  const events: string[] = []
  second.subscribe(sid => events.push(sid))
  const drop = input('A')
  renameSync(wal, wal + '.backup')
  mkdirSync(wal)
  await assert.rejects(second.drop(id, drop), EnrollPersistenceError)
  await assert.rejects(second.updateCourse(id, 'c1', { capacity: 3 }), EnrollPersistenceError)
  assert.deepEqual(second.adminSnapshot(id), before)
  assert.deepEqual(events, [])
  rmSync(wal, { recursive: true })
  renameSync(wal + '.backup', wal)
  const retry = await second.drop(id, drop)
  assert.equal(retry.ok, true)
  assert.equal(retry.idempotent, undefined)
  assert.deepEqual(events, [id])
  second.close()
  const final = new EnrollService(options)
  assert.deepEqual(final.adminSnapshot(id)!.courses[0]!.roster, ['B'])
  assert.deepEqual(final.adminSnapshot(id)!.courses[0]!.waitlist, ['C'])
  assert.equal((await final.drop(id, drop)).idempotent, true)
  final.close()
  const damaged = readSnapshot(file)
  delete damaged.checksum
  damaged.systems[0]!.courses[0].waitlist.push('B')
  writeFileSync(file, JSON.stringify(damaged))
  assert.throws(() => new EnrollService(options), EnrollPersistenceError, '拒绝同一学生既占座又候补的损坏文件')
})

test('定时结束：快照与 WAL 持久化 closeAt，自动关闭可重放；旧数据缺少 closeAt 仍校验通过并视为 null', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-close-persist-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const origin = 1_700_000_000_000
  let now = origin
  const PERSIST = { idleCompactMs: 0, compactIntervalMs: 0 }

  // 1) 压实快照记录 closeAt，校验和覆盖原始载荷
  {
    const sub = join(dir, 'snapshot')
    mkdirSync(sub)
    const snapFile = join(sub, 'enroll.json')
    const svc = new EnrollService({ file: snapFile, now: () => now, persistence: PERSIST })
    const sys = svc.createSystem({ title: '快照 closeAt' }, OWNER_HASH)
    await svc.scheduleClose(sys.id, { closeAt: origin + 30_000 })
    svc.close()
    const snapshot = readSnapshot(snapFile)
    assertSnapshotChecksum(snapshot)
    assert.equal(snapshot.systems[0]!.closeAt, origin + 30_000)
    const reloaded = new EnrollService({ file: snapFile, now: () => now, persistence: PERSIST })
    assert.equal(reloaded.getSystem(sys.id)!.closeAt, origin + 30_000)
    assert.equal(reloaded.publicSnapshot(sys.id)!.system.closeAt, origin + 30_000)
    reloaded.close()
  }

  // 2) WAL 记录 closeAt，崩溃重启重放；到点自动关闭写入 WAL 并可再次重放
  {
    const sub = join(dir, 'wal')
    mkdirSync(sub)
    const walFile = join(sub, 'enroll.json')
    const svc = new EnrollService({ file: walFile, now: () => now, persistence: PERSIST })
    const sys = svc.createSystem({
      title: 'WAL closeAt', courses: [{ id: 'c1', title: '课程', capacity: 1 }],
    }, OWNER_HASH)
    assert.equal(readSnapshot(walFile).systems[0]!.closeAt, null, '首次保存快照 write closeAt=null')
    const closeAt = origin + 10_000
    await svc.scheduleClose(sys.id, { closeAt })
    await svc.startSystem(sys.id)
    const walPath = enrollWalPathFor(walFile)
    assert.equal(existsSync(walPath), true)
    assert.equal(
      readFileSync(walPath, 'utf8').includes(`"closeAt":${closeAt}`),
      true,
      'WAL 载荷应序列化 closeAt',
    )

    const replayed = new EnrollService({ file: walFile, now: () => now, persistence: PERSIST })
    assert.equal(replayed.getSystem(sys.id)!.phase, 'open')
    assert.equal(replayed.getSystem(sys.id)!.closeAt, closeAt)
    assert.equal(replayed.getSystem(sys.id)!.startedAt, origin)

    now = closeAt
    await replayed.processDueSchedules()
    assert.equal(readSnapshot(walFile).systems[0]!.phase, 'pending', '自动关闭尚未压实进快照')
    const afterRestart = new EnrollService({ file: walFile, now: () => now, persistence: PERSIST })
    const restored = afterRestart.getSystem(sys.id)!
    assert.equal(restored.phase, 'closed')
    assert.equal(restored.closedAt, closeAt)
    assert.equal(restored.closeAt, null)
    assert.equal(restored.startedAt, origin)
    afterRestart.close()
    assert.equal(existsSync(walPath), false, '关闭压实清理 WAL')
    const compacted = readSnapshot(walFile)
    assertSnapshotChecksum(compacted)
    assert.equal(compacted.systems[0]!.phase, 'closed')
    assert.equal(compacted.systems[0]!.closedAt, closeAt)
    assert.equal(compacted.systems[0]!.closeAt, null)

    // 3) 旧版快照/WAL 缺少 closeAt：校验和按原载荷仍通过，解析缺省为 null
    const legacySnapshot = JSON.parse(JSON.stringify(compacted)) as SnapshotShape
    legacySnapshot.systems[0]!.phase = 'open'
    legacySnapshot.systems[0]!.closedAt = null
    legacySnapshot.systems[0]!.startedAt = origin
    delete legacySnapshot.systems[0]!.closeAt
    legacySnapshot.checksum = sha256Hex(stableStringify({
      version: 2, systems: legacySnapshot.systems, nonces: legacySnapshot.nonces,
    }))
    const legacyDir = join(dir, 'legacy')
    mkdirSync(legacyDir)
    const legacyFile = join(legacyDir, 'enroll.json')
    writeFileSync(legacyFile, JSON.stringify(legacySnapshot), 'utf8')

    const legacyLoaded = new EnrollService({ file: legacyFile, now: () => now, persistence: PERSIST })
    const legacySystem = legacyLoaded.getSystem(sys.id)!
    assert.equal(legacySystem.phase, 'open')
    assert.equal(legacySystem.closeAt, null, '旧快照缺少 closeAt 视为未设置')
    assert.equal(legacySystem.startedAt, origin)
    legacyLoaded.close()

    const walSystem = JSON.parse(JSON.stringify(legacySnapshot.systems[0])) as Record<string, unknown>
    walSystem.title = '旧 WAL 更新'
    walSystem.stateVersion = Number(walSystem.stateVersion ?? 0) + 1
    walSystem.updatedAt = origin + 1
    const ops = [{ type: 'putSystem', system: walSystem }]
    const legacyWal = { v: 1, seq: 1, ops, checksum: sha256Hex(stableStringify({ v: 1, seq: 1, ops })) }
    writeFileSync(enrollWalPathFor(legacyFile), `${JSON.stringify(legacyWal)}\n`, 'utf8')
    const legacyReplayed = new EnrollService({ file: legacyFile, now: () => now, persistence: PERSIST })
    const replayedSys = legacyReplayed.getSystem(sys.id)!
    assert.equal(replayedSys.title, '旧 WAL 更新')
    assert.equal(replayedSys.closeAt, null, '旧 WAL 缺少 closeAt 视为未设置')
    assert.equal(replayedSys.phase, 'open')
    legacyReplayed.close()
  }
})
