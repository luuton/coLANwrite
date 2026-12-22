import type {
  EnrollActionRequest, EnrollAdminMember, EnrollAdminRole, EnrollAdminState,
  EnrollCourseSeed, EnrollCourseState, EnrollCourseUpdateInput, EnrollIdentifyRequest,
  EnrollIdentifyResponse, EnrollPublicState, EnrollResponse, EnrollSystem,
} from '@colanwrite/shared/enroll'
import { resolveApiOrigin, resolveApiWsOrigin } from './origin.ts'

/** 与房间 API 相同：前端可能由静态站托管，接口地址跟随 resolveBackend() */
function apiBase(origin?: string): string {
  return resolveApiOrigin(origin)
}

function wsBase(origin?: string): string {
  return resolveApiWsOrigin(origin)
}

export class EnrollApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'EnrollApiError'
    this.status = status
  }
}

const REQUEST_TIMEOUT_MS = 8_000

async function parseError(res: Response): Promise<string> {
  try {
    const body = await res.json() as { error?: unknown }
    if (typeof body.error === 'string' && body.error) return body.error
  } catch { /* 非 JSON 错误体，保留状态码 */ }
  return '服务暂时不可用，请稍后重试'
}

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
  externalSignal?: AbortSignal,
  origin?: string,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const abort = () => controller.abort()
  if (externalSignal?.aborted) controller.abort()
  else externalSignal?.addEventListener('abort', abort)
  try {
    const res = await fetch(`${apiBase(origin)}${path}`, {
      ...init,
      signal: controller.signal,
      cache: 'no-store',
      headers: {
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    })
    const body = await res.json().catch(() => null) as unknown
    if (!res.ok) {
      const message = body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : '服务暂时不可用，请稍后重试'
      throw new EnrollApiError(res.status, message)
    }
    return body as T
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', abort)
  }
}

