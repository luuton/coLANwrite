import { useCallback, useEffect, useRef, useState } from 'react'
import * as Y from 'yjs'
import { IndexeddbPersistence } from 'y-indexeddb'
import {
  createProvider,
  colorFromString,
  HistoryRecorder,
  resolveBackend,
  type ResolvedBackend,
  type CollabMode,
  type CollabProvider,
  type CollabStatus,
  type HistoryEntry,
} from '@colanwrite/shared'
import { clientLog } from '../log.ts'
import { createStatusListener } from './statusListener.ts'

const log = clientLog.child('collab')

export type PersistencePhase = 'idle' | 'loading' | 'ready' | 'error'

export interface CollabSession {
  doc: Y.Doc | null
  provider: CollabProvider | null
  status: CollabStatus
  /** 本次会话请求的权限；ws 模式的最终权限以 status.access 为准 */
  access: 'read-write' | 'readonly'
  /** IndexedDB 是否已加载完本地数据（与网络同步是两件事） */
  persistence: PersistencePhase
  /** 最近一次编辑产生的 CRDT update 字节数 */
  lastUpdateBytes: number
  /** 累计发送的 CRDT update 字节数 */
  totalUpdateBytes: number
  reconnect: () => void
  /** 版本历史记录器；doc 未就绪时为 null */
  history: HistoryRecorder | null
  /** 历史条目数，用于界面响应式更新 */
  historySize: number
  /** 清空历史（回放前建议先清，避免把回放本身记进去） */
  clearHistory: () => void
  /** 当前解析出的后端地址；null 表示地址非法 */
  backend: ResolvedBackend | null
}

const EMPTY_STATUS: CollabStatus = { phase: 'connecting', synced: false, peers: [], access: 'read-write' }

export interface UseCollabOptions {
  mode: CollabMode
  room: string
  userName: string
  password?: string
  /** 以观察者身份加入：编辑器只读；ws 模式还由服务端拒绝写入 */
  readOnly?: boolean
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
  const { mode, room, userName, password, readOnly = false, enabled = true } = opts
  // 显示名只是 awareness 身份信息，不能作为会话重建依赖。
  const userNameRef = useRef(userName)
  userNameRef.current = userName

  const [status, setStatus] = useState<CollabStatus>(EMPTY_STATUS)
  const [persistence, setPersistence] = useState<PersistencePhase>('idle')
  const [identity, setIdentity] = useState<{ doc: Y.Doc; provider: CollabProvider } | null>(null)
  const [lastUpdateBytes, setLastUpdateBytes] = useState(0)
  const [totalUpdateBytes, setTotalUpdateBytes] = useState(0)
  const [historySize, setHistorySize] = useState(0)
  const [backend, setBackend] = useState<ResolvedBackend | null>(null)

  // 用 ref 保存实例，避免 React 严格模式下的重复创建
  const sessionRef = useRef<{
    doc: Y.Doc
    provider: CollabProvider
    idb: IndexeddbPersistence | null
    history: HistoryRecorder
  } | null>(null)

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
    setHistorySize(0)

    // 版本历史：记录每一次增量，供回放使用。
    // 上限 5000 条，超出后会把最早的合并成基线（见 shared/history.ts）
    const history = new HistoryRecorder({ maxEntries: 5000 })

    // 1) 先挂本地持久化，保证离线可用
    let disposed = false
    let idb: IndexeddbPersistence | null = null
    let idbTimeout = 0
    try {
      idb = new IndexeddbPersistence(`colanwrite-${room}`, doc)
      idb.on('synced', () => {
        if (disposed) return
        window.clearTimeout(idbTimeout)
        setPersistence('ready')
      })
    } catch (error) {
      log.error('idb-init-failed', error instanceof Error ? error.message : String(error))
      setPersistence('error')
    }
    // 某些环境（隐私模式、禁用存储）下 IndexedDB 不可用，不能让 UI 永远卡在 loading
    if (idb) {
      idbTimeout = window.setTimeout(() => {
        if (disposed) return
        log.warn('idb-timeout', room)
        setPersistence((p) => (p === 'loading' ? 'error' : p))
      }, 5000)
    }

