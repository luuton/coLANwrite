import { useCallback, useEffect, useRef, useState } from 'react'
import * as Y from 'yjs'
import { IndexeddbPersistence } from 'y-indexeddb'
import {
  createProvider,
  colorFromString,
  type CollabMode,
  type CollabProvider,
  type CollabStatus,
} from '@colanwrite/shared'

export type PersistencePhase = 'idle' | 'loading' | 'ready' | 'error'

export interface CollabSession {
  doc: Y.Doc | null
  provider: CollabProvider | null
  status: CollabStatus
  /** IndexedDB 是否已加载完本地数据（与网络同步是两件事） */
  persistence: PersistencePhase
  /** 最近一次编辑产生的 CRDT update 字节数 */
  lastUpdateBytes: number
  /** 累计发送的 CRDT update 字节数 */
  totalUpdateBytes: number
  reconnect: () => void
}

const EMPTY_STATUS: CollabStatus = { phase: 'connecting', synced: false, peers: [] }

export interface UseCollabOptions {
  mode: CollabMode
  room: string
  userName: string
  password?: string
  /** 关闭后不创建 provider（用于只读预览或调试） */
  enabled?: boolean
}

/**
 * 协作会话的生命周期管理。
 *
 * 关键顺序（文档 §7.2）：先挂 IndexedDB，再连 provider。
 * 否则首屏会空白等待网络，断网时也不会有本地内容。
 */
export function useCollab(opts: UseCollabOptions): CollabSession {
  const { mode, room, userName, password, enabled = true } = opts

  const [status, setStatus] = useState<CollabStatus>(EMPTY_STATUS)
  const [persistence, setPersistence] = useState<PersistencePhase>('idle')
  const [identity, setIdentity] = useState<{ doc: Y.Doc; provider: CollabProvider } | null>(null)
  const [lastUpdateBytes, setLastUpdateBytes] = useState(0)
  const [totalUpdateBytes, setTotalUpdateBytes] = useState(0)

  // 用 ref 保存实例，避免 React 严格模式下的重复创建
  const sessionRef = useRef<{ doc: Y.Doc; provider: CollabProvider; idb: IndexeddbPersistence } | null>(null)

  useEffect(() => {
    if (!enabled || !room) {
      setIdentity(null)
      setStatus(EMPTY_STATUS)
      setPersistence('idle')
      return
    }

    const doc = new Y.Doc()
    setPersistence('loading')
    setLastUpdateBytes(0)
    setTotalUpdateBytes(0)

    // 1) 先挂本地持久化，保证离线可用
    const idb = new IndexeddbPersistence(`colanwrite-${room}`, doc)
    let disposed = false
    idb.on('synced', () => {
      if (!disposed) setPersistence('ready')
    })
    // 某些环境（隐私模式）下 IndexedDB 不可用，不能让 UI 永远卡在 loading
    const idbTimeout = window.setTimeout(() => {
      if (!disposed) {
        setPersistence((p) => (p === 'loading' ? 'error' : p))
      }
    }, 5000)

    // 2) 统计增量传输量，供流量面板展示
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      // 只统计本地产生的更新，远程更新不计入"我们发出去了多少"
      if (origin === 'remote') return
      setLastUpdateBytes(update.length)
      setTotalUpdateBytes((n) => n + update.length)
    }
    doc.on('update', onUpdate)

    // 3) 再连 provider
    const color = colorFromString(userName || '匿名')
    const provider = createProvider(mode, doc, {
      room,
      user: { name: userName || '匿名', color },
      serverUrl: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/collab`,
      signalingUrl: `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/signaling`,
      password,
    })

    const offStatus = provider.on('status', (s) => {
      if (!disposed) setStatus(s)
    })
    setStatus(provider.status)

    sessionRef.current = { doc, provider, idb }
    setIdentity({ doc, provider })

    return () => {
      disposed = true
      window.clearTimeout(idbTimeout)
      offStatus()
      doc.off('update', onUpdate)
      // 先销毁 provider 再销毁 doc，避免 provider 在销毁期访问已释放的文档
      try { provider.destroy() } catch { /* 已断开时可能抛错 */ }
      try { idb.destroy() } catch { /* ignore */ }
      doc.destroy()
      sessionRef.current = null
    }
  }, [enabled, mode, room, userName, password])

  const reconnect = useCallback(() => {
    sessionRef.current?.provider.reconnect()
  }, [])

  return {
    doc: identity?.doc ?? null,
    provider: identity?.provider ?? null,
    status,
    persistence,
    lastUpdateBytes,
    totalUpdateBytes,
    reconnect,
  }
}
