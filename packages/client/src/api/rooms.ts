import {
  isRoomKind, resolveCredentialOrigin,
  type RoomKind, type RoomSummary,
} from '@colanwrite/shared'
import { probeApi } from './connectionProbe.ts'
import { resolveApiOrigin } from './origin.ts'

/**
 * API 基地址。
 * 前端可能托管在静态站，API 在另一台机器上，所以不能写死相对路径。
 * 与 WebSocket 使用同一套后端解析逻辑，避免两处地址不一致。
 */
function apiBase(origin?: string): string {
  return resolveApiOrigin(origin)
}

// P2P 端在信令服务退出后无法查房。只记是否需要重新输入，不存口令或摘要。
function protectedRoomKey(code: string): string {
  return `colanwrite:protected:${apiBase()}:${code}`
}

export function rememberRoomProtection(code: string, required: boolean): void {
  try {
    if (required) localStorage.setItem(protectedRoomKey(code), '1')
    else localStorage.removeItem(protectedRoomKey(code))
  } catch { /* 隐私模式下仍可通过邀请链接提示 */ }
}

export function wasRoomProtected(code: string): boolean {
  try { return localStorage.getItem(protectedRoomKey(code)) === '1' } catch { return false }
}

export interface RoomDetail {
  code: string
  name: string
  title: string
  /** 房间类型，创建时确定且不可更改 */
  kind: RoomKind
  users?: number
  /** 是否需要口令才能进入 */
  hasPassword?: boolean
  /** 是否不在公开房间列表中显示；仍可通过短码或邀请链接加入 */
  unlisted?: boolean
  /** 仅创建时返回一次，客户端应存入 localStorage */
  ownerToken?: string
}

type RawRoomDetail = Omit<RoomDetail, 'kind'> & { kind?: unknown }
type RawRoomSummary = Omit<RoomSummary, 'kind'> & { kind?: unknown }
type RawAdminRoom = Omit<AdminRoom, 'kind' | 'unlisted'> & { kind?: unknown; unlisted?: unknown }

/** 旧服务端没有 kind 字段时按普通文档房间处理。 */
function normalizeRoomKind(value: unknown): RoomKind {
  return isRoomKind(value) ? value : 'doc'
}

function normalizeRoomDetail(raw: RawRoomDetail): RoomDetail {
  return { ...raw, kind: normalizeRoomKind(raw.kind), unlisted: raw.unlisted === true }
}

function normalizeRoomSummary(raw: RawRoomSummary): RoomSummary {
  return { ...raw, kind: normalizeRoomKind(raw.kind) }
}

/** 保留 HTTP 状态码，让界面区分房间不存在、已关闭和网络暂时不可用。 */
export class RoomApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'RoomApiError'
    this.status = status
  }
}

