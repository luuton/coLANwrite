import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type UIEvent } from 'react'
import type { CollabMode } from '@colanwrite/shared'
import {
  computeVisibleRange, collectColumnTypeLabel,
  type CollectColumnSummary, type CollectForm, type CollectSummary,
} from '@colanwrite/shared/collect'
import { exportFormExcel, getFormSummary } from '../../api/forms.ts'
import { useDialog } from '../Dialog.tsx'
import { buildFileName, downloadBlob } from '../export/download.ts'
import { CellEditor } from './CollectCells.tsx'
import { collectFocusKey, useCollectSession, type CollectRowView } from './useCollectSession.ts'

const ROW_HEIGHT = 44
const OVERSCAN_ROWS = 4

export interface CollectWorkspaceProps {
  form: CollectForm
  userName: string
  displayName: string
  userColor: string
  onNameChange: (name: string) => void
  mode: CollabMode
  /** 创建者凭证：管理接口与分片鉴权共用 */
  ownerToken: string
  onExit: () => void
}

function formatTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function summaryStatText(column: CollectColumnSummary): string {
  if (column.type === 'number') {
    if (!column.count) return '暂无数字'
    const avg = column.avg === null || column.avg === undefined ? '—' : Number(column.avg.toFixed(2))
    return `合计 ${column.sum ?? 0} · 平均 ${avg}（${column.count} 条）`
  }
  if (column.type === 'select') {
    return Object.entries(column.counts ?? {}).map(([key, count]) => `${key} ${count}`).join(' · ') || '暂无选项'
  }
  if (column.type === 'time') {
    if (!column.filled) return '暂无时间'
    return `${column.earliest ?? '—'} ~ ${column.latest ?? '—'}`
  }
  return `已填 ${column.filled} 条`
}

