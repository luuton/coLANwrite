import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import { ENROLL_IDENTITY_TTL_MS, ENROLL_NONCE_TTL_MS } from '@colanwrite/shared/enroll'
import type { EnrollIdentityVerifier } from '../src/enroll.ts'
import {
  EnrollConflictError, EnrollNotFoundError, EnrollPersistenceError, EnrollService,
  EnrollValidationError,
} from '../src/enroll.ts'

const OWNER_TOKEN = 'a'.repeat(64)
const OWNER_HASH = await hashPassword(OWNER_TOKEN)
const OTHER_OWNER_TOKEN = 'b'.repeat(64)
const OTHER_OWNER_HASH = await hashPassword(OTHER_OWNER_TOKEN)

let nonceSeq = 0
function nonce(): string {
  nonceSeq += 1
  return `nonce_${String(nonceSeq).padStart(6, '0')}_${Math.random().toString(36).slice(2, 8)}`
}

async function memoryService(capacity: number, extra: { id: string; title: string; capacity: number }[] = []) {
  const service = new EnrollService({ now: () => 1_700_000_000_000 })
  const system = service.createSystem({
    title: '测试选课系统',
    courses: [{ id: 'c1', title: '并发抢课', capacity }, ...extra],
  }, OWNER_HASH)
  await service.startSystem(system.id)
  return { service, systemId: system.id }
}

test('满员后显式候补。同一身份不可重复排队，退课与扩容按顺序递补且无瞬时空位', async t => {
  const { service, systemId } = await memoryService(1)
  t.after(() => service.close())
  const input = (studentId: string) => ({ studentId, courseId: 'c1', nonce: nonce() })
  const course = () => service.adminSnapshot(systemId)!.courses[0]!
  assert.equal((await service.joinWaitlist(systemId, input('A'))).reason, 'SEATS_AVAILABLE')
  assert.equal((await service.enroll(systemId, input('A'))).ok, true)
  assert.equal((await service.joinWaitlist(systemId, input('A'))).reason, 'DUPLICATE')
  assert.equal((await service.enroll(systemId, input('B'))).reason, 'FULL')
  assert.deepEqual(course().waitlist, [])
  const first = input('B')
  const [joined, replay, duplicate] = await Promise.all([
    service.joinWaitlist(systemId, first),
    service.joinWaitlist(systemId, first),
    service.joinWaitlist(systemId, input('B')),
  ])
  assert.equal(joined.position, 1)
  assert.deepEqual(replay, { ...joined, idempotent: true })
  assert.equal(duplicate.reason, 'ALREADY_WAITING')
  assert.equal((await service.cancelWaitlist(systemId, first)).reason, 'NONCE_REUSED')
  const next = Array.from({ length: 24 }, (_, i) => 'S' + i)
  const results = await Promise.all(next.map(id => service.joinWaitlist(systemId, input(id))))
  assert.deepEqual(results.map(r => r.position), next.map((_, i) => i + 2))
  assert.deepEqual(course().waitlist, ['B', ...next])
  course().waitlist!.pop()
  assert.equal(course().waitlist!.length, 25, '管理快照不可修改服务内存')
  const events: number[] = []
  service.subscribe(() => { events.push(course().remaining) })
  const [dropped, newcomer, staleCancel] = await Promise.all([
    service.drop(systemId, input('A')),
    service.enroll(systemId, input('Late')),
    service.cancelWaitlist(systemId, input('B')),
  ])
  assert.equal(dropped.used, 1)
  assert.equal(newcomer.reason, 'FULL')
  assert.equal(staleCancel.reason, 'NOT_WAITING')
  assert.deepEqual(course().roster, ['B'])
  assert.deepEqual(events, [0])
  assert.equal((await service.cancelWaitlist(systemId, input('S1'))).position, null)
  await service.removeWaitlistedStudent(systemId, { studentId: 'S0', courseId: 'c1' })
  const expanded = await service.updateCourse(systemId, 'c1', { capacity: 4 })
  assert.deepEqual(expanded.roster, ['B', 'S2', 'S3', 'S4'])
  assert.deepEqual(expanded.waitlist, next.slice(5))
  assert.deepEqual(events, [0, 0, 0, 0])
  await Promise.all(expanded.roster.map(id => service.drop(systemId, input(id))))
  assert.deepEqual(course().roster, next.slice(5, 9))
  assert.deepEqual(course().waitlist, next.slice(9))
})

test('候补遵守生命周期和实时资格，规则收紧时移除失去资格者，结束后冻结队列', async t => {
  const service = new EnrollService()
  t.after(() => service.close())
  const { id } = service.createSystem({
    title: '班级', courses: [{ id: 'c1', title: '课程', capacity: 1 }],
  }, OWNER_HASH)
  const input = (studentId: string) => ({ studentId, courseId: 'c1', nonce: nonce() })
  assert.equal((await service.joinWaitlist(id, input('S1'))).reason, 'NOT_STARTED')
  await service.startSystem(id)
  await service.enroll(id, input('S1'))
  for (const sid of ['S2', 'X3', 'S4', 'S5']) await service.joinWaitlist(id, input(sid))
  await service.setStudentIdRule(id, { pattern: '^S[0-9]$' })
  assert.deepEqual(service.adminSnapshot(id)!.courses[0]!.waitlist, ['S2', 'S4', 'S5'])
  await service.setStudentIdRule(id, { allowedStudentIds: ['S4', 'S5'] })
  assert.equal((await service.joinWaitlist(id, input('S2'))).reason, 'NOT_ELIGIBLE')
  assert.equal((await service.drop(id, input('S1'))).ok, true)
  assert.deepEqual(service.adminSnapshot(id)!.courses[0]!.roster, ['S4'])
  await service.closeSystem(id)
  assert.equal((await service.cancelWaitlist(id, input('S5'))).reason, 'CLOSED')
  assert.equal((await service.joinWaitlist(id, input('S2'))).reason, 'CLOSED')
  await assert.rejects(service.removeWaitlistedStudent(id, input('S5')), EnrollConflictError)
  const changed = await service.updateCourse(id, 'c1', { capacity: 2 })
  assert.deepEqual(changed.roster, ['S4'])
  assert.deepEqual(changed.waitlist, ['S5'])
})

