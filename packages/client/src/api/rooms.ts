import { resolveBackend, type RoomSummary } from '@colanwrite/shared'

/**
 * API 基地址。
 * 前端可能托管在静态站，API 在另一台机器上，所以不能写死相对路径。
 * 与 WebSocket 使用同一套后端解析逻辑，避免两处地址不一致。
 */
function apiBase(): string {
  const b = resolveBackend()
  return b ? b.origin : ''
}

export interface RoomDetail {
  code: string
  name: string
  title: string
  users?: number
  /** 是否需要口令才能进入 */
  hasPassword?: boolean
}

async function getJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${apiBase()}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  if (!res.ok) {
    let detail = `${res.status}`
    try {
      const body = (await res.json()) as { error?: string }
      if (body.error) detail = body.error
    } catch { /* 响应体不是 JSON，保留状态码 */ }
    throw new Error(detail)
  }
  return (await res.json()) as T
}

/** 列出活跃房间。服务端不可用时返回空数组而不是抛错，让首页仍可手动建房间。 */
export async function listRooms(): Promise<RoomSummary[]> {
  try {
    const data = await getJson<{ rooms: RoomSummary[] }>('/api/rooms')
    return data.rooms ?? []
  } catch {
    return []
  }
}

export async function createRoom(title?: string, password?: string): Promise<RoomDetail> {
  return getJson<RoomDetail>('/api/rooms', {
    method: 'POST',
    body: JSON.stringify({ title, password: password || undefined }),
  })
}

export async function getRoom(code: string): Promise<RoomDetail> {
  return getJson<RoomDetail>(`/api/rooms/${encodeURIComponent(code)}`)
}

/** 探测服务端是否可用（方案 B）。方案 A 只有信令时该接口不存在。 */
export async function checkServer(): Promise<boolean> {
  try {
    await getJson<{ ok: boolean }>('/api/health')
    return true
  } catch {
    return false
  }
}
