import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EnrollPublicState, EnrollResponse, EnrollViewerEnrollment } from '@colanwrite/shared/enroll'
import {
  applyEnrollSuccess, applyPendingEnroll, cloneEnrollState, mergeEnrollState,
} from '../src/ui/Enroll/enrollOptimistic.ts'

function makeState(): EnrollPublicState {
  return {
    system: { id: 'SYS001', title: '测试选课', createdAt: 90, updatedAt: 100, phase: 'open', startAt: null, startedAt: 90, closeAt: null, closedAt: null, studentIdPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$', studentIdHint: '', allowlistEnabled: false },
    version: 1,
    updatedAt: 100,
    courses: [
      { id: 'c1', title: '课一', capacity: 2, used: 1, remaining: 1, version: 1, updatedAt: 100 },
      { id: 'c2', title: '课二', capacity: 1, used: 1, remaining: 0, version: 1, updatedAt: 100 },
      { id: 'c3', title: '课三', capacity: 3, used: 0, remaining: 3, version: 1, updatedAt: 100 },
    ],
    viewer: {
      studentId: 'S1', displayName: '学生一', provider: 'local-placeholder',
      enrolled: [{ courseId: 'c1', seat: 1 }],
    },
    identity: { provider: 'local-placeholder', provisional: true },
  }
}

function withViewer(state: EnrollPublicState, studentId: string, enrolled: EnrollViewerEnrollment[]): EnrollPublicState {
  return {
    ...state,
    viewer: { studentId, displayName: `${studentId} 的名字`, provider: 'local-placeholder', enrolled },
  }
}

const action = (kind: 'enroll' | 'drop', studentId: string, nonce = 'nonce_12345678') => ({ kind, studentId, nonce })

test('候补只按服务端排名更新，不抢占座位、制造空位或泄露上一个身份的排名', () => {
  const state = makeState()
  state.courses[0]!.waitingCount = 1
  state.viewer!.waiting = [{ courseId: 'c2', position: 2 }]
  const record = { studentId: 'S1', nonce: 'nonce_12345678' }
  assert.equal(applyPendingEnroll(state, 'c2', { ...record, kind: 'join' }), state)
  assert.equal(applyPendingEnroll(state, 'c2', { ...record, kind: 'cancel' }), state)
  assert.equal(applyPendingEnroll(state, 'c1', { ...record, kind: 'drop' }), state)
  const pushed = mergeEnrollState(state, { ...state, version: 2, viewer: null })
  assert.deepEqual(pushed.viewer?.waiting, state.viewer?.waiting)
  const latest = cloneEnrollState(pushed)
  latest.viewer!.waiting![0]!.position = 1
  assert.equal(pushed.viewer!.waiting![0]!.position, 2)
  assert.equal(mergeEnrollState(latest, state).viewer!.waiting![0]!.position, 1)
  assert.equal(mergeEnrollState(latest, withViewer(latest, 'S2', [])).viewer?.waiting, undefined)
  assert.deepEqual(mergeEnrollState(latest, { ...latest, viewer: null, courses: [] }).viewer?.waiting, [])
})

test('加入候补成功后即时采用本人排名，退出、旧回执和切换身份不会留下重复排名', () => {
  const initial = makeState()
  const ack: EnrollResponse = { ok: true, studentId: 'S1', courseId: 'c2', version: 2, position: 1 }
  const joined = applyEnrollSuccess(initial, ack, 'join')
  assert.deepEqual(joined.viewer?.waiting, [{ courseId: 'c2', position: 1 }])
  assert.deepEqual(applyEnrollSuccess(joined, ack, 'join'), joined)
  assert.deepEqual(applyEnrollSuccess(joined, { ...ack, position: null, version: 3 }, 'cancel').viewer?.waiting, [])
  assert.equal(applyEnrollSuccess(joined, { ...ack, version: 0 }, 'cancel'), joined)
  assert.equal(applyEnrollSuccess(joined, { ...ack, studentId: 'S2' }, 'cancel'), joined)
  assert.equal(mergeEnrollState({ ...joined, version: 3 }, withViewer(initial, 'S2', [])).viewer?.studentId, 'S2')
})

test('乐观选课：只更新课程计数与本机学生状态，满员/已选/未识别时不叠加超额或重复', () => {
  const s2 = withViewer(makeState(), 'S2', [])
  const optimistic = applyPendingEnroll(s2, 'c1', action('enroll', 'S2'))
  const course = optimistic.courses[0]!
  assert.equal(course.used, 2)
  assert.equal(course.remaining, 0)
  assert.equal(course.version, 1, '版本号只能来自服务端，乐观展示不改版本')
  assert.equal('roster' in course, false, '公开状态永远不含名单')
  assert.deepEqual(optimistic.viewer?.enrolled, [{ courseId: 'c1', seat: 2 }])
  assert.equal(s2.courses[0]!.used, 1, '原始权威快照不被修改')
  assert.deepEqual(s2.viewer?.enrolled, [])

  // 已有记录：不重复叠加
  const dupBase = makeState()
  assert.equal(applyPendingEnroll(dupBase, 'c1', action('enroll', 'S1')), dupBase)
  // c2 已满：不显示 3/2 的超额占位
  const full = applyPendingEnroll(s2, 'c2', action('enroll', 'S2'))
  assert.equal(full, s2)
  assert.equal(full.courses[1]!.used, 1)
  assert.equal(full.courses[1]!.remaining, 0)
  // 未知课程不变
  assert.equal(applyPendingEnroll(s2, 'nope', action('enroll', 'S2')), s2)
  // 未识别身份（viewer=null）或动作学号与当前身份不一致时不叠加
  const anon = { ...makeState(), viewer: null }
  assert.equal(applyPendingEnroll(anon, 'c3', action('enroll', 'S2')), anon)
  assert.equal(applyPendingEnroll(s2, 'c3', action('enroll', 'S9')), s2)
  // 其他学生选课成功不影响本机 viewer
  const other = applyPendingEnroll(s2, 'c3', action('enroll', 'S9'))
  assert.equal(other, s2)
})

test('乐观叠加只在进行中阶段生效：未开始与已结束不叠加占位', () => {
  const pending = makeState()
  pending.system = { ...pending.system, phase: 'pending', startAt: 120, startedAt: null, closeAt: null, closedAt: null, studentIdPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$', studentIdHint: '', allowlistEnabled: false }
  const pendingViewer = withViewer(pending, 'S2', [])
  assert.equal(applyPendingEnroll(pendingViewer, 'c1', action('enroll', 'S2')), pendingViewer)

  const closed = makeState()
  closed.system = { ...closed.system, phase: 'closed', startAt: null, startedAt: 90, closeAt: null, closedAt: 120, studentIdPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$', studentIdHint: '', allowlistEnabled: false }
  const closedViewer = withViewer(closed, 'S2', [])
  assert.equal(applyPendingEnroll(closedViewer, 'c1', action('enroll', 'S2')), closedViewer)
  assert.equal(applyPendingEnroll(closed, 'c1', action('drop', 'S1')), closed)
})

test('乐观退课：立即释放名额并清掉本机已选状态；丢弃 pending 即可回滚', () => {
  const original = makeState()
  const optimistic = applyPendingEnroll(original, 'c1', action('drop', 'S1'))
  const course = optimistic.courses[0]!
  assert.equal(course.used, 0)
  assert.equal(course.remaining, 2)
  assert.equal(course.version, 1, '版本仍只来自服务端')
  assert.deepEqual(optimistic.viewer?.enrolled, [])
  assert.deepEqual(original.viewer?.enrolled, [{ courseId: 'c1', seat: 1 }], '原权威快照未被改动')
  assert.equal(original.courses[0]!.used, 1)
  // 回滚：直接丢弃 pending 叠加层
  assert.equal(applyPendingEnroll(original, 'c1', null), original)
  // 未选该课 / 未知课程不叠加
  assert.equal(applyPendingEnroll(original, 'c3', action('drop', 'S1')), original)
  assert.equal(applyPendingEnroll(original, 'nope', action('drop', 'S1')), original)
  // 已选但身份不匹配也不叠加
  assert.equal(applyPendingEnroll(original, 'c1', action('drop', 'S2')), original)
})

test('成功响应合并：按版本推进计数并更新本人选课状态；失败或过期响应不破坏权威快照', () => {
  const s2 = withViewer(makeState(), 'S2', [])
  const success: EnrollResponse = {
    ok: true, courseId: 'c1', studentId: 'S2', seat: 2, version: 2, used: 2, capacity: 2,
  }
  const after = applyEnrollSuccess(s2, success, 'enroll')
  const course = after.courses[0]!
  assert.equal(course.used, 2)
  assert.equal(course.remaining, 0)
  assert.equal(course.version, 2)
  assert.equal(course.capacity, 2)
  assert.deepEqual(after.viewer?.enrolled, [{ courseId: 'c1', seat: 2 }])
  assert.equal(after.courses[2]!.used, 0, '其他课程不受影响')
  assert.deepEqual(s2.viewer?.enrolled, [], '输入快照未被修改')

  const drop: EnrollResponse = {
    ok: true, courseId: 'c1', studentId: 'S2', seat: null, version: 3, used: 1, capacity: 2,
  }
  const afterDrop = applyEnrollSuccess(after, drop, 'drop')
  assert.equal(afterDrop.courses[0]!.used, 1)
  assert.equal(afterDrop.courses[0]!.remaining, 1)
  assert.equal(afterDrop.courses[0]!.version, 3)
  assert.deepEqual(afterDrop.viewer?.enrolled, [])

  // 失败响应是正常业务裁决，不修改任何权威字段
  const failed: EnrollResponse = {
    ok: false, reason: 'FULL', courseId: 'c1', studentId: 'S2', version: 3, used: 2, capacity: 2,
  }
  assert.equal(applyEnrollSuccess(after, failed, 'enroll'), after)
  // 过期版本的成功响应不覆盖课程计数（但 viewer 幂等：已选时仍不重复）
  const stale: EnrollResponse = {
    ok: true, courseId: 'c1', studentId: 'S2', seat: 2, version: 1, used: 99, capacity: 99,
  }
  const afterStale = applyEnrollSuccess(after, stale, 'enroll')
  assert.equal(afterStale.courses[0]!.used, 2)
  assert.equal(afterStale.courses[0]!.version, 2)
  assert.deepEqual(afterStale.viewer?.enrolled, [{ courseId: 'c1', seat: 2 }])
  // 未知课程不修改
  const unknown: EnrollResponse = {
    ok: true, courseId: 'nope', studentId: 'S2', seat: 1, version: 2, used: 1, capacity: 1,
  }
  assert.equal(applyEnrollSuccess(s2, unknown, 'enroll'), s2)
  // 其他学生的成功只改计数，不改本机 viewer
  const base = makeState()
  const other: EnrollResponse = {
    ok: true, courseId: 'c3', studentId: 'S9', seat: 1, version: 2, used: 1, capacity: 3,
  }
  const afterOther = applyEnrollSuccess(base, other, 'enroll')
  assert.equal(afterOther.courses[2]!.used, 1)
  assert.equal(afterOther.courses[2]!.remaining, 2)
  assert.deepEqual(afterOther.viewer?.enrolled, [{ courseId: 'c1', seat: 1 }])
})

test('公开状态深拷贝：合并结果不与输入共享嵌套结构', () => {
  const source = makeState()
  const cloned = cloneEnrollState(source)
  assert.deepEqual(cloned, source)
  assert.notEqual(cloned, source)
  assert.notEqual(cloned.system, source.system)
  assert.notEqual(cloned.courses[0], source.courses[0])
  assert.notEqual(cloned.viewer, source.viewer)
  assert.notEqual(cloned.viewer!.enrolled[0], source.viewer!.enrolled[0])
  assert.notEqual(cloned.identity, source.identity)
  source.system.title = '被修改'
  source.courses[0]!.used = 99
  source.viewer!.enrolled.push({ courseId: 'c3', seat: 1 })
  source.identity.provider = 'changed'
  assert.equal(cloned.system.title, '测试选课')
  assert.equal(cloned.courses[0]!.used, 1)
  assert.deepEqual(cloned.viewer!.enrolled, [{ courseId: 'c1', seat: 1 }])
  assert.equal(cloned.identity.provider, 'local-placeholder')
  assert.notEqual(mergeEnrollState(null, makeState()), null)
})

test('权威快照合并：按课程版本拒绝过期、旧帧保留缺课、脱敏 viewer=null 不覆盖本地身份', () => {
  const current: EnrollPublicState = {
    system: { id: 'SYS001', title: '当前系统名', createdAt: 90, updatedAt: 500, phase: 'open', startAt: null, startedAt: 90, closeAt: null, closedAt: null, studentIdPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$', studentIdHint: '', allowlistEnabled: false },
    version: 5,
    updatedAt: 500,
    courses: [
      { id: 'c1', title: '课一', capacity: 2, used: 2, remaining: 0, version: 5, updatedAt: 500 },
      { id: 'c2', title: '课二', capacity: 1, used: 0, remaining: 1, version: 1, updatedAt: 100 },
      { id: 'c3', title: '课三', capacity: 3, used: 0, remaining: 3, version: 1, updatedAt: 100 },
    ],
    viewer: {
      studentId: 'S1', displayName: '学生一', provider: 'campus-sso',
      enrolled: [{ courseId: 'c1', seat: 1 }, { courseId: 'c2', seat: 1 }],
    },
    identity: { provider: 'campus-sso', provisional: false },
  }
  // WS 脱敏广播帧：viewer=null，身份/系统信息可能是旧的；c1 过期、c2 比当前新、缺少 c3
  const staleIncoming: EnrollPublicState = {
    system: { id: 'SYS001', title: '旧标题', createdAt: 90, updatedAt: 400, phase: 'open', startAt: null, startedAt: 90, closeAt: null, closedAt: null, studentIdPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$', studentIdHint: '', allowlistEnabled: false },
    version: 4,
    updatedAt: 400,
    courses: [
      { id: 'c1', title: '课一旧', capacity: 2, used: 1, remaining: 1, version: 4, updatedAt: 400 },
      { id: 'c2', title: '课二新', capacity: 2, used: 1, remaining: 1, version: 2, updatedAt: 400 },
    ],
    viewer: null,
    identity: { provider: 'local-placeholder', provisional: true },
  }
  const staleMerged = mergeEnrollState(current, staleIncoming)
  assert.deepEqual(staleMerged.courses.map((c) => c.id), ['c1', 'c2', 'c3'])
  const c1 = staleMerged.courses.find((c) => c.id === 'c1')!
  assert.equal(c1.version, 5, '同一课程按 version 拒绝过期帧')
  assert.equal(c1.used, 2)
  assert.equal(c1.remaining, 0)
  assert.equal(c1.title, '课一')
  const c2 = staleMerged.courses.find((c) => c.id === 'c2')!
  assert.equal(c2.version, 2, '其他课程较新的变化仍然采用')
  assert.equal(c2.capacity, 2)
  assert.equal(c2.used, 1)
  assert.equal(c2.remaining, 1)
  assert.equal(c2.title, '课二新')
  assert.equal(staleMerged.courses.find((c) => c.id === 'c3')!.used, 0, '旧帧缺少课程时保留，避免列表闪退')
  assert.equal(staleMerged.version, 5)
  assert.equal(staleMerged.updatedAt, 500)
  assert.equal(staleMerged.system.title, '当前系统名')
  assert.deepEqual(staleMerged.identity, { provider: 'campus-sso', provisional: false })
  assert.deepEqual(staleMerged.viewer?.enrolled, [
    { courseId: 'c1', seat: 1 }, { courseId: 'c2', seat: 1 },
  ], 'viewer=null 不覆盖本地身份')
  assert.equal(staleMerged.viewer?.studentId, 'S1')

  // 较新的完整快照：允许管理后台移除课程，更新系统/身份信息；viewer=null 仍保留本地身份并过滤已移除课程
  const freshIncoming: EnrollPublicState = {
    system: { id: 'SYS001', title: '新系统名', createdAt: 90, updatedAt: 600, phase: 'open', startAt: null, startedAt: 90, closeAt: null, closedAt: null, studentIdPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$', studentIdHint: '', allowlistEnabled: false },
    version: 6,
    updatedAt: 600,
    courses: [
      { id: 'c1', title: '课一新', capacity: 2, used: 1, remaining: 1, version: 6, updatedAt: 600 },
    ],
    viewer: null,
    identity: { provider: 'campus-sso', provisional: false },
  }
  const freshMerged = mergeEnrollState(staleMerged, freshIncoming)
  assert.deepEqual(freshMerged.courses.map((c) => c.id), ['c1'])
  assert.equal(freshMerged.courses[0]!.title, '课一新')
  assert.equal(freshMerged.courses[0]!.used, 1)
  assert.equal(freshMerged.courses[0]!.remaining, 1)
  assert.equal(freshMerged.courses[0]!.version, 6)
  assert.equal(freshMerged.version, 6)
  assert.equal(freshMerged.updatedAt, 600)
  assert.equal(freshMerged.system.title, '新系统名')
  assert.deepEqual(freshMerged.viewer?.enrolled, [{ courseId: 'c1', seat: 1 }])
  assert.equal(freshMerged.viewer?.studentId, 'S1')
  assert.equal(freshMerged.viewer?.provider, 'campus-sso')

  freshIncoming.system.title = '被修改'
  freshIncoming.courses[0]!.used = 99
  freshIncoming.identity.provider = 'changed'
  assert.equal(freshMerged.system.title, '新系统名')
  assert.equal(freshMerged.courses[0]!.used, 1)
  assert.equal(freshMerged.identity.provider, 'campus-sso')

  // 带身份查询返回的 viewer 非空时替换本地身份（更换学号/重新识别后以服务端为准）
  const identified: EnrollPublicState = {
    system: { id: 'SYS001', title: '最终标题', createdAt: 90, updatedAt: 700, phase: 'open', startAt: null, startedAt: 90, closeAt: null, closedAt: null, studentIdPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$', studentIdHint: '', allowlistEnabled: false },
    version: 7,
    updatedAt: 700,
    courses: [
      { id: 'c1', title: '课一新', capacity: 2, used: 2, remaining: 0, version: 7, updatedAt: 700 },
    ],
    viewer: {
      studentId: 'S9', displayName: '另一学生', provider: 'campus-sso',
      enrolled: [{ courseId: 'c1', seat: 2 }],
    },
    identity: { provider: 'campus-sso', provisional: false },
  }
  const reidentified = mergeEnrollState(freshMerged, identified)
  assert.equal(reidentified.viewer?.studentId, 'S9')
  assert.deepEqual(reidentified.viewer?.enrolled, [{ courseId: 'c1', seat: 2 }])
  assert.equal(reidentified.courses[0]!.used, 2)
  assert.equal(reidentified.courses[0]!.remaining, 0)
  assert.equal(reidentified.version, 7)
  assert.equal(reidentified.system.title, '最终标题')
  identified.viewer!.enrolled.push({ courseId: 'x', seat: 9 })
  assert.deepEqual(reidentified.viewer?.enrolled, [{ courseId: 'c1', seat: 2 }], '合并结果不与输入共享 viewer 数组')

  const detachedIncoming = makeState()
  const detached = mergeEnrollState(null, detachedIncoming)
  detachedIncoming.courses[0]!.used = 9
  detachedIncoming.system.title = '改名'
  assert.equal(detached.courses[0]!.used, 1)
  assert.equal(detached.system.title, '测试选课')
})
