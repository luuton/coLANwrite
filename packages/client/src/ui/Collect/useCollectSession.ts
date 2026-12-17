import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as Y from 'yjs'
import { IndexeddbPersistence } from 'y-indexeddb'
import {
  colorFromString, createProvider, resolveBackend,
  type CollabMode, type CollabPhase, type CollabProvider, type CollabStatus,
} from '@colanwrite/shared'
import { makeNonce } from '@colanwrite/shared/protocol'
import {
  COLLECT_ROW_AUTHOR, COLLECT_ROW_CREATED_AT, COLLECT_ROW_DELETED, COLLECT_ROW_ID,
  COLLECT_SINGLE_SHARD_LIMIT, collectShardCapacity, collectShardDocName,
  sanitizeCollectCellValue, sortCollectRows,
  type CollectColumn, type CollectForm,
} from '@colanwrite/shared/collect'
import { allocateNextShard, FormApiError, getFormShards } from '../../api/forms.ts'
import { clientLog } from '../../log.ts'

const log = clientLog.child('collect-session')

export interface CollectRowView {
  key: string
  shardIndex: number
  rowMap: Y.Map<unknown>
  id: string
  createdAt: number
  author: string
  cells: Record<string, string | number | null>
}

export interface ShardStatusView {
  index: number
  phase: CollabPhase
  synced: boolean
  connections: number
}

export interface FocusPeer {
  name: string
  color: string
}

interface ShardRuntime {
  index: number
  docName: string
  doc: Y.Doc
  provider: CollabProvider
  idb: IndexeddbPersistence | null
  rows: Y.Array<Y.Map<unknown>>
  status: CollabStatus
  offStatus: () => void
  awarenessHandler: () => void
}

export interface CollectSessionOptions {
  form: CollectForm | null
  userName: string
  userColor: string
  mode: CollabMode
  enabled: boolean
  /** 创建者凭证：既用于管理 HTTP 接口，也作为 Hocuspocus 分片鉴权口令 */
  ownerToken: string
}

export interface CollectSession {
  /** 主分片（shard 0）是否已创建 provider */
  ready: boolean
  rows: CollectRowView[]
  loadedShards: number[]
  shardCount: number
  shardStatuses: ShardStatusView[]
  /** key = `${shardIndex}:${rowId}:${columnId}`，值为正在该单元格输入的其他协作者 */
  peerFocus: Map<string, FocusPeer[]>
  onlineNames: string[]
  error: string | null
  loadShard(index: number): Promise<boolean>
  loadNextShard(): Promise<boolean>
  refreshShardCount(): Promise<number>
  addRow(author: string): Promise<{ shardIndex: number }>
  deleteRow(row: CollectRowView): void
  setCell(row: CollectRowView, columnId: string, value: string | number | null): void
  setFocus(shardIndex: number, rowId: string, columnId: string): void
  clearFocus(): void
}

export function collectFocusKey(shardIndex: number, rowId: string, columnId: string): string {
  return `${shardIndex}:${rowId}:${columnId}`
}

function countActiveRows(rows: Y.Array<Y.Map<unknown>>): number {
  let count = 0
  for (const row of rows.toArray()) {
    if (row && typeof row.get === 'function' && row.get(COLLECT_ROW_DELETED) !== true) count += 1
  }
  return count
}