test('F15 验收：容量 10、50 人并发抢课恰好 10 人成功且不超额，公开快照不含名单', async () => {
  const { service, systemId } = await memoryService(10)
  const requests = Array.from({ length: 50 }, (_, i) => service.enroll(systemId, {
    courseId: 'c1',
    studentId: `S${String(i + 1).padStart(3, '0')}`,
    nonce: nonce(),
  }))
  const results = await Promise.all(requests)
  const ok = results.filter((r) => r.ok)
  assert.equal(ok.length, 10, '只能有 10 个成功')
  assert.equal(results.filter((r) => r.reason === 'FULL').length, 40)
  assert.deepEqual(ok.map((r) => r.seat).sort((a, b) => a! - b!), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.equal(new Set(ok.map((r) => r.studentId)).size, 10)

  const admin = service.adminSnapshot(systemId)!
  const adminCourse = admin.courses[0]!
  assert.equal(adminCourse.used, 10)
  assert.equal(adminCourse.remaining, 0)
  assert.equal(adminCourse.roster.length, 10)
  assert.equal(adminCourse.version, 10)
  assert.equal(new Set(adminCourse.roster).size, 10)

  const publicState = service.publicSnapshot(systemId)!
  assert.equal(publicState.courses[0]!.used, 10)
  assert.equal(publicState.courses[0]!.remaining, 0)
  assert.equal(publicState.courses[0]!.version, 10)
  assert.equal('roster' in publicState.courses[0]!, false)
  assert.equal(JSON.stringify(publicState).includes('S001'), false, '公开快照不能泄漏任何学号')
  assert.equal(publicState.viewer, null)
  assert.equal(service.getSystem(systemId)!.title, '测试选课系统')
  assert.equal(JSON.stringify(service.getSystem(systemId)).includes(OWNER_HASH), false, '公开系统信息不含凭证摘要')
  assert.equal(await service.verifyOwner(systemId, OWNER_TOKEN), true)
  assert.equal(await service.verifyOwner(systemId, 'b'.repeat(64)), false)
})

test('同一学生重复提交（并发与串行）都只记 1 次，nonce 重放返回缓存结果', async () => {
  const { service, systemId } = await memoryService(5)
  const firstNonce = nonce()
  const first = await service.enroll(systemId, { courseId: 'c1', studentId: 'S001', nonce: firstNonce })
  assert.deepEqual({ ok: first.ok, seat: first.seat, version: first.version, used: first.used }, {
    ok: true, seat: 1, version: 1, used: 1,
  })

  const replay = await service.enroll(systemId, { courseId: 'c1', studentId: 'S001', nonce: firstNonce })
  assert.equal(replay.ok, true)
  assert.equal(replay.idempotent, true)
  assert.equal(replay.seat, 1)
  assert.equal(replay.version, 1)
  assert.equal(service.adminSnapshot(systemId)!.courses[0]!.used, 1)

  const duplicate = await service.enroll(systemId, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.reason, 'DUPLICATE')
  assert.equal(duplicate.seat, 1)
  assert.equal(duplicate.version, 1)

  const reused = await service.enroll(systemId, { courseId: 'c1', studentId: 'S002', nonce: firstNonce })
  assert.equal(reused.ok, false)
  assert.equal(reused.reason, 'NONCE_REUSED')
  assert.equal(service.adminSnapshot(systemId)!.courses[0]!.used, 1)

  const burst = await Promise.all(Array.from({ length: 20 }, () => service.enroll(systemId, {
    courseId: 'c1', studentId: 'S002', nonce: nonce(),
  })))
  assert.equal(burst.filter((r) => r.ok).length, 1)
  assert.equal(burst.filter((r) => r.reason === 'DUPLICATE').length, 19)
  assert.equal(service.adminSnapshot(systemId)!.courses[0]!.used, 2)
})

test('退课与重新选课：缓存幂等、剩余名额、NOT_ENROLLED / COURSE_NOT_FOUND / NOT_FOUND', async () => {
  const { service, systemId } = await memoryService(3)
  const firstEnrollNonce = nonce()
  const enroll = await service.enroll(systemId, { courseId: 'c1', studentId: 'S001', nonce: firstEnrollNonce })
  assert.equal(enroll.seat, 1)
  await service.enroll(systemId, { courseId: 'c1', studentId: 'S002', nonce: nonce() })

  const dropNonce = nonce()
  const drop = await service.drop(systemId, { courseId: 'c1', studentId: 'S001', nonce: dropNonce })
  assert.deepEqual({ ok: drop.ok, seat: drop.seat, version: drop.version, used: drop.used }, {
    ok: true, seat: null, version: 3, used: 1,
  })
  const dropReplay = await service.drop(systemId, { courseId: 'c1', studentId: 'S001', nonce: dropNonce })
  assert.equal(dropReplay.ok, true)
  assert.equal(dropReplay.idempotent, true)
  assert.equal(dropReplay.used, 1)
  assert.equal(service.adminSnapshot(systemId)!.courses[0]!.used, 1)

  const notEnrolled = await service.drop(systemId, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(notEnrolled.ok, false)
  assert.equal(notEnrolled.reason, 'NOT_ENROLLED')
  assert.equal(notEnrolled.used, 1)

  const reEnroll = await service.enroll(systemId, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(reEnroll.ok, true)
  assert.equal(reEnroll.version, 4)
  assert.equal(reEnroll.used, 2)
  assert.equal(service.adminSnapshot(systemId)!.courses[0]!.roster[1], 'S001')

  // 退课后再用旧选课 nonce 重放：只返回原缓存结果，不重新把人塞入名单
  const replayOldEnroll = await service.enroll(systemId, { courseId: 'c1', studentId: 'S001', nonce: firstEnrollNonce })
  assert.equal(replayOldEnroll.ok, true)
  assert.equal(replayOldEnroll.idempotent, true)
  assert.equal(service.adminSnapshot(systemId)!.courses[0]!.used, 2)
  assert.equal(service.adminSnapshot(systemId)!.courses[0]!.version, 4)

  // 退课允许同课程另一学生复用其 nonce 吗？不允许
  const sameDropNonce = await service.drop(systemId, { courseId: 'c1', studentId: 'S002', nonce: dropNonce })
  assert.equal(sameDropNonce.ok, false)
  assert.equal(sameDropNonce.reason, 'NONCE_REUSED')

  const missing = await service.enroll(systemId, { courseId: 'nope', studentId: 'S001', nonce: nonce() })
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'COURSE_NOT_FOUND')
  const missingDrop = await service.drop(systemId, { courseId: 'nope', studentId: 'S001', nonce: nonce() })
  assert.equal(missingDrop.reason, 'COURSE_NOT_FOUND')

  const noSystem = await service.enroll('ZZZZZZ', { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(noSystem.ok, false)
  assert.equal(noSystem.reason, 'SYSTEM_NOT_FOUND')
  assert.equal(service.publicSnapshot('ZZZZZZ'), null)
  assert.equal(service.adminSnapshot('ZZZZZZ'), null)
  assert.equal(await service.verifyOwner('ZZZZZZ', OWNER_TOKEN), false)
})

test('输入校验：学号/显示名规范化、非法 nonce、未知字段拒绝；课程容量边界', async () => {
  const { service, systemId } = await memoryService(2)
  for (const input of [
    { courseId: 'c1', studentId: '  ', nonce: nonce() },
    { courseId: 'c1', studentId: 'S001', nonce: 'bad nonce' },
    { courseId: 'c1', studentId: 'bad id', nonce: nonce() },
    { courseId: 'Bad', studentId: 'S001', nonce: nonce() },
  ]) {
    const result = await service.enroll(systemId, input)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'INVALID')
  }
  const dropped = await service.drop(systemId, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(dropped.ok, false)
  assert.equal(dropped.reason, 'NOT_ENROLLED')

  const whitespace = await service.enroll(systemId, { courseId: 'c1', studentId: ' S001 ', nonce: nonce() })
  assert.equal(whitespace.ok, true)
  assert.equal(whitespace.studentId, 'S001')
  assert.equal(service.adminSnapshot(systemId)!.courses[0]!.roster[0], 'S001')

  assert.throws(() => service.createSystem({
    title: 'x', courses: [{ id: 'bad id', title: 'x', capacity: 1 }],
  }, OWNER_HASH), EnrollValidationError)
  assert.throws(() => service.createSystem({
    title: 'x', courses: [{ id: 'c1', title: 'x', capacity: 0 }],
  }, OWNER_HASH), EnrollValidationError)
  assert.throws(() => service.createSystem({ title: '', courses: [] }, OWNER_HASH), EnrollValidationError)
  assert.throws(() => service.createSystem({
    title: 'x', courses: [{ id: 'c1', title: 'x', capacity: 1 }, { id: 'c1', title: 'y', capacity: 1 }],
  }, OWNER_HASH), EnrollValidationError)
  assert.equal(service.adminSnapshot(systemId)!.courses.length, 1)
})

test('多课程相互独立、公开快照按身份附带本人状态但不含他人信息', async () => {
  const { service, systemId } = await memoryService(1, [
    { id: 'c2', title: '第二门', capacity: 2 },
    { id: 'c3', title: '第三门', capacity: 2 },
  ])
  const a1 = await service.enroll(systemId, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  const a2 = await service.enroll(systemId, { courseId: 'c2', studentId: 'S001', nonce: nonce() })
  const b1 = await service.enroll(systemId, { courseId: 'c1', studentId: 'S002', nonce: nonce() })
  assert.equal(a1.ok, true)
  assert.equal(a2.ok, true)
  assert.equal(b1.reason, 'FULL')
  assert.equal(b1.studentId, 'S002')
  assert.equal(b1.seat, undefined)

  const identified = await service.identify(systemId, { studentId: 'S001', displayName: '张三' })
  assert.equal(identified.ok, true)
  if (!identified.ok) throw new Error('identify failed')
  const token = identified.identityToken
  assert.equal(identified.identity.studentId, 'S001')
  assert.equal(identified.identity.displayName, '张三')
  assert.equal(identified.identity.provisional, true)
  assert.equal(identified.identity.provider, 'local-placeholder')

  const mine = service.publicSnapshot(systemId, identified.identity)!
  assert.equal(mine.viewer?.studentId, 'S001')
  assert.equal(mine.viewer?.displayName, '张三')
  assert.deepEqual(mine.viewer?.enrolled, [
    { courseId: 'c1', seat: 1 },
    { courseId: 'c2', seat: 1 },
  ])
  assert.equal(JSON.stringify(mine).includes('S002'), false)
  assert.equal('roster' in mine.courses[0]!, false)
  assert.equal(service.resolveIdentity(systemId, token)?.studentId, 'S001')
  assert.equal(service.resolveIdentity('OTHERS', token), null)
  assert.equal(service.resolveIdentity(systemId, 'not-a-token'), null)

  const other = service.publicSnapshot(systemId, { ...identified.identity, systemId: 'OTHER' })!
  assert.equal(other.viewer, null)
  assert.equal(JSON.stringify(other).includes('S001'), false)
  const s002 = await service.identify(systemId, { studentId: 'S002' })
  assert.equal(s002.ok, true)
  if (!s002.ok) throw new Error('identify failed')
  const otherView = service.publicSnapshot(systemId, s002.identity)!
  assert.equal(JSON.stringify(otherView).includes('S001'), false)
  assert.equal(otherView.viewer?.studentId, 'S002')
  assert.deepEqual(otherView.viewer?.enrolled, [])
})

test('状态广播只推送脱敏公开快照：成功变更按系统通知，失败/幂等重放/空更新不广播', async () => {
  const { service, systemId } = await memoryService(1)
  const events: Array<{ systemId: string; snapshot: ReturnType<EnrollService['publicSnapshot']> }> = []
  const unsubscribe = service.subscribe((id) => {
    events.push({ systemId: id, snapshot: service.publicSnapshot(id) })
  })
  const n = nonce()
  const first = await service.enroll(systemId, { courseId: 'c1', studentId: 'S001', nonce: n })
  assert.equal(first.ok, true)
  assert.equal(events.length, 1)
  assert.equal(events[0]!.systemId, systemId)
  assert.equal(events[0]!.snapshot!.courses[0]!.used, 1)
  assert.equal(JSON.stringify(events[0]!.snapshot).includes('S001'), false, '广播帧不泄漏学号')
  assert.equal('roster' in events[0]!.snapshot!.courses[0]!, false)

  await service.enroll(systemId, { courseId: 'c1', studentId: 'S001', nonce: n })
  await service.enroll(systemId, { courseId: 'c1', studentId: 'S002', nonce: nonce() })
  await service.enroll(systemId, { courseId: 'nope', studentId: 'S002', nonce: nonce() })
  assert.equal(events.length, 1)

  const dropped = await service.drop(systemId, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(dropped.ok, true)
  assert.equal(events.length, 2)
  assert.equal(events[1]!.snapshot!.courses[0]!.remaining, 1)
  await service.drop(systemId, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(events.length, 2)

  await service.addCourse(systemId, { id: 'c2', title: '新课', capacity: 2 })
  assert.equal(events.length, 3)
  assert.equal(events[2]!.snapshot!.courses.length, 2)
  await service.updateCourse(systemId, 'c2', { capacity: 5 })
  assert.equal(events.length, 4)
  await service.updateCourse(systemId, 'c2', { capacity: 5 })
  assert.equal(events.length, 4)
  await service.removeCourse(systemId, 'c2')
  assert.equal(events.length, 5)

  unsubscribe()
  await service.enroll(systemId, { courseId: 'c1', studentId: 'S002', nonce: nonce() })
  assert.equal(events.length, 5)
})

test('管理后台能力：课程添加/编辑/移除限制、重名与不存在错误、状态版本推进', async () => {
  const { service, systemId } = await memoryService(2)
  const before = service.adminSnapshot(systemId)!
  await service.addCourse(systemId, { id: 'c2', title: '  新课程  ', capacity: 3 })
  let admin = service.adminSnapshot(systemId)!
  assert.equal(admin.courses.length, 2)
  assert.equal(admin.courses[1]!.title, '新课程')
  assert.equal(admin.courses[1]!.version, 0)
  assert.equal(admin.version, before.version + 1)
  await assert.rejects(() => service.addCourse(systemId, { id: 'c2', title: '重复', capacity: 1 }), EnrollConflictError)
  await assert.rejects(() => service.addCourse(systemId, { id: 'Bad Id', title: 'x', capacity: 1 }), EnrollValidationError)
  await assert.rejects(() => service.addCourse(systemId, { id: 'c3', title: '', capacity: 1 }), EnrollValidationError)
  await assert.rejects(() => service.addCourse(systemId, { id: 'c3', title: 'x', capacity: 0 }), EnrollValidationError)

  await service.enroll(systemId, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  await service.enroll(systemId, { courseId: 'c1', studentId: 'S002', nonce: nonce() })
  await assert.rejects(() => service.updateCourse(systemId, 'c1', { capacity: 1 }), EnrollConflictError)
  await assert.rejects(() => service.updateCourse(systemId, 'c1', {}), EnrollValidationError)
  await assert.rejects(() => service.updateCourse(systemId, 'c1', { title: ' ' }), EnrollValidationError)
  await assert.rejects(() => service.updateCourse(systemId, 'zzz', { capacity: 5 }), EnrollNotFoundError)
  await assert.rejects(() => service.updateCourse(systemId, 'Bad', { capacity: 5 }), EnrollValidationError)
  await assert.rejects(() => service.removeCourse(systemId, 'c1'), EnrollConflictError)
  await assert.rejects(() => service.removeCourse(systemId, 'zzz'), EnrollNotFoundError)

  const updated = await service.updateCourse(systemId, 'c1', { title: '扩容后', capacity: 4 })
  assert.equal(updated.capacity, 4)
  assert.equal(updated.used, 2)
  assert.equal(updated.remaining, 2)
  assert.equal(updated.version, 3)
  assert.equal(updated.roster[0], 'S001')
  admin = service.adminSnapshot(systemId)!
  assert.equal(admin.courses[0]!.title, '扩容后')
  assert.equal(admin.courses[0]!.capacity, 4)

  await service.removeCourse(systemId, 'c2')
  admin = service.adminSnapshot(systemId)!
  assert.deepEqual(admin.courses.map((c) => c.id), ['c1'])
  await assert.rejects(() => service.addCourse('ZZZZZZ', { id: 'c3', title: 'x', capacity: 1 }), EnrollNotFoundError)
  await assert.rejects(() => service.updateCourse('ZZZZZZ', 'c1', { capacity: 1 }), EnrollNotFoundError)
  await assert.rejects(() => service.removeCourse('ZZZZZZ', 'c1'), EnrollNotFoundError)
  // 管理快照不得出现创建者凭证或摘要
  assert.equal(JSON.stringify(service.adminSnapshot(systemId)!).includes(OWNER_HASH), false)
})

test('v2 持久化：快照+WAL 重启恢复，凭证只存摘要，身份 token 用密钥环保留但不落盘学生明文', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const keyFile = join(dir, 'enroll.identity-keyring.json')
  const now = 1_700_000_000_000
  const s1 = new EnrollService({ file, now: () => now })
  const sys = s1.createSystem({ title: '持久化系统', courses: [{ id: 'c1', title: '课程一', capacity: 2 }] }, OWNER_HASH)
  await s1.startSystem(sys.id)
  const firstNonce = nonce()
  const first = await s1.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: firstNonce })
  assert.equal(first.ok, true)
  const identified = await s1.identify(sys.id, { studentId: 'S001', displayName: '张三' })
  assert.equal(identified.ok, true)
  if (!identified.ok) throw new Error('identify failed')

  const raw = readFileSync(file, 'utf8')
  const disk = JSON.parse(raw) as Record<string, unknown>
  assert.equal(disk.version, 2)
  assert.equal(typeof disk.checksum, 'string')
  assert.equal(raw.includes(OWNER_TOKEN), false, '创建者 token 不得以明文落盘')
  assert.equal(raw.includes(identified.identityToken), false, '身份 token 不落盘')
  assert.equal(raw.includes('S001'), false, '快照尚未压实时不包含 WAL 中的学号')
  const systems = disk.systems as Array<Record<string, unknown>>
  assert.equal(systems[0]!.ownerHash, OWNER_HASH)
  assert.equal(systems[0]!.id, sys.id)
  // 密钥环只保存密钥，不含学号或 token 明文
  const keyringRaw = readFileSync(keyFile, 'utf8')
  assert.equal(keyringRaw.includes('S001'), false, '密钥环不得包含学号')
  assert.equal(keyringRaw.includes(identified.identityToken), false, '密钥环不得包含 token')

  const s2 = new EnrollService({ file, now: () => now })
  assert.deepEqual(s2.getSystem(sys.id), s1.getSystem(sys.id))
  assert.equal(s2.adminSnapshot(sys.id)!.courses[0]!.roster[0], 'S001')
  assert.equal(await s2.verifyOwner(sys.id, OWNER_TOKEN), true)
  assert.equal(await s2.verifyOwner(sys.id, OTHER_OWNER_TOKEN), false)
  assert.deepEqual(s2.resolveIdentity(sys.id, identified.identityToken), identified.identity,
    '相同密钥环下重启后身份 token 仍有效')
  const replay = await s2.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: firstNonce })
  assert.equal(replay.ok, true)
  assert.equal(replay.idempotent, true)
  assert.equal(s2.adminSnapshot(sys.id)!.courses[0]!.used, 1)
  const second = await s2.enroll(sys.id, { courseId: 'c1', studentId: 'S002', nonce: nonce() })
  assert.equal(second.ok, true)
  s2.close()
  const disk2 = JSON.parse(readFileSync(file, 'utf8')) as {
    checksum?: string
    nonces: unknown[]
    systems: Array<{ courses: Array<{ roster: string[] }> }>
  }
  assert.equal(typeof disk2.checksum, 'string')
  assert.equal(disk2.nonces.length, 2)
  assert.deepEqual(disk2.systems[0]!.courses[0]!.roster, ['S001', 'S002'])
  assert.equal(existsSync(join(dir, 'enroll.wal')), false, '关闭时压实并清理 WAL')
})

test('过期幂等缓存在加载时被跳过（v2 与 v1），不会让状态文件判坏或阻止新操作', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const start = 1_700_000_000_000
  let now = start
  const s1 = new EnrollService({ file, now: () => now })
  const sys = s1.createSystem({ title: '过期缓存', courses: [{ id: 'c1', title: '课', capacity: 1 }] }, OWNER_HASH)
  await s1.startSystem(sys.id)
  const n = nonce()
  assert.equal((await s1.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: n })).ok, true)
  now = start + ENROLL_NONCE_TTL_MS + 1
  const s2 = new EnrollService({ file, now: () => now })
  assert.equal(s2.getSystem(sys.id)!.title, '过期缓存')
  assert.equal(s2.adminSnapshot(sys.id)!.courses[0]!.used, 1)
  // 缓存过期后，同一个 nonce 可用于新操作（这里是同一学生的退课），不会被判 NONCE_REUSED
  const drop = await s2.drop(sys.id, { courseId: 'c1', studentId: 'S001', nonce: n })
  assert.equal(drop.ok, true)
  assert.equal(drop.idempotent, undefined)
  assert.equal(s2.adminSnapshot(sys.id)!.courses[0]!.used, 0)

  const legacyFile = join(dir, 'legacy.json')
  writeFileSync(legacyFile, JSON.stringify({
    version: 1,
    stateVersion: 1,
    updatedAt: start,
    courses: [{ id: 'c1', title: '旧课程', capacity: 1, version: 1, updatedAt: start, roster: ['S001'] }],
    nonces: [[n, {
      op: 'enroll', courseId: 'c1', studentId: 'S001', ts: start,
      result: { ok: true, courseId: 'c1', studentId: 'S001', seat: 1, version: 1, used: 1, capacity: 1 },
    }]],
  }), 'utf8')
  const legacy = new EnrollService({ file: legacyFile, now: () => start + ENROLL_NONCE_TTL_MS + 1 })
  assert.equal(legacy.hasSystem('ARCH24'), false)
  // 触发一次重写，过期 legacy nonce 不再被写回
  legacy.createSystem({ title: '新系统' }, OWNER_HASH)
  const rewritten = JSON.parse(readFileSync(legacyFile, 'utf8')) as { version: number; nonces: unknown[] }
  assert.equal(rewritten.version, 2)
  assert.equal(rewritten.nonces.length, 0)
})