    // 2) 统计增量传输量，供流量面板展示
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      // 历史记录同时收本地与远端，这样回放才反映真实协作过程
      history.record(update, origin)
      setHistorySize(history.size)

      // 流量统计只算本地产生量
      if (origin === 'remote') return
      setLastUpdateBytes(update.length)
      setTotalUpdateBytes((n) => n + update.length)
    }
    doc.on('update', onUpdate)

    // 3) 再连 provider
    // 后端地址可能不是当前页面所在主机：前端可托管在静态站（如 Cloudflare），
    // 而协同服务跑在局域网机器或云服务器上。解析顺序见 shared/backend.ts。
    const resolved = resolveBackend()
    if (!disposed) setBackend(resolved)

    if (!resolved) {
      // 地址非法（例如参数里传了乱七八糟的值），不要静默连到一个错误地址
      log.warn('backend-invalid', location.origin)
      setPersistence('error')
      doc.off('update', onUpdate)
      window.clearTimeout(idbTimeout)
      try { idb?.destroy() } catch { /* 初始化失败时可能已关闭 */ }
      doc.destroy()
      return
    }

    const initialName = userNameRef.current || '匿名'
    const color = colorFromString(initialName)
    let provider: CollabProvider
    try {
      provider = createProvider(mode, doc, {
        room,
        user: { name: initialName, color },
        serverUrl: `${resolved.wsOrigin}/collab`,
        signalingUrl: `${resolved.wsOrigin}/signaling?announceFirst=1`,
        password,
        readOnly,
      })
    } catch (error) {
      log.error(
        'provider-create-failed',
        (mode === 'p2p' ? 'p2p: ' : 'ws: ') + (error instanceof Error ? error.message : String(error))
      )
      setPersistence('error')
      doc.off('update', onUpdate)
      window.clearTimeout(idbTimeout)
      try { idb?.destroy() } catch { /* 初始化失败时可能已关闭 */ }
      doc.destroy()
      return
    }

    const updateStatus = createStatusListener(provider, (s) => {
      if (!disposed) {
        setStatus(s)
        log.debug('status', s.phase + (s.synced ? ' synced' : ''))
      }
    })
    const offStatus = provider.on('status', updateStatus)
    updateStatus(provider.status)

    sessionRef.current = { doc, provider, idb, history }
    setIdentity({ doc, provider })

    return () => {
      disposed = true
      window.clearTimeout(idbTimeout)
      offStatus()
      doc.off('update', onUpdate)
      // 先销毁 provider 再销毁 doc，避免 provider 在销毁期访问已释放的文档
      try { provider.destroy() } catch (error) {
        log.debug('provider-destroy-failed', error instanceof Error ? error.message : String(error))
      }
      try { idb?.destroy() } catch (error) {
        log.debug('idb-destroy-failed', error instanceof Error ? error.message : String(error))
      }
      doc.destroy()
      sessionRef.current = null
    }
  }, [enabled, mode, room, password, readOnly])

  // 改名或手动重连后，把当前身份同步给对应的 awareness，保留历史和流量统计。
  const awareness = identity?.provider.awareness
  useEffect(() => {
    const provider = sessionRef.current?.provider
    if (!awareness || provider?.awareness !== awareness) return
    const name = userName || '匿名'
    const color = colorFromString(name)
    const readOnly = provider.access === 'readonly'
    const local = awareness.getLocalState()?.user
    if (local?.name === name && local.color === color && local.readOnly === readOnly) return
    awareness.setLocalStateField('user', { ...local, name, color, readOnly })
  }, [userName, awareness, status.access])

  const reconnect = useCallback(() => {
    sessionRef.current?.provider.reconnect()
  }, [])

  const clearHistory = useCallback(() => {
    sessionRef.current?.history.clear()
    setHistorySize(0)
  }, [])

  const actualAccess = status.access
  return {
    doc: identity?.doc ?? null,
    provider: identity?.provider ?? null,
    status,
    access: actualAccess,
    persistence,
    lastUpdateBytes,
    totalUpdateBytes,
    reconnect,
    history: sessionRef.current?.history ?? null,
    historySize,
    clearHistory,
    backend,
  }
}