export function useCollectSession(opts: CollectSessionOptions): CollectSession {
  const { form, userName, userColor, mode, enabled, ownerToken } = opts
  const formRef = useRef<CollectForm | null>(form)
  formRef.current = form
  const userRef = useRef({ name: userName, color: userColor })
  userRef.current = { name: userName, color: userColor }
  const modeRef = useRef(mode)
  modeRef.current = mode
  const ownerTokenRef = useRef(ownerToken)
  ownerTokenRef.current = ownerToken
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const runtimesRef = useRef(new Map<number, ShardRuntime>())
  const [revision, setRevision] = useState(0)
  const bump = useCallback(() => { setRevision((value) => value + 1) }, [])
  const [error, setError] = useState<string | null>(null)
  const errorRef = useRef<string | null>(null)
  const setErrorBoth = useCallback((message: string | null) => {
    errorRef.current = message
    setError(message)
  }, [])
  const formId = form?.id ?? ''
  const [shardCount, setShardCountState] = useState(() => form?.shardCount ?? 1)
  const shardCountRef = useRef(shardCount)
  const setShardCountValue = useCallback((next: number) => {
    shardCountRef.current = next
    setShardCountState(next)
  }, [])
  const loadingMoreRef = useRef(false)
  const lastCountCheckRef = useRef(0)
  // 会话代次：表单/模式切换或卸载后，未返回的异步操作不得再创建 provider
  const sessionTokenRef = useRef(0)

  const createRuntime = useCallback((index: number): ShardRuntime | null => {
    const currentForm = formRef.current
    if (!currentForm) return null
    if (index < 0 || index >= shardCountRef.current) return null
    const existing = runtimesRef.current.get(index)
    if (existing) return existing

    if (modeRef.current !== 'ws') {
      setErrorBoth('收集表管理页面需要在服务器模式下使用')
      return null
    }
    const backend = resolveBackend()
    if (!backend) {
      setErrorBoth('无法确定服务地址，请检查服务地址设置')
      return null
    }
    const docName = collectShardDocName(currentForm.id, index)
    const doc = new Y.Doc()
    let idb: IndexeddbPersistence | null = null
    try {
      idb = new IndexeddbPersistence(`colanwrite-${docName}`, doc)
      idb.on('synced', bump)
    } catch (err) {
      log.warn('idb-init-failed', err instanceof Error ? err.message : String(err))
    }
    const rows = doc.getArray<Y.Map<unknown>>('rows')
    const rowsHandler = () => bump()
    rows.observeDeep(rowsHandler)

    const user = userRef.current
    const displayName = user.name.trim() || '匿名'
    const color = user.color || colorFromString(displayName)
    let provider: CollabProvider
    try {
      provider = createProvider(modeRef.current, doc, {
        room: docName,
        user: { name: displayName, color },
        serverUrl: `${backend.wsOrigin}/collab`,
        signalingUrl: `${backend.wsOrigin}/signaling?announceFirst=1`,
        readOnly: false,
        password: ownerTokenRef.current,
      })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      log.error('provider-create-failed', message)
      setErrorBoth(`无法连接收集表：${message}`)
      try { idb?.destroy() } catch { /* ignore */ }
      doc.destroy()
      return null
    }

    const awarenessHandler = () => bump()
    const runtime: ShardRuntime = {
      index,
      docName,
      doc,
      provider,
      idb,
      rows,
      status: provider.status,
      offStatus: () => {},
      awarenessHandler,
    }
    runtime.offStatus = provider.on('status', (status) => {
      runtime.status = status
      bump()
    })
    try { provider.awareness.on('change', awarenessHandler) } catch (err) {
      log.debug('awareness-listen-failed', err instanceof Error ? err.message : String(err))
    }
    runtimesRef.current.set(index, runtime)
    bump()
    return runtime
  }, [bump, setErrorBoth])

  const destroyRuntime = useCallback((runtime: ShardRuntime) => {
    try { runtime.offStatus() } catch { /* ignore */ }
    try { runtime.provider.awareness.off('change', runtime.awarenessHandler) } catch { /* ignore */ }
    try { runtime.provider.destroy() } catch (err) {
      log.debug('provider-destroy-failed', err instanceof Error ? err.message : String(err))
    }
    try { runtime.idb?.destroy() } catch { /* ignore */ }
    try { runtime.doc.destroy() } catch { /* ignore */ }
  }, [])

  useEffect(() => {
    sessionTokenRef.current += 1
    loadingMoreRef.current = false
    lastCountCheckRef.current = 0
    setErrorBoth(null)
    if (!formId || !enabled) return
    if (formRef.current) setShardCountValue(formRef.current.shardCount)
    createRuntime(0)
    return () => {
      // 让仍在等待网络响应的 addRow / loadNextShard 恢复后直接放弃
      sessionTokenRef.current += 1
      loadingMoreRef.current = false
      for (const runtime of runtimesRef.current.values()) destroyRuntime(runtime)
      runtimesRef.current.clear()
    }
  }, [formId, mode, enabled, ownerToken, createRuntime, destroyRuntime, setErrorBoth, setShardCountValue])

  useEffect(() => {
    const displayName = userName.trim() || '匿名'
    const color = userColor || colorFromString(displayName)
    for (const runtime of runtimesRef.current.values()) {
      try {
        runtime.provider.awareness.setLocalStateField('user', { name: displayName, color, readOnly: false })
      } catch { /* provider 可能已销毁 */ }
    }
  }, [userName, userColor])

  const loadedShards = useMemo(
    () => [...runtimesRef.current.keys()].sort((a, b) => a - b),
    [revision],
  )

  const rows = useMemo<CollectRowView[]>(() => {
    if (!form) return []
    const collected: CollectRowView[] = []
    for (const index of [...runtimesRef.current.keys()].sort((a, b) => a - b)) {
      const runtime = runtimesRef.current.get(index)
      if (!runtime) continue
      const items = runtime.rows.toArray()
      for (let i = 0; i < items.length; i++) {
        const rowMap = items[i]
        if (!rowMap || typeof rowMap.get !== 'function') continue
        if (rowMap.get(COLLECT_ROW_DELETED) === true) continue
        const rawId = rowMap.get(COLLECT_ROW_ID)
        const id = typeof rawId === 'string' && rawId.length > 0 ? rawId : `row-${index}-${i}`
        const rawCreatedAt = rowMap.get(COLLECT_ROW_CREATED_AT)
        const createdAt = typeof rawCreatedAt === 'number' && Number.isFinite(rawCreatedAt) ? rawCreatedAt : 0
        const rawAuthor = rowMap.get(COLLECT_ROW_AUTHOR)
        const author = typeof rawAuthor === 'string' ? rawAuthor : ''
        const cells: Record<string, string | number | null> = {}
        for (const column of form.columns) {
          cells[column.id] = sanitizeCollectCellValue(column, rowMap.get(column.id))
        }
        collected.push({
          key: `${index}:${id}`,
          shardIndex: index,
          rowMap,
          id,
          createdAt,
          author,
          cells,
        })
      }
    }
    return sortCollectRows(collected)
  }, [revision, form])

  const shardStatuses = useMemo<ShardStatusView[]>(
    () => [...runtimesRef.current.values()]
      .sort((a, b) => a.index - b.index)
      .map((runtime) => ({
        index: runtime.index,
        phase: runtime.status.phase,
        synced: runtime.status.synced,
        connections: 0,
      })),
    [revision],
  )

  const presence = useMemo(() => {
    const peerFocus = new Map<string, FocusPeer[]>()
    const names = new Set<string>()
    for (const runtime of runtimesRef.current.values()) {
      const awareness = runtime.provider.awareness
      awareness.getStates().forEach((state, clientId) => {
        if (clientId === awareness.clientID) return
        const user = state?.['user'] as { name?: unknown; color?: unknown } | undefined
        const name = typeof user?.name === 'string' && user.name ? user.name : '匿名'
        const color = typeof user?.color === 'string' ? user.color : '#9ca3af'
        names.add(name)
        const focus = state?.['collectFocus'] as
          { shardIndex?: unknown; rowId?: unknown; colId?: unknown } | undefined
        if (focus && typeof focus.rowId === 'string' && typeof focus.colId === 'string') {
          // 以该 awareness 所属分片为准，不信任对端上报的 shardIndex
          const key = collectFocusKey(runtime.index, focus.rowId, focus.colId)
          const list = peerFocus.get(key)
          if (list) list.push({ name, color })
          else peerFocus.set(key, [{ name, color }])
        }
      })
    }
    return { peerFocus, onlineNames: [...names].sort() }
  }, [revision])

  const loadShard = useCallback(async (index: number): Promise<boolean> => {
    if (!formRef.current || !enabledRef.current) return false
    if (index < 0 || index >= shardCountRef.current) return false
    return createRuntime(index) !== null
  }, [createRuntime])

  const refreshShardCount = useCallback(async (): Promise<number> => {
    const currentForm = formRef.current
    if (!currentForm) return shardCountRef.current
    const formId = currentForm.id
    const token = sessionTokenRef.current
    const info = await getFormShards(formId, ownerTokenRef.current)
    if (sessionTokenRef.current !== token || formRef.current?.id !== formId) return shardCountRef.current
    const next = Math.max(shardCountRef.current, info.shardCount)
    setShardCountValue(next)
    return next
  }, [setShardCountValue])

  const loadNextShard = useCallback(async (): Promise<boolean> => {
    const currentForm = formRef.current
    if (loadingMoreRef.current) return false
    if (!currentForm || !enabledRef.current) return false
    const formId = currentForm.id
    const token = sessionTokenRef.current
    loadingMoreRef.current = true
    try {
      const indices = [...runtimesRef.current.keys()].sort((a, b) => a - b)
      const nextIndex = () => (indices.length > 0 ? indices[indices.length - 1]! + 1 : 0)
      let next = nextIndex()
      if (next >= shardCountRef.current) {
        // 已加载完全部分片时，最多每 1.5 秒问一次服务端是否有新分片
        const now = Date.now()
        if (now - lastCountCheckRef.current < 1500) return false
        lastCountCheckRef.current = now
        const count = await refreshShardCount()
        if (sessionTokenRef.current !== token || formRef.current?.id !== formId) return false
        next = nextIndex()
        if (next >= count) return false
      }
      if (sessionTokenRef.current !== token || formRef.current?.id !== formId) return false
      return createRuntime(next) !== null
    } catch (err) {
      if (sessionTokenRef.current === token) {
        setErrorBoth(err instanceof Error ? err.message : String(err))
      }
      return false
    } finally {
      if (sessionTokenRef.current === token) loadingMoreRef.current = false
    }
  }, [createRuntime, refreshShardCount, setErrorBoth])

  const addRow = useCallback(async (author: string): Promise<{ shardIndex: number }> => {
    const currentForm = formRef.current
    if (!currentForm) throw new Error('收集表尚未加载')
    const formId = currentForm.id
    const token = sessionTokenRef.current
    const ensureCurrent = (): void => {
      if (sessionTokenRef.current !== token || formRef.current?.id !== formId) {
        throw new Error('收集表已切换或页面已离开，操作已取消')
      }
    }
    const totalBefore = shardCountRef.current
    let target = -1

    // 单分片且已同步（或 P2P 模式）时无需访问服务端即可在本地追加
    if (totalBefore <= 1) {
      const rt0 = createRuntime(0)
      if (rt0 && rt0.status.synced && countActiveRows(rt0.rows) < COLLECT_SINGLE_SHARD_LIMIT) {
        target = 0
      }
    }

    if (target < 0) {
      let lastError: unknown = new Error('保存位置尚未准备好，请稍后重试')
      for (let attempt = 0; attempt < 3 && target < 0; attempt++) {
        ensureCurrent()
        let info
        try {
          info = await getFormShards(formId, ownerTokenRef.current)
        } catch (err) {
          ensureCurrent()
          throw err
        }
        ensureCurrent()
        setShardCountValue(Math.max(shardCountRef.current, info.shardCount))
        const last = info.shards[info.shards.length - 1]
        if (!last) {
          lastError = new Error('暂时无法保存，请稍后重试')
          break
        }
        if (last.rows < collectShardCapacity(last.index)) {
          target = last.index
          break
        }
        try {
          const allocated = await allocateNextShard(formId, last.index, ownerTokenRef.current)
          ensureCurrent()
          setShardCountValue(allocated.shardCount)
          target = allocated.index
        } catch (err) {
          ensureCurrent()
          lastError = err
          if (err instanceof FormApiError && err.status === 409) {
            if (err.shardCount !== undefined) {
              setShardCountValue(Math.max(shardCountRef.current, err.shardCount))
            }
            continue
          }
          throw err
        }
      }
      if (target < 0) throw lastError instanceof Error ? lastError : new Error('保存位置尚未准备好，请重试')
    }

    ensureCurrent()
    const runtime = createRuntime(target)
    if (!runtime) throw new Error(errorRef.current ?? '连接尚未就绪，请稍后重试')
    const row = new Y.Map<unknown>()
    runtime.doc.transact(() => {
      runtime.rows.push([row])
      row.set(COLLECT_ROW_ID, makeNonce())
      row.set(COLLECT_ROW_CREATED_AT, Date.now())
      row.set(COLLECT_ROW_AUTHOR, author.trim().slice(0, 16) || '匿名')
      row.set(COLLECT_ROW_DELETED, false)
    })
    bump()
    return { shardIndex: target }
  }, [bump, createRuntime, setErrorBoth, setShardCountValue])

  const deleteRow = useCallback((row: CollectRowView): void => {
    try {
      row.rowMap.set(COLLECT_ROW_DELETED, true)
    } catch (err) {
      log.warn('delete-row-failed', err instanceof Error ? err.message : String(err))
    }
  }, [])

  const setCell = useCallback((row: CollectRowView, columnId: string, value: string | number | null): void => {
    try {
      row.rowMap.set(columnId, value)
    } catch (err) {
      log.warn('set-cell-failed', err instanceof Error ? err.message : String(err))
    }
  }, [])

  const setFocus = useCallback((shardIndex: number, rowId: string, columnId: string): void => {
    const target = runtimesRef.current.get(shardIndex)
    for (const runtime of runtimesRef.current.values()) {
      try {
        runtime.provider.awareness.setLocalStateField(
          'collectFocus',
          runtime === target ? { shardIndex, rowId, colId: columnId } : null,
        )
      } catch { /* provider 已销毁时忽略 */ }
    }
  }, [])

  const clearFocus = useCallback((): void => {
    for (const runtime of runtimesRef.current.values()) {
      try { runtime.provider.awareness.setLocalStateField('collectFocus', null) } catch { /* ignore */ }
    }
  }, [])

  return {
    ready: loadedShards.includes(0),
    rows,
    loadedShards,
    shardCount,
    shardStatuses,
    peerFocus: presence.peerFocus,
    onlineNames: presence.onlineNames,
    error,
    loadShard,
    loadNextShard,
    refreshShardCount,
    addRow,
    deleteRow,
    setCell,
    setFocus,
    clearFocus,
  }
}