test('v1 旧版选课数据迁移为隐藏存档：保留读取但不公开、不可管理、不可选课', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const ts = 1_700_000_000_000
  writeFileSync(file, JSON.stringify({
    version: 1,
    stateVersion: 3,
    updatedAt: ts,
    courses: [{ id: 'c1', title: '旧版课程', capacity: 3, version: 3, updatedAt: ts, roster: ['S001', 'S002'] }],
  }), 'utf8')
  const service = new EnrollService({ file, now: () => ts })
  assert.equal(service.getSystem('ARCH24'), null)
  assert.equal(service.hasSystem('ARCH24'), false)
  assert.equal(service.publicSnapshot('ARCH24'), null)
  assert.equal(service.adminSnapshot('ARCH24'), null)
  assert.equal(await service.verifyOwner('ARCH24', OWNER_TOKEN), false)
  const result = await service.enroll('ARCH24', { courseId: 'c1', studentId: 'S003', nonce: nonce() })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'SYSTEM_NOT_FOUND')
  await assert.rejects(() => service.addCourse('ARCH24', { id: 'c2', title: 'x', capacity: 1 }), EnrollNotFoundError)
  // 同一文件可以继续创建新的带凭证系统
  const fresh = service.createSystem({ title: '新系统', courses: [{ id: 'c1', title: '新课程', capacity: 2 }] }, OWNER_HASH)
  assert.notEqual(fresh.id, 'ARCH24')
  assert.equal(service.publicSnapshot(fresh.id)!.courses[0]!.title, '新课程')
  const disk = JSON.parse(readFileSync(file, 'utf8')) as { version: number; systems: Array<{ id: string; ownerHash: string | null; courses: unknown[] }> }
  assert.equal(disk.version, 2)
  const archived = disk.systems.find((s) => s.id === 'ARCH24')
  assert.ok(archived, '旧数据存档保留在文件中')
  assert.equal(archived!.ownerHash, null)
  assert.equal(archived!.courses.length, 1)
})

