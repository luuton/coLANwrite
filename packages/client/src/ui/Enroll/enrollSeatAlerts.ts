/**
 * 学生端空位提醒。候补者等待自己的递补结果，不提示其抢名额。
 *
 * 比较相邻两份权威公开快照：只有「此前满员（remaining === 0）→ 现在 remaining > 0」且
 * 系统处于 open 的课程才产生提醒。初次加载（没有 prev）、新课程、名额不变/减少、
 * 已选该课与非 open 阶段都不会提醒。
 *
 * 完整 EnrollPublicState 可直接传入（结构兼容）；测试也可只构造最小摘要。
 */
import type { EnrollPhase } from '@colanwrite/shared/enroll'

export interface EnrollSeatAlertCourse {
  id: string
  title: string
  remaining: number
}

export interface EnrollSeatAlertViewer {
  enrolled: readonly { courseId: string }[]
  waiting?: readonly { courseId: string }[]
}

/** 空位提醒所需的最小公开快照摘要 */
export interface EnrollSeatAlertSnapshot {
  system: { id: string; phase: EnrollPhase }
  courses: readonly EnrollSeatAlertCourse[]
  viewer?: EnrollSeatAlertViewer | null
}

export interface EnrollSeatAlert {
  courseId: string
  title: string
  remaining: number
  /** 可直接展示的中文文案，如《数据结构》出现 2 个空位，可以立即选课 */
  message: string
}

export function formatEnrollSeatAlertMessage(title: string, remaining: number): string {
  return `《${title}》出现 ${remaining} 个空位，可以立即选课`
}

function enrolledCourseIds(state: EnrollSeatAlertSnapshot | null | undefined): Set<string> {
  return new Set([...(state?.viewer?.enrolled ?? []), ...(state?.viewer?.waiting ?? [])].map(entry => entry.courseId))
}

/**
 * 比较上一次权威公开状态与最新权威公开状态，返回本帧新出现的空位提醒。
 * - prev 为 null/undefined（初次加载）→ 不提醒；
 * - 只比较 prev 中已存在的同一课程：prev.remaining === 0 → next.remaining > 0；
 * - next.system.phase 必须为 open；跨系统不提醒；
 * - 当前或上一帧 viewer 已选该课（或已选名单含该课）→ 不提醒。
 */
export function detectEnrollSeatAlerts(
  prev: EnrollSeatAlertSnapshot | null | undefined,
  next: EnrollSeatAlertSnapshot | null | undefined,
): EnrollSeatAlert[] {
  if (!prev || !next) return []
  if (next.system.phase !== 'open') return []
  if (prev.system.id !== next.system.id) return []
  const enrolled = new Set([...enrolledCourseIds(prev), ...enrolledCourseIds(next)])
  const prevById = new Map(prev.courses.map((course) => [course.id, course]))
  const alerts: EnrollSeatAlert[] = []
  for (const course of next.courses) {
    const before = prevById.get(course.id)
    if (!before || before.remaining !== 0) continue
    if (!(course.remaining > 0)) continue
    if (enrolled.has(course.id)) continue
    alerts.push({
      courseId: course.id,
      title: course.title,
      remaining: course.remaining,
      message: formatEnrollSeatAlertMessage(course.title, course.remaining),
    })
  }
  return alerts
}

/**
 * 按最新权威状态裁剪已显示的提醒：系统不再 open、课程已满/被移除、或本人已选该课时移除；
 * 剩余名额有变化则同步更新文案（保留未变化条目的对象引用，便于调用方判断是否需要 setState）。
 */
export function pruneEnrollSeatAlerts(
  alerts: readonly EnrollSeatAlert[],
  state: EnrollSeatAlertSnapshot | null | undefined,
): EnrollSeatAlert[] {
  if (!state || state.system.phase !== 'open') return []
  const enrolled = enrolledCourseIds(state)
  const byId = new Map(state.courses.map((course) => [course.id, course]))
  const kept: EnrollSeatAlert[] = []
  for (const alert of alerts) {
    const course = byId.get(alert.courseId)
    if (!course || !(course.remaining > 0) || enrolled.has(alert.courseId)) continue
    if (course.title === alert.title && course.remaining === alert.remaining) {
      kept.push(alert)
    } else {
      kept.push({
        courseId: alert.courseId,
        title: course.title,
        remaining: course.remaining,
        message: formatEnrollSeatAlertMessage(course.title, course.remaining),
      })
    }
  }
  return kept
}

/** 合并新提醒：同一课程只保留一条（新提醒覆盖旧文案），其余保持既有顺序 */
export function mergeEnrollSeatAlerts(
  existing: readonly EnrollSeatAlert[],
  incoming: readonly EnrollSeatAlert[],
): EnrollSeatAlert[] {
  if (existing.length === 0) return [...incoming]
  if (incoming.length === 0) return [...existing]
  const byId = new Map(existing.map((alert) => [alert.courseId, alert]))
  for (const alert of incoming) byId.set(alert.courseId, alert)
  return [...byId.values()]
}
