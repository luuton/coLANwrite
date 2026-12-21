import { useEffect, useState } from 'react'

/** GET /api/info 的公开结构；旧服务端没有该接口时为 null */
export interface ServiceInfo {
  service: string
  protocol: number
  version: string
  mode: 'full' | 'backend' | 'p2p' | 'signaling' | string
  capabilities: {
    static?: boolean
    collab?: boolean
    signaling?: boolean
    rooms?: boolean
    roomPassword?: boolean
    readonly?: boolean
    persistence?: boolean
    export?: string[]
    enroll?: boolean
    forms?: boolean
  }
  endpoints?: Record<string, string | null>
}

const CACHE_MS = 30_000
export function isServiceInfo(value: unknown): value is ServiceInfo {
  if (!value || typeof value !== 'object') return false
  const info = value as Partial<ServiceInfo>
  const capabilities = info.capabilities
  const flags = ['collab', 'signaling', 'static', 'rooms', 'roomPassword', 'readonly', 'persistence', 'enroll', 'forms'] as const
  return info.service === 'colanwrite' && typeof info.mode === 'string' && typeof info.version === 'string'
    && !!capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)
    && flags.every(key => capabilities[key] === undefined || typeof capabilities[key] === 'boolean')
    && (capabilities.export === undefined || (Array.isArray(capabilities.export)
      && capabilities.export.every(format => typeof format === 'string')))
}

const cache = new Map<string, { at: number; info: ServiceInfo | null }>()

export async function fetchServiceInfo(origin: string, signal?: AbortSignal): Promise<ServiceInfo | null> {
  const hit = cache.get(origin)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.info

  try {
    const res = await fetch(origin.replace(/\/$/, '') + '/api/info', {
      cache: 'no-store',
      signal,
    })
    if (!res.ok) {
      // 旧服务端：没有能力声明，按完整能力处理
      cache.set(origin, { at: Date.now(), info: null })
      return null
    }
    const data = await res.json() as ServiceInfo
    if (!isServiceInfo(data)) {
      cache.set(origin, { at: Date.now(), info: null })
      return null
    }
    cache.set(origin, { at: Date.now(), info: data })
    return data
  } catch {
    return null
  }
}

export interface BackendCapabilitiesState {
  info: ServiceInfo | null
  loading: boolean
}

/** 读取后端能力声明；null 表示旧服务端或暂时不可达，按完整能力处理 */
export function useBackendCapabilities(origin: string | null): BackendCapabilitiesState {
  const [info, setInfo] = useState<ServiceInfo | null>(() => {
    if (!origin) return null
    return cache.get(origin)?.info ?? null
  })
  const [loading, setLoading] = useState<boolean>(!!origin)

  useEffect(() => {
    if (!origin) {
      setInfo(null)
      setLoading(false)
      return
    }
    const controller = new AbortController()
    let alive = true
    setLoading(true)
    fetchServiceInfo(origin, controller.signal)
      .then((data) => { if (alive) setInfo(data) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false; controller.abort() }
  }, [origin])

  return { info, loading }
}

export function collabEnabled(info: ServiceInfo | null): boolean {
  return info === null || info.capabilities.collab !== false
}

export function signalingEnabled(info: ServiceInfo | null): boolean {
  return info === null || info.capabilities.signaling !== false
}

export const MODE_LABEL: Record<string, string> = {
  full: '完整服务',
  backend: '服务器模式',
  p2p: 'P2P 直连 + 页面',
  signaling: '仅 P2P 直连',
}