async function getJson<T>(path: string, init?: RequestInit, origin?: string): Promise<T> {
  const res = await fetch(`${apiBase(origin)}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  if (!res.ok) {
    let detail = `${res.status}`
    try {
      const body = (await res.json()) as { error?: string }
      if (body.error) detail = body.error
    } catch { /* 响应体不是 JSON，保留状态码 */ }
    throw new RoomApiError(res.status, detail)
  }
  return (await res.json()) as T
}

/** 列出活跃房间。服务端不可用时返回空数组而不是抛错，让首页仍可手动建房间。 */
export async function listRooms(origin?: string): Promise<RoomSummary[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  try {
    const data = await getJson<{ rooms?: RawRoomSummary[] }>('/api/rooms', { signal: controller.signal }, origin)
    return (data.rooms ?? []).map(normalizeRoomSummary)
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

export async function createRoom(
  title?: string,
  password?: string,
  kind: RoomKind = 'doc',
  unlisted = false,
  origin?: string,
): Promise<RoomDetail> {
  // 文档房间保持旧请求体；电子表格必须显式声明类型，由服务端固定下来。
  const body: { title?: string; password?: string; kind?: RoomKind; unlisted?: boolean } = {
    title,
    password: password || undefined,
  }
  if (kind === 'sheet') body.kind = kind
  if (unlisted) body.unlisted = true
  const room = await getJson<RawRoomDetail>('/api/rooms', {
    method: 'POST',
    body: JSON.stringify(body),
  }, origin)
  return normalizeRoomDetail(room)
}

export async function getRoom(code: string, signal?: AbortSignal, origin?: string): Promise<RoomDetail> {
  const room = await getJson<RawRoomDetail>(
    `/api/rooms/${encodeURIComponent(code)}`,
    { signal, cache: 'no-store' },
    origin,
  )
  return normalizeRoomDetail(room)
}

type RoomAccess = 'public' | 'protected' | 'closed' | 'missing' | 'unavailable'

/** 短时间内查不到服务端时，允许加载 IndexedDB 中的本地文档。 */
export async function checkRoomAccess(code: string, origin?: string): Promise<RoomAccess> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 3000)
  try {
    const room = await getRoom(code, controller.signal, origin)
    return room.hasPassword ? 'protected' : 'public'
  } catch (e) {
    if (e instanceof RoomApiError) {
      if (e.status === 410) return 'closed'
      if (e.status === 404) return 'missing'
    }
    return 'unavailable'
  } finally {
    clearTimeout(timeout)
  }
}

/** 只验证 HTTP 接口。静态站回退到首页或请求超时，都不能判定服务可用。 */
export async function checkServer(origin = apiBase()): Promise<boolean> {
  return (await probeApi(origin)).state === 'ok'
}

/** 关闭自己创建的房间。token 来自创建时的响应。 */
export async function closeRoom(code: string, ownerToken: string, origin?: string): Promise<void> {
  await getJson<{ ok: boolean }>(`/api/rooms/${encodeURIComponent(code)}/close`, {
    method: 'POST',
    body: JSON.stringify({ ownerToken }),
  }, origin)
}

export interface AdminRoom {
  code: string
  title: string
  /** 房间类型；旧服务端缺省时按文档房间处理 */
  kind: RoomKind
  users: number
  updatedAt: number
  hasPassword: boolean
  closed: boolean
  createdAt: number
  closedAt: number | null
  hasOwner: boolean
  /** 是否选择不在公开房间列表中显示 */
  unlisted: boolean
  /** 该房间文档在服务器上的字节数 */
  diskBytes: number
}

export interface AdminStats {
  total: number
  active: number
  closed: number
  users: number
  collectForms: number
  enrollSystems: number
}

export interface AdminCollectForm {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  shardCount: number
  columnCount: number
  hasOwner: boolean
  diskBytes: number
}

export interface AdminEnrollSystem {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  stateVersion: number
  courseCount: number
  enrolledCount: number
  hasOwner: boolean
}

export interface AdminRuntime {
  uptimeSec: number
  rssMB: number
  heapUsedMB: number
  nodeVersion: string
  /** data 目录总占用字节数 */
  diskBytes: number
}

export interface AdminData {
  rooms: AdminRoom[]
  collectForms: AdminCollectForm[]
  enrollSystems: AdminEnrollSystem[]
  stats: AdminStats
  runtime: AdminRuntime
}

/** 按规范化后端 origin 分开保存的管理令牌（sessionStorage，当前标签页会话）。 */
const ADMIN_TOKENS_KEY = 'colanwrite:adminTokensByOrigin'

function adminHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` }
}

/** 校验管理令牌是否有效；401/403 返回 false，其他服务/网络错误抛出带状态码的异常。 */
export async function verifyAdminToken(token: string, origin?: string): Promise<boolean> {
  try {
    await getJson<{ ok: boolean }>('/api/admin/verify', { headers: adminHeaders(token) }, origin)
    return true
  } catch (error) {
    if (error instanceof RoomApiError && (error.status === 401 || error.status === 403)) return false
    throw error
  }
}

/** 后端管理面板数据。需要管理令牌 */
export async function adminRooms(token: string, origin?: string): Promise<AdminData> {
  const data = await getJson<Omit<AdminData, 'rooms'> & { rooms?: RawAdminRoom[] }>('/api/admin/rooms', {
    headers: adminHeaders(token),
  }, origin)
  return {
    ...data,
    rooms: (data.rooms ?? []).map((room) => ({
      ...room,
      kind: normalizeRoomKind(room.kind),
      unlisted: room.unlisted === true,
    })),
  }
}

/** 管理端强制关闭任意房间 */
export async function adminCloseRoom(code: string, token: string, origin?: string): Promise<void> {
  await getJson<{ ok: boolean }>(`/api/admin/rooms/${encodeURIComponent(code)}/close`, {
    method: 'POST',
    headers: adminHeaders(token),
  }, origin)
}

/** 管理端删除房间记录 */
export async function adminRemoveRoom(code: string, token: string, origin?: string): Promise<void> {
  const res = await fetch(`${apiBase(origin)}/api/admin/rooms/${encodeURIComponent(code)}`, {
    method: 'DELETE',
    headers: adminHeaders(token),
  })
  if (!res.ok) {
    let detail = `${res.status}`
    try { const b = await res.json() as { error?: string }; if (b.error) detail = b.error } catch { /* ignore */ }
    throw new RoomApiError(res.status, detail)
  }
}