function ownerInit(ownerToken: string, init: RequestInit = {}): RequestInit {
  return { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${ownerToken}` } }
}

function encodeId(value: string): string {
  return encodeURIComponent(value)
}

function isPublicState(value: unknown): value is EnrollPublicState {
  if (!value || typeof value !== 'object') return false
  const state = value as Partial<EnrollPublicState>
  return typeof state.version === 'number' && Array.isArray(state.courses) &&
    !!state.system && typeof state.system.id === 'string' && typeof state.system.title === 'string'
}

export async function createEnrollSystem(
  title: string,
  origin?: string,
): Promise<{ system: EnrollSystem; ownerToken: string }> {
  return requestJson<{ system: EnrollSystem; ownerToken: string }>('/api/enroll/systems', {
    method: 'POST',
    body: JSON.stringify({ title }),
  }, undefined, origin)
}

/** 学生端公开快照；携带 identityToken 时只额外返回本人的选课状态 */
export async function fetchPublicEnrollState(
  systemId: string,
  identityToken?: string | null,
  signal?: AbortSignal,
  origin?: string,
): Promise<EnrollPublicState> {
  const headers = identityToken ? { Authorization: `Bearer ${identityToken}` } : undefined
  const data = await requestJson<{ state: EnrollPublicState }>(
    `/api/enroll/systems/${encodeId(systemId)}/public`,
    { headers },
    signal,
    origin,
  )
  if (!isPublicState(data.state)) throw new EnrollApiError(200, '课程信息异常，请稍后重试')
  return data.state
}

/** 预留的身份识别接口；当前默认实现为格式校验占位 */
export async function identifyEnrollStudent(
  systemId: string,
  input: EnrollIdentifyRequest,
  origin?: string,
): Promise<EnrollIdentifyResponse> {
  return requestJson<EnrollIdentifyResponse>(
    `/api/enroll/systems/${encodeId(systemId)}/identify`,
    { method: 'POST', body: JSON.stringify(input) },
    undefined,
    origin,
  )
}

export async function fetchAdminEnrollState(
  systemId: string,
  ownerToken: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<EnrollAdminState> {
  const data = await requestJson<{ state: EnrollAdminState }>(
    `/api/enroll/systems/${encodeId(systemId)}/admin`,
    ownerInit(ownerToken),
    signal,
    origin,
  )
  return data.state
}

export async function addEnrollCourse(
  systemId: string,
  ownerToken: string,
  input: EnrollCourseSeed,
  origin?: string,
): Promise<EnrollCourseState> {
  const data = await requestJson<{ course: EnrollCourseState }>(
    `/api/enroll/systems/${encodeId(systemId)}/courses`,
    ownerInit(ownerToken, { method: 'POST', body: JSON.stringify(input) }),
    undefined,
    origin,
  )
  return data.course
}

export async function updateEnrollCourse(
  systemId: string,
  ownerToken: string,
  courseId: string,
  input: EnrollCourseUpdateInput,
  origin?: string,
): Promise<EnrollCourseState> {
  const data = await requestJson<{ course: EnrollCourseState }>(
    `/api/enroll/systems/${encodeId(systemId)}/courses/${encodeId(courseId)}/update`,
    ownerInit(ownerToken, { method: 'POST', body: JSON.stringify(input) }),
    undefined,
    origin,
  )
  return data.course
}

export async function removeEnrollCourse(
  systemId: string,
  ownerToken: string,
  courseId: string,
  origin?: string,
): Promise<void> {
  await requestJson<{ ok: true }>(
    `/api/enroll/systems/${encodeId(systemId)}/courses/${encodeId(courseId)}/remove`,
    ownerInit(ownerToken, { method: 'POST' }),
    undefined,
    origin,
  )
}

/** 创建者手动开始选课（未开始→进行中） */
export async function startEnrollSystem(
  systemId: string,
  ownerToken: string,
  origin?: string,
): Promise<EnrollSystem> {
  const data = await requestJson<{ system: EnrollSystem }>(
    `/api/enroll/systems/${encodeId(systemId)}/start`,
    ownerInit(ownerToken, { method: 'POST' }),
    undefined,
    origin,
  )
  return data.system
}

/** 创建者关闭选课（未开始/进行中→已结束），关闭后不可重新开始 */
export async function closeEnrollSystem(
  systemId: string,
  ownerToken: string,
  origin?: string,
): Promise<EnrollSystem> {
  const data = await requestJson<{ system: EnrollSystem }>(
    `/api/enroll/systems/${encodeId(systemId)}/close`,
    ownerInit(ownerToken, { method: 'POST' }),
    undefined,
    origin,
  )
  return data.system
}

/** 创建者设置定时开始时间（毫秒时间戳）；startAt=null 取消定时 */
export async function scheduleEnrollStart(
  systemId: string,
  ownerToken: string,
  startAt: number | null,
  origin?: string,
): Promise<EnrollSystem> {
  const data = await requestJson<{ system: EnrollSystem }>(
    `/api/enroll/systems/${encodeId(systemId)}/schedule`,
    ownerInit(ownerToken, { method: 'POST', body: JSON.stringify({ startAt }) }),
    undefined,
    origin,
  )
  return data.system
}

/** 创建者设置定时自动结束时间（毫秒时间戳）；closeAt=null 取消定时结束 */
export async function scheduleEnrollClose(
  systemId: string,
  ownerToken: string,
  closeAt: number | null,
  origin?: string,
): Promise<EnrollSystem> {
  const data = await requestJson<{ system: EnrollSystem }>(
    `/api/enroll/systems/${encodeId(systemId)}/schedule-close`,
    ownerInit(ownerToken, { method: 'POST', body: JSON.stringify({ closeAt }) }),
    undefined,
    origin,
  )
  return data.system
}

/** 创建者删除整个选课系统；成功后服务端课程、名单、名额与身份 token 均失效 */
export async function deleteEnrollSystem(
  systemId: string,
  ownerToken: string,
  origin?: string,
): Promise<void> {
  await requestJson<{ ok: true; id: string }>(
    `/api/enroll/systems/${encodeId(systemId)}/delete`,
    ownerInit(ownerToken, { method: 'POST' }),
    undefined,
    origin,
  )
}

/** 创建者配置学生标识正则校验、提示文字与可选允许名单（正则按整串匹配） */
export async function setEnrollStudentIdRule(
  systemId: string,
  ownerToken: string,
  input: { pattern: string; hint?: string; allowedStudentIds?: string[] | null },
  origin?: string,
): Promise<EnrollSystem> {
  const data = await requestJson<{ system: EnrollSystem }>(
    `/api/enroll/systems/${encodeId(systemId)}/identity-config`,
    ownerInit(ownerToken, { method: 'POST', body: JSON.stringify(input) }),
    undefined,
    origin,
  )
  return data.system
}

/** 管理员/创建者配置学生端退课与退出候补的二次确认策略 */
export async function setEnrollConfirmPolicy(
  systemId: string,
  token: string,
  input: { confirmDrop?: boolean; confirmCancelWaitlist?: boolean },
  origin?: string,
): Promise<EnrollSystem> {
  const data = await requestJson<{ system: EnrollSystem }>(
    `/api/enroll/systems/${encodeId(systemId)}/confirm-policy`,
    ownerInit(token, { method: 'POST', body: JSON.stringify(input) }),
    undefined,
    origin,
  )
  return data.system
}

/** 创建者添加管理员：返回的 token 只出现一次，需要调用方提示保存 */
export async function createEnrollAdmin(
  systemId: string,
  ownerToken: string,
  input: { label: string; role: EnrollAdminRole },
  origin?: string,
): Promise<{ admin: EnrollAdminMember; token: string }> {
  return requestJson<{ admin: EnrollAdminMember; token: string }>(
    `/api/enroll/systems/${encodeId(systemId)}/admins`,
    ownerInit(ownerToken, { method: 'POST', body: JSON.stringify(input) }),
    undefined,
    origin,
  )
}

/** 创建者撤销管理员；该凭证立即失效 */
export async function revokeEnrollAdmin(
  systemId: string,
  ownerToken: string,
  adminId: string,
  origin?: string,
): Promise<void> {
  await requestJson<{ ok: true; id: string }>(
    `/api/enroll/systems/${encodeId(systemId)}/admins/${encodeId(adminId)}/revoke`,
    ownerInit(ownerToken, { method: 'POST' }),
    undefined,
    origin,
  )
}

async function requestBlob(
  path: string,
  init: RequestInit = {},
  externalSignal?: AbortSignal,
  origin?: string,
): Promise<Blob> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const abort = () => controller.abort()
  if (externalSignal?.aborted) controller.abort()
  else externalSignal?.addEventListener('abort', abort)
  try {
    const res = await fetch(`${apiBase(origin)}${path}`, {
      ...init,
      signal: controller.signal,
      cache: 'no-store',
    })
    if (!res.ok) throw new EnrollApiError(res.status, await parseError(res))
    return await res.blob()
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', abort)
  }
}

/** 创建者导出选课结果（.xlsx，含系统信息、课程汇总与完整名单） */
export function exportEnrollExcel(
  systemId: string,
  ownerToken: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<Blob> {
  return requestBlob(
    `/api/enroll/systems/${encodeId(systemId)}/export.xlsx`,
    { headers: { Authorization: `Bearer ${ownerToken}` } },
    signal,
    origin,
  )
}

/** 创建者导出选课结果（单表扁平 .csv 名单，非 xlsx） */
export function exportEnrollCsv(
  systemId: string,
  ownerToken: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<Blob> {
  return requestBlob(
    `/api/enroll/systems/${encodeId(systemId)}/export.csv`,
    { headers: { Authorization: `Bearer ${ownerToken}` } },
    signal,
    origin,
  )
}

type EnrollAction = 'enroll' | 'drop' | 'waitlist' | 'waitlist/cancel'

async function postOnce(
  systemId: string,
  action: EnrollAction,
  input: EnrollActionRequest,
  origin?: string,
): Promise<EnrollResponse> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await fetch(`${apiBase(origin)}/api/enroll/systems/${encodeId(systemId)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: controller.signal,
      cache: 'no-store',
    })
    let body: unknown = null
    try { body = await res.json() } catch { /* 错误响应可能不是 JSON */ }
    if (res.status === 401) {
      const message = body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : '请先完成身份识别'
      throw new EnrollApiError(401, message)
    }
    // FULL / DUPLICATE 等业务失败也带 200；INVALID/COURSE_NOT_FOUND 带 400/404，
    // 只要响应体是合法裁决结果就按业务结果返回，交给界面统一提示。
    if (body && typeof body === 'object' && typeof (body as EnrollResponse).ok === 'boolean' &&
        typeof (body as EnrollResponse).courseId === 'string' &&
        typeof (body as EnrollResponse).studentId === 'string') {
      return body as EnrollResponse
    }
    if (!res.ok) {
      const message = body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : '服务暂时不可用，请稍后重试'
      throw new EnrollApiError(res.status, message)
    }
    throw new EnrollApiError(res.status, '服务返回异常，请稍后重试')
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 传输层重试只复用同一个 nonce 与 identityToken：若第一次请求已到达服务端但响应丢失，
 * 重试会命中服务端幂等缓存，不会重复占座或二次退课。
 */
async function postAdjudication(
  systemId: string,
  action: EnrollAction,
  input: EnrollActionRequest,
  origin?: string,
): Promise<EnrollResponse> {
  try {
    return await postOnce(systemId, action, input, origin)
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    await new Promise((resolve) => setTimeout(resolve, 250))
    return postOnce(systemId, action, input, origin)
  }
}

export function enrollCourse(systemId: string, input: EnrollActionRequest, origin?: string): Promise<EnrollResponse> {
  return postAdjudication(systemId, 'enroll', input, origin)
}

export function dropCourse(systemId: string, input: EnrollActionRequest, origin?: string): Promise<EnrollResponse> {
  return postAdjudication(systemId, 'drop', input, origin)
}

export function joinWaitlist(systemId: string, input: EnrollActionRequest, origin?: string): Promise<EnrollResponse> {
  return postAdjudication(systemId, 'waitlist', input, origin)
}

export function cancelWaitlist(systemId: string, input: EnrollActionRequest, origin?: string): Promise<EnrollResponse> {
  return postAdjudication(systemId, 'waitlist/cancel', input, origin)
}

export async function removeWaitlistedStudent(
  systemId: string, ownerToken: string, courseId: string, studentId: string, origin?: string,
): Promise<void> {
  await requestJson(`/api/enroll/systems/${encodeId(systemId)}/waitlist/remove`,
    ownerInit(ownerToken, { method: 'POST', body: JSON.stringify({ courseId, studentId }) }),
    undefined, origin)
}

/** 名额变更推送 WebSocket 地址；按选课系统隔离，只广播脱敏公开快照 */
export function enrollEventsUrl(systemId: string, origin?: string): string {
  return `${wsBase(origin)}/enroll-ws?system=${encodeURIComponent(systemId)}`
}