export function CollectWorkspace({
  form, userName, displayName, userColor, onNameChange, mode, ownerToken, onExit,
}: CollectWorkspaceProps) {
  const dialog = useDialog()
  const session = useCollectSession({
    form,
    userName: displayName,
    userColor,
    mode,
    enabled: true,
    ownerToken,
  })
  const [adding, setAdding] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [actionMessage, setActionMessage] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [summary, setSummary] = useState<CollectSummary | null>(null)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const [summaryLoading, setSummaryLoading] = useState(false)
  const summaryRequestRef = useRef(0)
  const summaryTimerRef = useRef<number | undefined>(undefined)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const wantBottomRef = useRef(false)
  const [scrollTick, setScrollTick] = useState(0)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(420)
  const summaryReadyRef = useRef(false)

  const loadSummary = useCallback(async (): Promise<void> => {
    const requestId = ++summaryRequestRef.current
    setSummaryLoading(true)
    setSummaryError(null)
    try {
      const next = await getFormSummary(form.id, ownerToken)
      if (requestId !== summaryRequestRef.current) return
      setSummary(next)
    } catch (err) {
      if (requestId !== summaryRequestRef.current) return
      setSummaryError(err instanceof Error ? err.message : String(err))
    } finally {
      if (requestId === summaryRequestRef.current) setSummaryLoading(false)
    }
  }, [form.id, ownerToken])

  const scheduleSummary = useCallback((): void => {
    if (summaryTimerRef.current !== undefined) window.clearTimeout(summaryTimerRef.current)
    summaryTimerRef.current = window.setTimeout(() => {
      summaryTimerRef.current = undefined
      void loadSummary()
    }, 350)
  }, [loadSummary])

  useEffect(() => {
    void loadSummary()
    return () => {
      summaryRequestRef.current += 1
      if (summaryTimerRef.current !== undefined) window.clearTimeout(summaryTimerRef.current)
    }
  }, [loadSummary])

  // 行数据指纹只随内容变化，用于让服务端汇总自动跟上远端填写者的提交与单元格修改；
  // 在线光标/连接状态变化不会改变指纹，避免无意义重算。
  const rowsFingerprint = useMemo(() => JSON.stringify(session.rows.map((row) => [
    row.key,
    row.author,
    row.createdAt,
    ...form.columns.map((column) => row.cells[column.id] ?? ''),
  ])), [session.rows, form.columns])

  useEffect(() => {
    if (!summaryReadyRef.current) {
      summaryReadyRef.current = true
      return
    }
    scheduleSummary()
  }, [rowsFingerprint, scheduleSummary])

  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const update = () => setViewportHeight(element.clientHeight || 420)
    update()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(update)
      observer.observe(element)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])

  useEffect(() => {
    if (!wantBottomRef.current) return
    const element = scrollRef.current
    if (!element) return
    wantBottomRef.current = false
    element.scrollTop = element.scrollHeight
    setScrollTop(element.scrollTop)
  }, [scrollTick, session.rows.length])

  const primaryStatus = session.shardStatuses.find((item) => item.index === 0)
  const statusTone = !primaryStatus
    ? 'warn'
    : primaryStatus.phase === 'auth-failed'
      ? 'error'
      : primaryStatus.phase === 'connected' && primaryStatus.synced
        ? 'ok'
        : primaryStatus.phase === 'offline' || primaryStatus.phase === 'reconnecting'
          ? 'warn'
          : 'warn'
  const statusLabel = !primaryStatus
    ? '连接中…'
    : primaryStatus.phase === 'auth-failed'
      ? '无法连接收集表（可能已关闭或链接已失效）'
      : primaryStatus.phase === 'offline'
        ? '当前离线：恢复连接后会自动同步修改'
        : primaryStatus.phase === 'reconnecting'
          ? '重连中…'
          : primaryStatus.phase === 'connected' && primaryStatus.synced
            ? '已连接 · 实时同步'
            : '已连接 · 同步中…'

  const visibleRange = computeVisibleRange({
    scrollTop,
    viewportHeight,
    totalRows: session.rows.length,
    rowHeight: ROW_HEIGHT,
    overscan: OVERSCAN_ROWS,
  })
  const visibleRows = session.rows.slice(visibleRange.start, visibleRange.end)
  const gridStyle = useMemo<CSSProperties>(() => ({
    gridTemplateColumns: `56px repeat(${form.columns.length}, minmax(144px, 1fr)) 96px 104px 62px`,
  }), [form.columns.length])
  const tableMinWidth = 56 + form.columns.length * 144 + 96 + 104 + 62
  const shareUrl = `${window.location.origin}/collect?form=${form.id}`

  const handleScroll = (event: UIEvent<HTMLDivElement>): void => {
    const element = event.currentTarget
    setScrollTop(element.scrollTop)
    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight
    if (remaining <= ROW_HEIGHT * 6) void session.loadNextShard()
  }

  const handleAddRow = async (): Promise<void> => {
    if (adding) return
    setAdding(true)
    setActionMessage(null)
    try {
      await session.addRow(displayName)
      setActionMessage({
        kind: 'ok',
        text: '已新增一行，点击单元格填写即可，协作者会实时看到。',
      })
      wantBottomRef.current = true
      setScrollTick((value) => value + 1)
      scheduleSummary()
    } catch (err) {
      setActionMessage({ kind: 'error', text: `新增行失败：${err instanceof Error ? err.message : String(err)}` })
    } finally {
      setAdding(false)
    }
  }

  const handleDeleteRow = async (row: CollectRowView): Promise<void> => {
    const ok = await dialog.confirm({
      title: '删除这一行？',
      description: `填写人：${row.author || '匿名'}。删除后协作者会同步看到该行消失，此操作不可恢复。`,
      confirmText: '删除',
      danger: true,
    })
    if (!ok) return
    session.deleteRow(row)
    setActionMessage({ kind: 'info', text: '已删除该行，协作者会同步看到。' })
    scheduleSummary()
  }

  const handleCopyLink = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(shareUrl)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setActionMessage({ kind: 'error', text: `复制失败，请手动复制填写地址：${shareUrl}` })
    }
  }

  const handleExportExcel = async (): Promise<void> => {
    if (exporting) return
    setExporting(true)
    setActionMessage(null)
    try {
      const blob = await exportFormExcel(form.id, ownerToken)
      const fileName = buildFileName({ code: form.id, title: form.title, extension: 'xlsx' })
      downloadBlob(fileName, blob)
      setActionMessage({ kind: 'ok', text: `已导出 ${fileName}，包含全部有效数据、统计汇总与选项计数。` })
    } catch (err) {
      setActionMessage({ kind: 'error', text: `导出 Excel 失败：${err instanceof Error ? err.message : String(err)}` })
    } finally {
      setExporting(false)
    }
  }

  const handleLoadNext = async (): Promise<void> => {
    setActionMessage(null)
    const loaded = await session.loadNextShard()
    if (!loaded) {
      setActionMessage({ kind: 'info', text: '当前没有更多数据可加载（可能已全部加载或连接尚未就绪）。' })
      scheduleSummary()
    }
  }

  return (
    <div className="collect-workspace">
      <header className="collect-topbar">
        <button type="button" className="btn-ghost collect-back" onClick={onExit}>← 收集表列表</button>
        <div className="collect-title-group">
          <h1>{form.title}</h1>
          <span className="collect-code" title="收集表短码，可用于邀请他人填写">短码 {form.id}</span>
          <span className="collect-owner-badge">创建者管理 · 仅你可见全部内容</span>
        </div>
        <label className="collect-name-field">
          <span>我的显示名</span>
          <input
            className="input"
            value={userName}
            onChange={(event) => onNameChange(event.target.value)}
            maxLength={16}
            placeholder="匿名"
            aria-label="我的显示名"
          />
        </label>
        <button type="button" className="btn btn-ghost" onClick={() => void handleCopyLink()}>
          {copied ? '已复制填写链接' : '复制填写链接'}
        </button>
      </header>

      <div className="collect-statusbar">
        <span className={`collect-live is-${statusTone}`}>
          <i className="status-dot" aria-hidden="true" />{statusLabel}
        </span>
        <span className="collect-meta">
          {session.onlineNames.length > 0
            ? `在线协作者：${session.onlineNames.join('、')}`
            : '暂无其他协作者'}
        </span>
      </div>
      {session.error && <p className="collect-alert is-error" role="alert">{session.error}</p>}
      {actionMessage && (
        <p className={`collect-alert is-${actionMessage.kind}`} role="status">{actionMessage.text}</p>
      )}

      <div className="collect-actions">
        <button type="button" className="btn btn-primary" onClick={() => void handleAddRow()} disabled={adding}>
          {adding ? '正在新增…' : '＋ 新增一行'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={() => void handleLoadNext()}>
          加载更多
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => void handleExportExcel()} disabled={exporting}>
          {exporting ? '正在导出…' : '导出 Excel'}
        </button>
        <span className="collect-actions-hint">只有你能看到全部填写内容与汇总；填写者只会看到表单并提交，无法进入此表格。</span>
      </div>

      <section className="collect-summary" aria-live="polite">
        <div className="collect-summary-head">
          <strong>填写汇总</strong>
          {summary && (
            <span>
              共 {summary.totalRows} 行 · {summary.authors} 位填写人
            </span>
          )}
          <button
            type="button"
            className="btn-ghost collect-summary-refresh"
            onClick={() => void loadSummary()}
            disabled={summaryLoading}
          >
            {summaryLoading ? '刷新中…' : '刷新汇总'}
          </button>
        </div>
        {summaryError && <p className="collect-alert is-error">汇总刷新失败：{summaryError}</p>}
        {summary && (
          <div className="collect-summary-grid">
            {summary.columns.map((column) => {
              const text = summaryStatText(column)
              return (
                <div className="collect-summary-item" key={column.id}>
                  <div className="collect-summary-label">
                    {column.label}
                    <span className="collect-col-type">{collectColumnTypeLabel(column.type)}</span>
                  </div>
                  <div className="collect-summary-value" title={text}>{text}</div>
                </div>
              )
            })}
          </div>
        )}
        {!summary && summaryLoading && <p className="collect-muted">正在生成汇总…</p>}
        {summary && summaryLoading && <p className="collect-muted">正在刷新汇总…</p>}
      </section>

      <div className="collect-table-scroll" ref={scrollRef} onScroll={handleScroll}>
        <div
          className="collect-table-header"
          style={{ ...gridStyle, minWidth: tableMinWidth }}
          role="row"
        >
          <div className="collect-th collect-th-index" role="columnheader">#</div>
          {form.columns.map((column) => (
            <div className="collect-th" role="columnheader" key={column.id}>
              <span className="collect-th-label">
                {column.label}
                {column.required && <span className="collect-required" title="必填">*</span>}
              </span>
              <span className="collect-col-type">{collectColumnTypeLabel(column.type)}</span>
            </div>
          ))}
          <div className="collect-th" role="columnheader">填写人</div>
          <div className="collect-th" role="columnheader">时间</div>
          <div className="collect-th collect-th-action" role="columnheader">操作</div>
        </div>

        <div
          className="collect-table-body"
          style={{ height: session.rows.length * ROW_HEIGHT, minWidth: tableMinWidth }}
          role="rowgroup"
        >
          {visibleRows.map((row, offset) => {
            const absoluteIndex = visibleRange.start + offset
            return (
              <div
                className="collect-table-row"
                key={row.key}
                role="row"
                style={{
                  ...gridStyle,
                  top: absoluteIndex * ROW_HEIGHT,
                  height: ROW_HEIGHT,
                }}
              >
                <div className="collect-td collect-td-index" role="gridcell">{absoluteIndex + 1}</div>
                {form.columns.map((column) => {
                  const focusKey = collectFocusKey(row.shardIndex, row.id, column.id)
                  const peers = session.peerFocus.get(focusKey)
                  return (
                    <div className="collect-td" role="gridcell" key={column.id}>
                      <CellEditor
                        column={column}
                        value={row.cells[column.id] ?? null}
                        peers={peers}
                        onCommit={(value) => session.setCell(row, column.id, value)}
                        onFocus={() => session.setFocus(row.shardIndex, row.id, column.id)}
                        onBlur={() => session.clearFocus()}
                      />
                    </div>
                  )
                })}
                <div className="collect-td collect-td-author" role="gridcell" title={row.author}>
                  {row.author || '匿名'}
                </div>
                <div className="collect-td collect-td-time" role="gridcell" title={formatTimestamp(row.createdAt)}>
                  {formatTimestamp(row.createdAt)}
                </div>
                <div className="collect-td collect-td-action" role="gridcell">
                  <button
                    type="button"
                    className="collect-delete-btn"
                    onClick={() => void handleDeleteRow(row)}
                    aria-label={`删除 ${row.author || '匿名'} 的行`}
                  >
                    删除
                  </button>
                </div>
              </div>
            )
          })}
        </div>

        {session.rows.length === 0 && (
          <div className="collect-table-empty">
            {session.ready
              ? '还没有数据，点击「新增一行」开始填写。'
              : '正在加载数据…'}
          </div>
        )}
      </div>

      <footer className="collect-table-foot">
        <span>
          已显示 {session.rows.length} 行
          {session.loadedShards.length < session.shardCount ? '（还有更多数据未加载）' : ''}
        </span>
        {session.loadedShards.length < session.shardCount ? (
          <span>滚动到表格底部会自动加载，或点击「加载更多」。</span>
        ) : (
          <span>全部数据已加载，新增行会自动保存并同步给协作者。</span>
        )}
      </footer>
    </div>
  )
}