test('状态文件损坏时拒绝启动；持久化失败时回滚内存状态与 nonce', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const content of ['{not json', JSON.stringify({ version: 3 }), JSON.stringify({ version: 2, systems: 'bad' })]) {
    const badFile = join(dir, `bad-${Math.random().toString(36).slice(2)}.json`)
    writeFileSync(badFile, content, 'utf8')
    assert.throws(() => new EnrollService({ file: badFile }), EnrollPersistenceError)
  }

  const storeDir = join(dir, 'store')
  mkdirSync(storeDir)
  const file = join(storeDir, 'enroll.json')
  const service = new EnrollService({ file })
  const sys = service.createSystem({ title: '回滚', courses: [{ id: 'c1', title: '课', capacity: 2 }] }, OWNER_HASH)
  await service.startSystem(sys.id)
  const n = nonce()
  const backup = join(dir, 'store-backup')
  renameSync(storeDir, backup)
  writeFileSync(storeDir, 'blocker', 'utf8') // 让 storeDir 变成普通文件，持久化必然失败
  await assert.rejects(
    () => service.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: n }),
    EnrollPersistenceError,
  )
  assert.equal(service.adminSnapshot(sys.id)!.courses[0]!.used, 0, '持久化失败后名单回滚')
  assert.equal(service.adminSnapshot(sys.id)!.version, 1, '持久化失败后版本回滚到开始选课后的状态')
  assert.equal(service.adminSnapshot(sys.id)!.courses[0]!.remaining, 2)
  await assert.rejects(
    () => service.addCourse(sys.id, { id: 'c2', title: '新课', capacity: 1 }),
    EnrollPersistenceError,
  )
  assert.deepEqual(service.adminSnapshot(sys.id)!.courses.map((c) => c.id), ['c1'])

  rmSync(storeDir, { force: true })
  renameSync(backup, storeDir)
  const retry = await service.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: n })
  assert.equal(retry.ok, true, '失败时写入的 nonce 也已回滚，可以用同一 nonce 重试')
  assert.equal(retry.idempotent, undefined)
  assert.equal(service.adminSnapshot(sys.id)!.courses[0]!.used, 1)
})