async function adminDelete(path: string, token: string, origin?: string): Promise<void> {
  const res = await fetch(`${apiBase(origin)}${path}`, {
    method: 'DELETE',
    headers: adminHeaders(token),
  })
  if (!res.ok) {
    let detail = `${res.status}`
    try { const b = await res.json() as { error?: string }; if (b.error) detail = b.error } catch { /* ignore */ }
    throw new RoomApiError(res.status, detail)
  }
}

/** 管理端删除收集表（同时清理全部分片文档与填写数据） */
export async function adminRemoveCollectForm(id: string, token: string, origin?: string): Promise<void> {
  await adminDelete(`/api/admin/collect-forms/${encodeURIComponent(id)}`, token, origin)
}

/** 管理端删除选课系统（清理课程、名单与名额状态） */
export async function adminRemoveEnrollSystem(id: string, token: string, origin?: string): Promise<void> {
  await adminDelete(`/api/admin/enroll-systems/${encodeURIComponent(id)}`, token, origin)
}

function readAdminTokenMap(): Record<string, unknown> {
  try {
    const raw = sessionStorage.getItem(ADMIN_TOKENS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return { ...(parsed as Record<string, unknown>) }
  } catch {
    return {}
  }
}

/**
 * 管理令牌只保存在 sessionStorage，并按规范化后端 origin 隔离。
 * 旧版无 origin 的 sessionStorage/localStorage 令牌保留原处但不自动读取或迁移。
 */
export function loadAdminToken(origin?: string): string {
  const scope = resolveCredentialOrigin(origin)
  if (!scope) return ''
  const token = readAdminTokenMap()[scope]
  return typeof token === 'string' && token.length > 0 ? token : ''
}

export function saveAdminToken(token: string, origin?: string): void {
  const scope = resolveCredentialOrigin(origin)
  if (!scope) return
  const map = readAdminTokenMap()
  if (token) map[scope] = token
  else delete map[scope]
  try {
    sessionStorage.setItem(ADMIN_TOKENS_KEY, JSON.stringify(map))
  } catch { /* 隐私模式忽略 */ }
}

/** 创建者修改房间标题 */
export async function renameRoom(code: string, title: string, ownerToken: string, origin?: string): Promise<void> {
  await getJson<{ ok: boolean }>(`/api/rooms/${encodeURIComponent(code)}/title`, {
    method: 'POST',
    body: JSON.stringify({ title, ownerToken }),
  }, origin)
}

/** 管理端修改任意房间标题 */
export async function adminRenameRoom(code: string, title: string, token: string, origin?: string): Promise<void> {
  await getJson<{ ok: boolean }>(`/api/admin/rooms/${encodeURIComponent(code)}/title`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ title }),
  }, origin)
}

export type JoinResolution =
  | { kind: 'room'; code: string; title: string; roomKind: RoomKind; hasPassword: boolean; closed: boolean }
  | { kind: 'collect'; code: string; title: string }
  | { kind: 'enroll'; code: string; title: string }
  | { kind: 'missing' }
  | { kind: 'unavailable' }

/**
 * 统一短码入房预检：服务端按同一命名空间解析文档房间、收集表或选课系统。
 * 找不到返回 missing；网络/超时/非预期状态返回 unavailable，允许后续离线回退。
 */
export async function resolveJoinCode(code: string, origin?: string): Promise<JoinResolution> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  try {
    const res = await fetch(`${apiBase(origin)}/api/join/${encodeURIComponent(code)}`, {
      signal: controller.signal,
      cache: 'no-store',
    })
    if (res.ok) {
      const data = await res.json() as Record<string, unknown>
      if (typeof data.code !== 'string' || typeof data.title !== 'string') return { kind: 'unavailable' }
      if (data.kind === 'room') {
        return {
          kind: 'room', code: data.code, title: data.title,
          roomKind: isRoomKind(data.roomKind) ? data.roomKind : 'doc',
          hasPassword: data.hasPassword === true, closed: data.closed === true,
        }
      }
      if (data.kind === 'collect' || data.kind === 'enroll') {
        return { kind: data.kind, code: data.code, title: data.title }
      }
      return { kind: 'unavailable' }
    }
    if (res.status === 404 || res.status === 400) return { kind: 'missing' }
    return { kind: 'unavailable' }
  } catch {
    return { kind: 'unavailable' }
  } finally {
    clearTimeout(timer)
  }
}
