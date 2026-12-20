/** 学生端空位提醒（Phase 0）纯函数单测。 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  detectEnrollSeatAlerts, formatEnrollSeatAlertMessage, mergeEnrollSeatAlerts,
  pruneEnrollSeatAlerts, type EnrollSeatAlert, type EnrollSeatAlertSnapshot,
} from '../src/ui/Enroll/enrollSeatAlerts.ts'

function base(): EnrollSeatAlertSnapshot {
  return {
    system: { id: 'SYS001', phase: 'open' },
    courses: [
      { id: 'c1', title: '课一', remaining: 1 },
      { id: 'c2', title: '课二', remaining: 0 },
      { id: 'c3', title: '课三', remaining: 0 },
      { id: 'c4', title: '课四', remaining: 2 },
    ],
    viewer: null,
  }
}

function withRemaining(state: EnrollSeatAlertSnapshot, id: string, remaining: number): EnrollSeatAlertSnapshot {
  return { ...state, courses: state.courses.map((course) => (course.id === id ? { ...course, remaining } : course)) }
}

function withViewer(state: EnrollSeatAlertSnapshot, courseIds: readonly string[]): EnrollSeatAlertSnapshot {
  return { ...state, viewer: { enrolled: courseIds.map((courseId) => ({ courseId })) } }
}

function alert(courseId: string, title: string, remaining: number): EnrollSeatAlert {
  return { courseId, title, remaining, message: formatEnrollSeatAlertMessage(title, remaining) }
}

test('空位提醒：此前 remaining===0 的课程变为正数时生成含课程名与空位数的文案', () => {
  const prev = base()
  const next = withRemaining(withRemaining(prev, 'c2', 1), 'c3', 4)
  assert.deepEqual(detectEnrollSeatAlerts(prev, next), [
    { courseId: 'c2', title: '课二', remaining: 1, message: '《课二》出现 1 个空位，可以立即选课' },
    { courseId: 'c3', title: '课三', remaining: 4, message: '《课三》出现 4 个空位，可以立即选课' },
  ])
  assert.equal(formatEnrollSeatAlertMessage('数据结构', 3), '《数据结构》出现 3 个空位，可以立即选课')
})

test('空位提醒：初次加载没有 prev 时不误报；不变、减少、正数变大、新课程、移除课程都不误报', () => {
  assert.deepEqual(detectEnrollSeatAlerts(null, base()), [])
  assert.deepEqual(detectEnrollSeatAlerts(undefined, base()), [])
  assert.deepEqual(detectEnrollSeatAlerts(base(), null), [])
  // 名称/剩余不变
  assert.deepEqual(detectEnrollSeatAlerts(base(), base()), [])
  assert.deepEqual(detectEnrollSeatAlerts(withRemaining(base(), 'c2', 0), withRemaining(base(), 'c2', 0)), [])
  // 剩余减少（2 → 1）
  assert.deepEqual(detectEnrollSeatAlerts(base(), withRemaining(base(), 'c4', 1)), [])
  // 正数变大（1 → 3）不是从满员到有余额
  assert.deepEqual(detectEnrollSeatAlerts(base(), withRemaining(base(), 'c1', 3)), [])
  // 新课程即使 remaining>0 也不提醒
  const withNewCourse: EnrollSeatAlertSnapshot = {
    ...base(),
    courses: [...base().courses, { id: 'c5', title: '新课', remaining: 5 }],
  }
  assert.deepEqual(detectEnrollSeatAlerts(base(), withNewCourse), [])
  // 上帧满员的课程被移除不提醒
  const removed: EnrollSeatAlertSnapshot = { ...base(), courses: base().courses.filter((course) => course.id !== 'c2') }
  assert.deepEqual(detectEnrollSeatAlerts(base(), removed), [])
  // 已有空位（1）继续变为 2 不会重复提醒：上一帧已经不再是 0
  const first = withRemaining(base(), 'c2', 1)
  assert.deepEqual(detectEnrollSeatAlerts(first, withRemaining(first, 'c2', 2)), [])
})

test('空位提醒：非 open 阶段（pending / closed）与已选该课不提醒', () => {
  for (const phase of ['pending', 'closed'] as const) {
    const next = { ...withRemaining(base(), 'c2', 2), system: { id: 'SYS001', phase } }
    assert.deepEqual(detectEnrollSeatAlerts(base(), next), [], phase)
  }
  // 当前 viewer 已选该课：过滤
  const prevViewer = withViewer(base(), [])
  const nextEnrolled = withViewer(withRemaining(base(), 'c2', 2), ['c2'])
  assert.deepEqual(detectEnrollSeatAlerts(prevViewer, nextEnrolled), [])
  // 上一帧 viewer 已选该课、下一帧退课后也不提醒（避免自己退课触发「出现空位」）
  assert.deepEqual(detectEnrollSeatAlerts(withViewer(base(), ['c2']), withViewer(withRemaining(base(), 'c2', 2), [])), [])
  // 匿名（viewer=null）无法判断是否已选，仍会提醒
  assert.equal(detectEnrollSeatAlerts(base(), withRemaining(base(), 'c2', 2)).length, 1)
  // 已选的是别的课程不影响该课程提醒
  assert.equal(
    detectEnrollSeatAlerts(withViewer(base(), ['c1']), withViewer(withRemaining(base(), 'c2', 2), ['c1'])).length,
    1,
  )
})

test('空位提醒：跨系统不提醒，且不修改输入快照', () => {
  const prev = base()
  const next = withRemaining(base(), 'c2', 2)
  next.system = { id: 'SYS002', phase: 'open' }
  assert.deepEqual(detectEnrollSeatAlerts(prev, next), [])

  const before = JSON.stringify(prev)
  detectEnrollSeatAlerts(prev, withRemaining(base(), 'c2', 3))
  assert.equal(JSON.stringify(prev), before, '检测函数不得修改 prev')
  assert.equal(prev.courses[1]!.remaining, 0)
})

test('空位提醒管理：prune 按最新权威状态移除过期提醒并同步剩余名额文案', () => {
  const alerts = [alert('c2', '课二', 1), alert('c3', '课三', 2)]
  // 未变化时保留原对象引用
  const unchangedState = withRemaining(withRemaining(base(), 'c2', 1), 'c3', 2)
  const keptSame = pruneEnrollSeatAlerts(alerts, unchangedState)
  assert.equal(keptSame.length, 2)
  assert.equal(keptSame[0], alerts[0])
  assert.equal(keptSame[1], alerts[1])

  // c2 1→3 更新文案；c3 2→0 移除
  const next = withRemaining(withRemaining(base(), 'c2', 3), 'c3', 0)
  assert.deepEqual(pruneEnrollSeatAlerts(alerts, next), [
    { courseId: 'c2', title: '课二', remaining: 3, message: '《课二》出现 3 个空位，可以立即选课' },
  ])
  // 本人已选该课 → 移除；其他提醒保留
  assert.deepEqual(pruneEnrollSeatAlerts(alerts, withViewer(unchangedState, ['c2'])), [alerts[1]])
  // 非 open / 状态为空 / 课程被移除 → 清空或移除
  assert.deepEqual(pruneEnrollSeatAlerts(alerts, { ...unchangedState, system: { id: 'SYS001', phase: 'closed' } }), [])
  assert.deepEqual(pruneEnrollSeatAlerts(alerts, null), [])
  assert.deepEqual(
    pruneEnrollSeatAlerts(alerts, { ...unchangedState, courses: unchangedState.courses.filter((course) => course.id !== 'c2') }),
    [alerts[1]],
  )
})

test('空位提醒管理：merge 按 courseId 去重并更新旧提醒，保留既有顺序', () => {
  const existing = [alert('c2', '课二', 1), alert('c4', '课四', 1)]
  const incoming = [alert('c2', '课二', 3), alert('c5', '新课', 1)]
  const merged = mergeEnrollSeatAlerts(existing, incoming)
  assert.deepEqual(merged.map((item) => item.courseId), ['c2', 'c4', 'c5'])
  assert.equal(merged[0]!.remaining, 3, '同一课程的新提醒覆盖旧文案')
  assert.equal(merged[1], existing[1], '未变化的既有提醒保持引用')
  assert.deepEqual(mergeEnrollSeatAlerts([], incoming), incoming)
  assert.deepEqual(mergeEnrollSeatAlerts(existing, []), existing)
})

test('空位提醒：模拟 live 快照序列——满员→空位提醒，之后名额被占回或本人选上会清除', () => {
  let shown: EnrollSeatAlert[] = []
  const apply = (prev: EnrollSeatAlertSnapshot, next: EnrollSeatAlertSnapshot): void => {
    const added = detectEnrollSeatAlerts(prev, next)
    shown = mergeEnrollSeatAlerts(pruneEnrollSeatAlerts(shown, next), added)
  }
  const full = base()
  apply(base(), full)
  assert.equal(shown.length, 0, '初次加载不提醒')
  const opened = withRemaining(full, 'c2', 2)
  apply(full, opened)
  assert.deepEqual(shown.map((item) => item.message), ['《课二》出现 2 个空位，可以立即选课'])
  // 下一帧仍为空位：不重复提醒（保持原提醒）
  apply(opened, withRemaining(opened, 'c2', 1))
  assert.deepEqual(shown.map((item) => item.remaining), [1], '剩余名额变化时文案同步，但不重复添加')
  // 名额被占满 → 清除过期提醒
  apply(withRemaining(opened, 'c2', 1), withRemaining(base(), 'c2', 0))
  assert.deepEqual(shown, [])
  // 再次 0→2：重新提醒
  apply(withRemaining(base(), 'c2', 0), opened)
  assert.equal(shown.length, 1)
  // 本人选上该课 → 提醒被过滤/清除
  apply(opened, withViewer(opened, ['c2']))
  assert.deepEqual(shown, [])
})