test('生命周期：未开始可预览课程但拒绝选课/退课；手动开始、关闭与结束后的个人结果', async () => {
  let now = 1_700_000_000_000
  const service = new EnrollService({ now: () => now })
  const events: string[] = []
  const unsubscribe = service.subscribe((id) => {
    events.push(`${id}:${service.publicSnapshot(id)?.system.phase}`)
  })
  const sys = service.createSystem({
    title: '生命周期', courses: [{ id: 'c1', title: '课程', capacity: 2 }],
  }, OWNER_HASH)
  assert.equal(sys.phase, 'pending')
  assert.equal(sys.startAt, null)
  assert.equal(sys.startedAt, null)
  assert.equal(sys.closedAt, null)
  const pending = service.publicSnapshot(sys.id)!
  assert.equal(pending.system.phase, 'pending')
  assert.equal(pending.courses.length, 1, '开始前可查看可选课程')
  const pendingEnroll = await service.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(pendingEnroll.ok, false)
  assert.equal(pendingEnroll.reason, 'NOT_STARTED')
  const pendingDrop = await service.drop(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(pendingDrop.reason, 'NOT_STARTED')
  assert.equal(events.length, 0, '拒绝裁决不广播')

  const started = await service.startSystem(sys.id)
  assert.equal(started.phase, 'open')
  assert.equal(started.startedAt, now)
  assert.equal(started.closedAt, null)
  assert.equal(events.length, 1)
  assert.equal(events[0], `${sys.id}:open`)
  const enrolled = await service.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(enrolled.ok, true)
  assert.equal(enrolled.seat, 1)
  assert.equal(events.length, 2, '选课成功广播')
  const id = await service.identify(sys.id, { studentId: 'S001' })
  assert.equal(id.ok, true)
  if (!id.ok) throw new Error('identify failed')

  now += 1000
  const closed = await service.closeSystem(sys.id)
  assert.equal(closed.phase, 'closed')
  assert.equal(closed.closedAt, now)
  assert.equal(closed.startedAt, 1_700_000_000_000)
  assert.equal(events.length, 3)
  assert.equal(events[2], `${sys.id}:closed`)
  const afterEnroll = await service.enroll(sys.id, { courseId: 'c1', studentId: 'S002', nonce: nonce() })
  assert.equal(afterEnroll.ok, false)
  assert.equal(afterEnroll.reason, 'CLOSED')
  const afterDrop = await service.drop(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(afterDrop.reason, 'CLOSED')
  const resultView = service.publicSnapshot(sys.id, service.resolveIdentity(sys.id, id.identityToken))!
  assert.equal(resultView.system.phase, 'closed')
  assert.equal(resultView.courses[0]!.title, '课程')
  assert.deepEqual(resultView.viewer?.enrolled, [{ courseId: 'c1', seat: 1 }], '结束后仍可查看个人选课结果')
  assert.equal((await service.closeSystem(sys.id)).phase, 'closed', '重复关闭幂等')
  await assert.rejects(() => service.startSystem(sys.id), EnrollConflictError)
  unsubscribe()
})

test('生命周期：定时开始校验、到点自动开始广播与持久化，重启后状态保留', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const start = 1_700_000_000_000
  let now = start
  const service = new EnrollService({ file, now: () => now })
  t.after(() => service.close())
  const sys = service.createSystem({
    title: '定时系统', courses: [{ id: 'c1', title: '课程', capacity: 1 }],
  }, OWNER_HASH)
  await assert.rejects(() => service.scheduleStart(sys.id, {}), EnrollValidationError)
  await assert.rejects(() => service.scheduleStart(sys.id, { startAt: 'bad' }), EnrollValidationError)
  await assert.rejects(() => service.scheduleStart(sys.id, { startAt: start }), EnrollValidationError)
  const scheduled = await service.scheduleStart(sys.id, { startAt: start + 10_000 })
  assert.equal(scheduled.phase, 'pending')
  assert.equal(scheduled.startAt, start + 10_000)
  assert.equal(service.publicSnapshot(sys.id)!.system.startAt, start + 10_000)
  assert.equal(service.getSystem(sys.id)!.startAt, start + 10_000)

  const events: string[] = []
  service.subscribe((id) => events.push(`${id}:${service.publicSnapshot(id)?.system.phase}`))
  await service.processDueSchedules()
  assert.equal(events.length, 0, '未到点不触发')
  assert.equal(service.getSystem(sys.id)!.phase, 'pending')

  now = start + 10_000
  await service.processDueSchedules()
  await service.processDueSchedules()
  assert.equal(events.length, 1, '到点只广播一次')
  assert.equal(events[0], `${sys.id}:open`)
  const opened = service.getSystem(sys.id)!
  assert.equal(opened.phase, 'open')
  assert.equal(opened.startAt, null)
  assert.equal(opened.startedAt, start + 10_000)
  const enrolled = await service.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(enrolled.ok, true, '定时开始后可以选课')

  // close() 会压实 WAL；之后直接检查快照内容（WAL 期间的变更尚未写入 enroll.json）
  service.close()
  const disk = JSON.parse(readFileSync(file, 'utf8')) as {
    systems: Array<{ id: string; phase: string; startAt: number | null; startedAt: number | null; closedAt: number | null }>
  }
  const stored = disk.systems.find((item) => item.id === sys.id)!
  assert.equal(stored.phase, 'open')
  assert.equal(stored.startAt, null)
  assert.equal(stored.startedAt, start + 10_000)
  assert.equal(stored.closedAt, null)

  now = start + 20_000
  await service.closeSystem(sys.id)
  const restarted = new EnrollService({ file, now: () => now })
  t.after(() => restarted.close())
  const restored = restarted.getSystem(sys.id)!
  assert.equal(restored.phase, 'closed')
  assert.equal(restored.closedAt, start + 20_000)
  assert.equal(restarted.adminSnapshot(sys.id)!.courses[0]!.roster[0], 'S001')

  // 旧 v2 文件没有生命周期字段时按已开始处理，兼容升级前的系统
  const legacySys = service.createSystem({ title: '旧数据' }, OWNER_HASH)
  service.close()
  const raw = JSON.parse(readFileSync(file, 'utf8')) as {
    version: number
    checksum?: string
    systems: Array<Record<string, unknown>>
  }
  delete raw.checksum
  const rawLegacy = raw.systems.find((item) => item.id === legacySys.id)!
  delete rawLegacy.phase
  delete rawLegacy.startAt
  delete rawLegacy.startedAt
  delete rawLegacy.closedAt
  writeFileSync(file, JSON.stringify(raw), 'utf8')
  const upgraded = new EnrollService({ file, now: () => now })
  t.after(() => upgraded.close())
  assert.equal(upgraded.getSystem(legacySys.id)!.phase, 'open')
})

test('生命周期：未开始即可关闭，取消定时；关闭后不能重新开始', async () => {
  let now = 1_700_000_000_000
  const service = new EnrollService({ now: () => now })
  const sys = service.createSystem({ title: '关闭测试', courses: [{ id: 'c1', title: '课', capacity: 1 }] }, OWNER_HASH)
  const scheduled = await service.scheduleStart(sys.id, { startAt: now + 5000 })
  assert.equal(scheduled.startAt, now + 5000)
  const cancelled = await service.scheduleStart(sys.id, { startAt: null })
  assert.equal(cancelled.startAt, null)
  const before = service.publicSnapshot(sys.id)!.version
  const closed = await service.closeSystem(sys.id)
  assert.equal(closed.phase, 'closed')
  assert.equal(closed.startedAt, null)
  assert.equal(closed.closedAt, now)
  assert.equal(service.publicSnapshot(sys.id)!.version, before + 1)
  const result = await service.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(result.reason, 'CLOSED')
  await assert.rejects(() => service.scheduleStart(sys.id, { startAt: now + 60_000 }), EnrollConflictError)
})

test('身份识别接口：默认占位 verifier 标明 provisional，可注入真实 verifier，token 到期失效', async () => {
  let now = 1_700_000_000_000
  const service = new EnrollService({ now: () => now })
  const sys = service.createSystem({ title: '身份识别', courses: [{ id: 'c1', title: '课', capacity: 2 }] }, OWNER_HASH)
  assert.deepEqual(service.identityInfo(), { provider: 'local-placeholder', provisional: true })
  assert.deepEqual(await service.identify('ZZZZZZ', { studentId: 'S001' }), {
    ok: false, reason: 'SYSTEM_NOT_FOUND', error: '选课系统不存在',
  })
  const invalid = await service.identify(sys.id, { studentId: '  ' })
  assert.equal(invalid.ok, false)
  assert.equal((invalid as { reason?: string }).reason, 'INVALID')
  const badType = await service.identify(sys.id, { studentId: 'S001', displayName: 123 })
  assert.equal(badType.ok, false)

  const ok = await service.identify(sys.id, { studentId: ' S001 ', displayName: ' 张三 ' })
  assert.equal(ok.ok, true)
  if (!ok.ok) throw new Error('identify failed')
  assert.equal(ok.identity.studentId, 'S001')
  assert.equal(ok.identity.displayName, '张三')
  assert.equal(ok.identity.provider, 'local-placeholder')
  assert.equal(ok.identity.provisional, true)
  assert.equal(ok.identity.systemId, sys.id)
  assert.equal(ok.identity.verifiedAt, now)
  assert.equal(ok.identity.expiresAt, now + ENROLL_IDENTITY_TTL_MS)
  assert.equal(ok.identityToken.includes('S001'), false)
  const state = service.publicSnapshot(sys.id, service.resolveIdentity(sys.id, ok.identityToken))!
  assert.deepEqual(state.identity, { provider: 'local-placeholder', provisional: true })
  assert.equal(state.viewer?.studentId, 'S001')
  assert.equal(state.viewer?.displayName, '张三')

  now += ENROLL_IDENTITY_TTL_MS
  assert.equal(service.resolveIdentity(sys.id, ok.identityToken), null, '到期后 token 失效')
  const again = await service.identify(sys.id, { studentId: 'S001' })
  assert.equal(again.ok, true)
  assert.equal(service.resolveIdentity(sys.id, ok.identityToken), null)

  const seen: Array<{ credential?: string; studentId: string; systemId: string }> = []
  const verifier: EnrollIdentityVerifier = {
    name: 'campus-sso',
    provisional: false,
    async verify(context) {
      seen.push({ ...(context.credential !== undefined ? { credential: context.credential } : {}), studentId: context.studentId, systemId: context.systemId })
      if (!context.credential) return { ok: false, reason: 'REJECTED', error: '缺少认证票据' }
      if (context.credential === 'boom') throw new Error('upstream down')
      if (context.credential === 'down') return { ok: false, reason: 'UNAVAILABLE', error: '认证中心不可用' }
      return { ok: true, studentId: '2026001', displayName: '李四', provider: 'campus-sso', provisional: false }
    },
  }
  const custom = new EnrollService({ now: () => now, identityVerifier: verifier })
  const csys = custom.createSystem({ title: '接入统一认证' }, OWNER_HASH)
  assert.deepEqual(custom.identityInfo(), { provider: 'campus-sso', provisional: false })
  const rejected = await custom.identify(csys.id, { studentId: 'S001' })
  assert.equal(rejected.ok, false)
  assert.equal((rejected as { reason?: string }).reason, 'REJECTED')
  assert.equal((rejected as { error?: string }).error, '缺少认证票据')
  const down = await custom.identify(csys.id, { studentId: 'S001', credential: 'down' })
  assert.equal(down.ok, false)
  assert.equal((down as { reason?: string }).reason, 'UNAVAILABLE')
  const boom = await custom.identify(csys.id, { studentId: 'S001', credential: 'boom' })
  assert.equal(boom.ok, false)
  assert.equal((boom as { reason?: string }).reason, 'UNAVAILABLE')
  const verified = await custom.identify(csys.id, { studentId: 'S001', credential: 'ticket-ok' })
  assert.equal(verified.ok, true)
  if (!verified.ok) throw new Error('verify failed')
  assert.equal(verified.identity.studentId, '2026001', '身份以 verifier 返回的学号为准，不信任客户端输入')
  assert.equal(verified.identity.displayName, '李四')
  assert.equal(verified.identity.provider, 'campus-sso')
  assert.equal(verified.identity.provisional, false)
  assert.equal(seen.at(-1)!.credential, 'ticket-ok')
  assert.equal(seen.at(-1)!.systemId, csys.id)
  const cstate = custom.publicSnapshot(csys.id, custom.resolveIdentity(csys.id, verified.identityToken))!
  assert.deepEqual(cstate.identity, { provider: 'campus-sso', provisional: false })
  assert.equal(cstate.viewer?.studentId, '2026001')
  const secondSystem = custom.createSystem({ title: '另一个系统' }, OWNER_HASH)
  assert.notEqual(secondSystem.id, csys.id)
  assert.equal(custom.resolveIdentity(csys.id, verified.identityToken)?.studentId, '2026001')
  assert.equal(custom.resolveIdentity(secondSystem.id, verified.identityToken), null, 'token 绑定系统，不能跨系统使用')
})

test('生命周期：定时结束校验、更新/取消、幂等与定时开始互斥', async () => {
  let now = 1_700_000_000_000
  const service = new EnrollService({ now: () => now })
  const sys = service.createSystem({ title: '定时结束校验' }, OWNER_HASH)
  const events: string[] = []
  service.subscribe((id) => events.push(id))

  await assert.rejects(() => service.scheduleClose(sys.id, {}), EnrollValidationError)
  await assert.rejects(() => service.scheduleClose(sys.id, { closeAt: 'bad' }), EnrollValidationError)
  await assert.rejects(() => service.scheduleClose(sys.id, { closeAt: now }), EnrollValidationError)
  await assert.rejects(() => service.scheduleClose(sys.id, { closeAt: now - 1000 }), EnrollValidationError)
  await assert.rejects(() => service.scheduleClose(sys.id, { closeAt: 1.5 }), EnrollValidationError)
  assert.equal(service.getSystem(sys.id)!.closeAt, null)
  assert.equal(events.length, 0, '校验失败不广播')

  const first = await service.scheduleClose(sys.id, { closeAt: now + 60_000 })
  assert.equal(first.phase, 'pending')
  assert.equal(first.closeAt, now + 60_000)
  const v1 = service.adminSnapshot(sys.id)!.version
  assert.equal(v1, 1)
  assert.equal(service.publicSnapshot(sys.id)!.system.closeAt, now + 60_000)
  assert.equal(events.length, 1)

  const same = await service.scheduleClose(sys.id, { closeAt: now + 60_000 })
  assert.equal(same.closeAt, now + 60_000)
  assert.equal(service.adminSnapshot(sys.id)!.version, v1, '相同值幂等不推进版本')
  assert.equal(events.length, 1, '相同值不重复广播')

  now += 1000
  const updated = await service.scheduleClose(sys.id, { closeAt: now + 120_000 })
  assert.equal(updated.closeAt, now + 120_000)
  assert.equal(updated.updatedAt, now)
  assert.equal(service.adminSnapshot(sys.id)!.version, v1 + 1)
  assert.equal(events.length, 2)

  const cancelled = await service.scheduleClose(sys.id, { closeAt: null })
  assert.equal(cancelled.closeAt, null)
  assert.equal(service.adminSnapshot(sys.id)!.version, v1 + 2)
  assert.equal(events.length, 3)

  // 未开始阶段定时结束必须晚于定时开始；反过来更新定时开始也必须早于定时结束
  const startAt = now + 30_000
  await service.scheduleStart(sys.id, { startAt })
  await assert.rejects(() => service.scheduleClose(sys.id, { closeAt: startAt }), EnrollValidationError)
  await assert.rejects(() => service.scheduleClose(sys.id, { closeAt: startAt - 1000 }), EnrollValidationError)
  const closeAt = startAt + 30_000
  const withBoth = await service.scheduleClose(sys.id, { closeAt })
  assert.equal(withBoth.startAt, startAt)
  assert.equal(withBoth.closeAt, closeAt)
  await assert.rejects(() => service.scheduleStart(sys.id, { startAt: closeAt }), EnrollValidationError)
  await assert.rejects(() => service.scheduleStart(sys.id, { startAt: closeAt + 1000 }), EnrollValidationError)
  const earlier = await service.scheduleStart(sys.id, { startAt: startAt - 1000 })
  assert.equal(earlier.startAt, startAt - 1000)
  assert.equal(earlier.closeAt, closeAt)

  // 手动关闭清空定时结束；关闭后不能再设置或取消定时结束
  const closed = await service.closeSystem(sys.id)
  assert.equal(closed.phase, 'closed')
  assert.equal(closed.closeAt, null)
  assert.equal(closed.startAt, null)
  assert.equal(closed.closedAt, now)
  await assert.rejects(() => service.scheduleClose(sys.id, { closeAt: now + 5000 }), EnrollConflictError)
  await assert.rejects(() => service.scheduleClose(sys.id, { closeAt: null }), EnrollConflictError)
})

test('生命周期：进行中可设置/更新/取消定时结束，手动开始保留定时结束', async () => {
  let now = 1_700_000_000_000
  const service = new EnrollService({ now: () => now })
  const sys = service.createSystem({ title: '进行中定时结束' }, OWNER_HASH)
  await service.scheduleClose(sys.id, { closeAt: now + 30_000 })
  const started = await service.startSystem(sys.id)
  assert.equal(started.phase, 'open')
  assert.equal(started.startedAt, now)
  assert.equal(started.closeAt, now + 30_000, '手动开始保留已设置的定时结束')
  await assert.rejects(() => service.scheduleClose(sys.id, { closeAt: now }), EnrollValidationError)

  const updated = await service.scheduleClose(sys.id, { closeAt: now + 60_000 })
  assert.equal(updated.closeAt, now + 60_000)
  const version = service.adminSnapshot(sys.id)!.version
  const same = await service.scheduleClose(sys.id, { closeAt: now + 60_000 })
  assert.equal(same.closeAt, now + 60_000)
  assert.equal(service.adminSnapshot(sys.id)!.version, version, '相同值幂等')
  const cleared = await service.scheduleClose(sys.id, { closeAt: null })
  assert.equal(cleared.closeAt, null)
  assert.equal(service.adminSnapshot(sys.id)!.version, version + 1)
  const closed = await service.closeSystem(sys.id)
  assert.equal(closed.phase, 'closed')
  assert.equal(closed.closeAt, null)
})

test('生命周期：定时结束到点自动关闭（视图先行、广播、未开始不启动、进行中保留 startedAt）', async () => {
  const origin = 1_700_000_000_000
  let now = origin
  const service = new EnrollService({ now: () => now })
  const events: string[] = []
  service.subscribe((id) => events.push(`${id}:${service.publicSnapshot(id)?.system.phase}`))

  const pendingOnly = service.createSystem({ title: '未开始自动关闭' }, OWNER_HASH)
  const closePendingAt = origin + 5000
  await service.scheduleClose(pendingOnly.id, { closeAt: closePendingAt })

  const pendingWithStart = service.createSystem({ title: '先开始后关闭' }, OWNER_HASH)
  await service.scheduleStart(pendingWithStart.id, { startAt: origin + 5000 })
  await service.scheduleClose(pendingWithStart.id, { closeAt: origin + 20_000 })
  assert.equal(service.getSystem(pendingWithStart.id)!.phase, 'pending', '未到点仍为未开始')

  const openSys = service.createSystem({
    title: '进行中自动关闭', courses: [{ id: 'c1', title: '课程', capacity: 1 }],
  }, OWNER_HASH)
  await service.startSystem(openSys.id)
  const closeOpenAt = origin + 10_000
  await service.scheduleClose(openSys.id, { closeAt: closeOpenAt })
  events.length = 0

  await service.processDueSchedules()
  assert.equal(events.length, 0, '未到点不触发')
  assert.equal(service.getSystem(pendingOnly.id)!.phase, 'pending')
  assert.equal(service.getSystem(pendingWithStart.id)!.phase, 'pending')
  assert.equal(service.getSystem(openSys.id)!.phase, 'open')

  // 到点但轮询尚未执行：读取视图已反映自动关闭
  now = closePendingAt
  const pendingView = service.getSystem(pendingOnly.id)!
  assert.equal(pendingView.phase, 'closed')
  assert.equal(pendingView.startAt, null)
  assert.equal(pendingView.closeAt, null)
  assert.equal(pendingView.startedAt, null, '未开始系统到点关闭不会补记 startedAt')
  assert.equal(pendingView.closedAt, closePendingAt, '定时结束使用计划时间作为 closedAt')
  assert.equal(service.publicSnapshot(pendingOnly.id)!.system.phase, 'closed')
  assert.equal(service.adminSnapshot(pendingOnly.id)!.system.closedAt, closePendingAt)

  // 手动开始面对已到点的定时结束：按已结束拒绝
  await assert.rejects(() => service.startSystem(pendingOnly.id), EnrollConflictError)
  assert.equal(service.getSystem(pendingOnly.id)!.phase, 'closed', '拒绝后读取视图仍视为已结束')

  await service.processDueSchedules()
  assert.equal(events.filter((e) => e === `${pendingOnly.id}:closed`).length, 1, '自动关闭广播一次')
  const pendingClosed = service.getSystem(pendingOnly.id)!
  assert.equal(pendingClosed.phase, 'closed')
  assert.equal(pendingClosed.startedAt, null)
  const pendingStartOpened = service.getSystem(pendingWithStart.id)!
  assert.equal(pendingStartOpened.phase, 'open')
  assert.equal(pendingStartOpened.startedAt, origin + 5000)
  assert.equal(pendingStartOpened.closeAt, origin + 20_000, '自动开始保留稍后的定时结束')
  assert.equal(events.filter((e) => e === `${pendingWithStart.id}:open`).length, 1)
  const pendingAdmin = service.adminSnapshot(pendingOnly.id)!
  assert.equal(pendingAdmin.version, 2, '设置定时结束 +1，自动关闭 +1')
  assert.equal(pendingAdmin.updatedAt, closePendingAt)
  await service.processDueSchedules()
  assert.equal(events.filter((e) => e === `${pendingOnly.id}:closed`).length, 1, '重复轮询不重复广播')
  assert.equal(service.adminSnapshot(pendingOnly.id)!.version, 2)

  // 进行中到期自动关闭：先读取视图，再轮询落盘并广播
  now = closeOpenAt
  const dueView = service.getSystem(openSys.id)!
  assert.equal(dueView.phase, 'closed')
  assert.equal(dueView.closedAt, closeOpenAt)
  assert.equal(dueView.closeAt, null)
  assert.equal(dueView.startedAt, origin, '进行中自动关闭保留原 startedAt')
  await service.processDueSchedules()
  assert.equal(events.filter((e) => e === `${openSys.id}:closed`).length, 1)
  const afterClose = await service.enroll(openSys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(afterClose.reason, 'CLOSED')
  const openSnapshot = service.adminSnapshot(openSys.id)!
  assert.equal(openSnapshot.system.phase, 'closed')
  assert.equal(openSnapshot.system.closedAt, closeOpenAt)
  assert.equal(openSnapshot.system.closeAt, null)
  assert.equal(openSnapshot.system.startedAt, origin)
  await assert.rejects(() => service.scheduleClose(openSys.id, { closeAt: now + 5000 }), EnrollConflictError)

  // 定时开始与定时结束同时过期且轮询未执行：关闭并保留计划开始时间
  const bothDue = service.createSystem({ title: '同时到点' }, OWNER_HASH)
  const bothStart = now + 1000
  const bothClose = now + 2000
  await service.scheduleStart(bothDue.id, { startAt: bothStart })
  await service.scheduleClose(bothDue.id, { closeAt: bothClose })
  now = bothClose
  const bothView = service.getSystem(bothDue.id)!
  assert.equal(bothView.phase, 'closed')
  assert.equal(bothView.startedAt, bothStart)
  assert.equal(bothView.closedAt, bothClose)
  assert.equal(bothView.startAt, null)
  assert.equal(bothView.closeAt, null)
  await service.processDueSchedules()
  assert.equal(events.filter((e) => e === `${bothDue.id}:closed`).length, 1)
  const bothAdmin = service.adminSnapshot(bothDue.id)!
  assert.equal(bothAdmin.system.phase, 'closed')
  assert.equal(bothAdmin.system.startedAt, bothStart)
  assert.equal(bothAdmin.system.closedAt, bothClose)
  assert.equal(bothAdmin.system.closeAt, null)
  assert.equal(bothAdmin.version, 4, '定时开始 +1，定时结束 +1，自动开始 +1，自动关闭 +1')

  const stillOpen = service.createSystem({ title: '无定时继续进行' }, OWNER_HASH)
  await service.startSystem(stillOpen.id)
  now += 1_000_000
  await service.processDueSchedules()
  assert.equal(service.getSystem(stillOpen.id)!.phase, 'open')

  // 可变操作（选课）在轮询前遇到到点定时结束：返回 CLOSED，并一并持久化/广播自动关闭
  const mutateDue = service.createSystem({
    title: '选课触发自动关闭', courses: [{ id: 'c1', title: '课程', capacity: 1 }],
  }, OWNER_HASH)
  await service.startSystem(mutateDue.id)
  const mutateCloseAt = now + 5000
  await service.scheduleClose(mutateDue.id, { closeAt: mutateCloseAt })
  events.length = 0
  now = mutateCloseAt
  const denied = await service.enroll(mutateDue.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })
  assert.equal(denied.reason, 'CLOSED')
  assert.equal(events.filter((e) => e === `${mutateDue.id}:closed`).length, 1, '自动关闭随可变操作一起广播')
  const mutateAdmin = service.adminSnapshot(mutateDue.id)!
  assert.equal(mutateAdmin.system.phase, 'closed')
  assert.equal(mutateAdmin.system.closedAt, mutateCloseAt)
  assert.equal(mutateAdmin.system.closeAt, null)
  const mutateVersion = mutateAdmin.version
  await service.processDueSchedules()
  assert.equal(events.filter((e) => e === `${mutateDue.id}:closed`).length, 1, '后续轮询不重复广播')
  assert.equal(service.adminSnapshot(mutateDue.id)!.version, mutateVersion)
})

test('生命周期：定时结束持久化失败回滚并在下一轮轮询重试', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-close-fail-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storeDir = join(dir, 'store')
  mkdirSync(storeDir, { recursive: true })
  const file = join(storeDir, 'enroll.json')
  const start = 1_700_000_000_000
  let now = start
  const NO_TIMERS = { idleCompactMs: 0, compactIntervalMs: 0 }
  const service = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  t.after(() => service.close())
  const sys = service.createSystem({
    title: '关闭回滚', courses: [{ id: 'c1', title: '课程', capacity: 1 }],
  }, OWNER_HASH)
  await service.scheduleClose(sys.id, { closeAt: start + 5000 })
  const versionBefore = service.adminSnapshot(sys.id)!.version
  const events: string[] = []
  service.subscribe((id) => events.push(id))

  // 制造 WAL 追加失败（数据目录路径被普通文件占用）
  const backup = join(dir, 'store-backup')
  renameSync(storeDir, backup)
  writeFileSync(storeDir, 'blocker', 'utf8')
  await assert.rejects(
    () => service.scheduleClose(sys.id, { closeAt: start + 6000 }),
    EnrollPersistenceError,
  )
  const afterFail = service.adminSnapshot(sys.id)!
  assert.equal(afterFail.system.closeAt, start + 5000, '保存失败回滚定时结束时间')
  assert.equal(afterFail.version, versionBefore, '保存失败不推进状态版本')
  assert.equal(events.length, 0, '保存失败不广播')

  // 到点自动关闭同样因持久化失败回滚，下一轮轮询可重试
  now = start + 5000
  await service.processDueSchedules()
  assert.equal(events.length, 0, '自动关闭保存失败不广播')
  assert.equal(service.adminSnapshot(sys.id)!.version, versionBefore, '自动关闭失败不推进内存版本')
  rmSync(storeDir, { force: true })
  renameSync(backup, storeDir)
  await service.processDueSchedules()
  assert.deepEqual(events, [sys.id], '恢复后广播一次自动关闭')
  const closed = service.adminSnapshot(sys.id)!
  assert.equal(closed.system.phase, 'closed')
  assert.equal(closed.system.closedAt, start + 5000)
  assert.equal(closed.system.closeAt, null)
  assert.equal(closed.version, versionBefore + 1)

  service.close()
  const restarted = new EnrollService({ file, now: () => now, persistence: NO_TIMERS })
  t.after(() => restarted.close())
  const restored = restarted.adminSnapshot(sys.id)!
  assert.equal(restored.system.phase, 'closed')
  assert.equal(restored.system.closedAt, start + 5000)
  assert.equal(restored.system.closeAt, null)
})
