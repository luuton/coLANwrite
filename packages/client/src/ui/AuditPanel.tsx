import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import { AuditApiError, type AuditEntry, type AuditKind, type AuditQueryResult } from '../api/audit.ts'
import {
  AUDIT_KIND_LABELS,
  AUDIT_LEVEL_LABELS,
  filterAuditEntries,
  formatAuditFieldsSummary,
  formatAuditTime,
} from './audit.ts'

export interface AuditPanelProps {
  title: string
  description?: string
  /** 传入 AbortSignal 以便卸载时取消请求 */
  load: (signal?: AbortSignal) => Promise<AuditQueryResult>
  /** 401/403 时回调，用于让上层回到重新输入凭证状态 */
  onAuthError?: (message: string) => void
  /** 是否显示事件分类筛选；默认显示 */
  kindFilter?: boolean
  /** 是否显示“加载最近 N 条且不自动刷新”的提示；默认显示 */
  showNote?: boolean
  emptyText?: string
  /** 外层容器类名，默认 lobby-card（管理后台传 admin-app-section） */
  className?: string
}

const KIND_OPTIONS: readonly AuditKind[] = ['room', 'collect', 'enroll', 'system']

/**
 * 操作审计只读列表：首次加载 + 手动刷新，不使用轮询/WebSocket。
 * 展示服务端已脱敏字段的摘要，客户端再做一次防御性隐藏与筛选。
 */
export function AuditPanel({
  title,
  description,
  load,
  onAuthError,
  kindFilter = true,
  showNote = true,
  emptyText = '暂无操作审计记录',
  className = 'lobby-card',
}: AuditPanelProps) {
  const idPrefix = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const [entries, setEntries] = useState<AuditEntry[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [authError, setAuthError] = useState(false)
  const [kind, setKind] = useState<AuditKind | 'all'>('all')
  const [query, setQuery] = useState('')

  const loadRef = useRef(load)
  loadRef.current = load
  const onAuthErrorRef = useRef(onAuthError)
  onAuthErrorRef.current = onAuthError
  const requestIdRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)

  const loadNow = useCallback(async (): Promise<void> => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const requestId = ++requestIdRef.current
    setLoading(true)
    try {
      const result = await loadRef.current(controller.signal)
      if (requestId !== requestIdRef.current) return
      setEntries(result.entries)
      setTotal(result.total ?? result.entries.length)
      setError(null)
      setAuthError(false)
    } catch (err) {
      if (requestId !== requestIdRef.current) return
      if (controller.signal.aborted) return
      if (err instanceof DOMException && err.name === 'AbortError') return
      const message = err instanceof Error ? err.message : String(err)
      const isAuth = err instanceof AuditApiError && (err.status === 401 || err.status === 403)
      setError(message)
      setAuthError(isAuth)
      if (isAuth) onAuthErrorRef.current?.(message)
    } finally {
      if (requestId === requestIdRef.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadNow()
    return () => {
      requestIdRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [loadNow])

  const filtered = useMemo(
    () => filterAuditEntries(entries, { kind, query }),
    [entries, kind, query],
  )
  const hasFilter = kind !== 'all' || query.trim() !== ''

  return (
    <section className={`${className} audit-panel`} aria-label={title}>
      <div className="audit-head">
        <div className="audit-heading">
          <h2 className="audit-title">{title}</h2>
          {description && (
            <p className="collect-muted audit-desc">
              {description}
            </p>
          )}
        </div>
        <button
          type="button"
          className="btn-ghost"
          onClick={() => void loadNow()}
          disabled={loading}
          aria-label={`刷新${title}`}
        >
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>

      {showNote && (
        <p className="collect-muted audit-note">
          仅显示脱敏后的关键字段，不包含学号、名单、口令或凭证；本区块不会自动刷新。
        </p>
      )}

      <div className="admin-search audit-filters">
        {kindFilter && (
          <>
            <label htmlFor={`${idPrefix}-kind`}>事件类型</label>
            <select
              id={`${idPrefix}-kind`}
              className="input audit-kind"
              value={kind}
              onChange={(event) => setKind(event.target.value as AuditKind | 'all')}
            >
              <option value="all">全部</option>
              {KIND_OPTIONS.map((value) => (
                <option key={value} value={value}>{AUDIT_KIND_LABELS[value]}</option>
              ))}
            </select>
          </>
        )}
        <label htmlFor={`${idPrefix}-query`}>关键字</label>
        <input
          id={`${idPrefix}-query`}
          className="input room-input audit-query"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="按事件、关键字或短码筛选"
          aria-label={`筛选${title}`}
          autoComplete="off"
          spellCheck={false}
        />
        {hasFilter && (
          <button
            type="button"
            className="btn-ghost"
            onClick={() => { setKind('all'); setQuery('') }}
          >
            清除筛选
          </button>
        )}
      </div>

      {(error || authError) && (
        <p className="field-error audit-error" role="alert">
          {authError ? `操作审计权限校验失败：${error ?? '请重新输入凭证'}` : `加载操作审计失败：${error ?? '请稍后重试'}`}
        </p>
      )}

      {loading && entries.length === 0 ? (
        <p className="collect-muted" role="status">正在加载操作审计记录…</p>
      ) : null}

      {!error && !loading && filtered.length === 0 && (
        <p className={className.includes('admin') ? 'admin-empty' : 'collect-muted'}>
          {entries.length === 0 ? emptyText : '没有符合筛选条件的操作记录。'}
        </p>
      )}

      {filtered.length > 0 && (
        <ul className="audit-list">
          {filtered.map((entry) => (
            <li key={entry.seq} className="audit-entry">
              <div className="audit-entry-head">
                <time dateTime={entry.ts} className="mono audit-time">
                  {formatAuditTime(entry.ts)}
                </time>
                <span className={`chip audit-level audit-level-${entry.level}`}>
                  {AUDIT_LEVEL_LABELS[entry.level] ?? entry.level}
                </span>
                <span className="chip chip-closed audit-kind-chip">
                  {AUDIT_KIND_LABELS[entry.kind] ?? entry.kind}
                </span>
                <code className="audit-event">{entry.event}</code>
                <span className="mono audit-seq">#{entry.seq}</span>
              </div>
              <div className="audit-fields">
                {formatAuditFieldsSummary(entry)}
              </div>
            </li>
          ))}
        </ul>
      )}

      {!error && !loading && (
        <p className="collect-muted audit-count">
          显示 {filtered.length} 条（已加载最近 {entries.length} 条
          {total > entries.length ? `，服务端共 ${total} 条` : ''}）。
        </p>
      )}
    </section>
  )
}
