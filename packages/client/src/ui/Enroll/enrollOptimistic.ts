import type {
  EnrollPublicCourse, EnrollPublicState, EnrollResponse, EnrollViewer,
} from '@colanwrite/shared/enroll'

/**
 * 选课学生端的乐观展示与回滚（纯函数，便于测试）。
 *
 * 公开状态没有完整名单：乐观叠加只改课程计数与当前学生自己的 viewer.enrolled；
 * 权威状态始终来自服务端；失败时丢弃 pending 叠加层即可回滚。
 * HTTP 成功响应与 WS 快照按每门课 version 合并，WS 脱敏帧的 viewer=null 不覆盖本地身份信息。
 */

export type PendingEnrollKind = 'enroll' | 'drop' | 'join' | 'cancel'

export interface PendingEnrollAction {
  kind: PendingEnrollKind
  studentId: string
  nonce: string
}

function cloneCourse(course: EnrollPublicCourse): EnrollPublicCourse {
  return { ...course }
}

function cloneViewer(viewer: EnrollViewer): EnrollViewer {
  return {
    ...viewer,
    ...(viewer.displayName ? { displayName: viewer.displayName } : {}),
    enrolled: viewer.enrolled.map((item) => ({ ...item })),
    ...(viewer.waiting ? { waiting: viewer.waiting.map(item => ({ ...item })) } : {}),
  }
}

export function cloneEnrollState(state: EnrollPublicState): EnrollPublicState {
  return {
    ...state,
    system: { ...state.system },
    courses: state.courses.map(cloneCourse),
    viewer: state.viewer ? cloneViewer(state.viewer) : null,
    identity: { ...state.identity },
  }
}

function replaceCourse(state: EnrollPublicState, next: EnrollPublicCourse): EnrollPublicState {
  const index = state.courses.findIndex((course) => course.id === next.id)
  if (index === -1) return state
  const courses = [...state.courses]
  courses[index] = next
  return { ...state, courses }
}

/** 把本机 pending 动作叠加到公开权威状态，得到学生看到的临时视图 */
export function applyPendingEnroll(
  state: EnrollPublicState,
  courseId: string,
  action: PendingEnrollAction | null,
): EnrollPublicState {
  if (!action || action.kind === 'join' || action.kind === 'cancel') return state
  if (state.system.phase !== 'open') return state
  const course = state.courses.find((item) => item.id === courseId)
  if (!course) return state
  const viewer = state.viewer
  if (!viewer || viewer.studentId !== action.studentId) return state
  const enrolled = viewer.enrolled.some((item) => item.courseId === courseId)
  if (action.kind === 'enroll') {
    if (enrolled || course.used >= course.capacity) return state
    const used = course.used + 1
    const nextCourse: EnrollPublicCourse = {
      ...course,
      used,
      remaining: Math.max(0, course.capacity - used),
    }
    const nextViewer: EnrollViewer = {
      ...viewer,
      enrolled: [...viewer.enrolled, { courseId, seat: used }],
    }
    return { ...replaceCourse(state, nextCourse), viewer: nextViewer }
  }
  // 有候补时退课可能直接递补，不能先显示一个可抢的空位。
  if (!enrolled || course.waitingCount) return state
  const used = Math.max(0, course.used - 1)
  const nextCourse: EnrollPublicCourse = {
    ...course,
    used,
    remaining: Math.max(0, course.capacity - used),
  }
  const nextViewer: EnrollViewer = {
    ...viewer,
    enrolled: viewer.enrolled.filter((item) => item.courseId !== courseId),
  }
  return { ...replaceCourse(state, nextCourse), viewer: nextViewer }
}

/** HTTP 裁决成功后立即并入公开快照（WS 帧可能稍后才到） */
export function applyEnrollSuccess(
  state: EnrollPublicState,
  result: EnrollResponse,
  kind: PendingEnrollKind,
): EnrollPublicState {
  if (!result.ok) return state
  const course = state.courses.find((item) => item.id === result.courseId)
  if (!course) return state
  if (kind === 'join' || kind === 'cancel') {
    const viewer = state.viewer
    if (!viewer || viewer.studentId !== result.studentId || (result.version ?? 0) < course.version) return state
    const waiting = (viewer.waiting ?? []).filter(item => item.courseId !== result.courseId)
    if (kind === 'join') {
      if (!result.position) return state
      waiting.push({ courseId: result.courseId, position: result.position })
    }
    return { ...state, viewer: { ...viewer, waiting } }
  }
  let next: EnrollPublicState = state
  let fallbackSeat = course.used
  if (result.version === undefined || result.version >= course.version) {
    const capacity = result.capacity ?? course.capacity
    const used = result.used ?? course.used
    fallbackSeat = used
    const updated: EnrollPublicCourse = {
      ...course,
      capacity,
      used,
      remaining: Math.max(0, capacity - used),
      version: result.version ?? course.version,
    }
    next = replaceCourse(state, updated)
  }
  const viewer = next.viewer
  if (viewer && viewer.studentId === result.studentId) {
    const enrolled = viewer.enrolled.some((item) => item.courseId === result.courseId)
    if (kind === 'enroll' && !enrolled) {
      next = {
        ...next,
        viewer: {
          ...viewer,
          enrolled: [...viewer.enrolled, { courseId: result.courseId, seat: result.seat ?? fallbackSeat }],
        },
      }
    } else if (kind === 'drop' && enrolled) {
      next = {
        ...next,
        viewer: {
          ...viewer,
          enrolled: viewer.enrolled.filter((item) => item.courseId !== result.courseId),
        },
      }
    }
  }
  return next
}

/**
 * 合并两份公开快照：同一课程只接受 version 不小于当前值的快照；
 * 脱敏 WS 帧的 viewer=null 不覆盖当前学生自己的 viewer。
 */
export function mergeEnrollState(
  current: EnrollPublicState | null,
  incoming: EnrollPublicState,
): EnrollPublicState {
  if (!current) return cloneEnrollState(incoming)
  const currentById = new Map(current.courses.map((course) => [course.id, course]))
  const courses = incoming.courses.map((course) => {
    const existing = currentById.get(course.id)
    if (existing && existing.version > course.version) return cloneCourse(existing)
    return cloneCourse(course)
  })
  // 旧帧可能缺少课程：仅在 incoming 全局版本更旧时保留，避免界面闪退；
  // 较新的完整快照允许反映管理后台移除课程。
  if (incoming.version < current.version) {
    const incomingIds = new Set(courses.map((course) => course.id))
    for (const course of current.courses) {
      if (!incomingIds.has(course.id)) courses.push(cloneCourse(course))
    }
  }
  const courseIds = new Set(courses.map((course) => course.id))
  const rawViewer = incoming.version < current.version && current.viewer?.studentId === incoming.viewer?.studentId
    ? current.viewer
    : incoming.viewer ?? current.viewer
  let viewer: EnrollViewer | null = rawViewer ? cloneViewer(rawViewer) : null
  if (viewer) {
    viewer = {
      ...viewer,
      enrolled: viewer.enrolled.filter((item) => courseIds.has(item.courseId)),
      ...(viewer.waiting ? { waiting: viewer.waiting.filter(item => courseIds.has(item.courseId)) } : {}),
    }
  }
  return {
    system: incoming.version >= current.version ? { ...incoming.system } : { ...current.system },
    version: Math.max(current.version, incoming.version),
    updatedAt: Math.max(current.updatedAt, incoming.updatedAt),
    courses,
    viewer,
    identity: { ...(incoming.version >= current.version ? incoming.identity : current.identity) },
  }
}
