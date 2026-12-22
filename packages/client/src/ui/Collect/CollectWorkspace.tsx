import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type UIEvent } from 'react'
import { resolveBackend, type CollabMode } from '@colanwrite/shared'
import {
  COLLECT_MAX_COLUMNS, COLLECT_MAX_LABEL_LENGTH,
  computeVisibleRange, collectColumnTypeLabel,
  type CollectColumnSummary, type CollectColumnType, type CollectForm, type CollectFormStatus,
  type CollectSummary,
} from '@colanwrite/shared/collect'
import {
  deleteForm, exportFormCsv, exportFormExcel, getFormSummary, updateFormColumns, updateFormSettings,
} from '../../api/forms.ts'
import { createExportJobClient } from '../../api/exportJobs.ts'
import type { ExportJobView } from '@colanwrite/shared/exportJobs'
import { forgetOwnedFeature } from '@colanwrite/shared/ownedFeatures'
import { useDialog } from '../Dialog.tsx'
import { ServerCheck } from '../ServerCheck.tsx'
import { Icon } from '../LobbyIcons.tsx'
import { copyText } from '../clipboard.ts'
import { appShareUrl } from '../navigation.ts'
import { buildFileName, downloadBlob } from '../export/download.ts'
import { ExportJobPanel } from '../export/ExportJobPanel.tsx'
import { useExportJobs } from '../export/useExportJobs.ts'
import { CellEditor } from './CollectCells.tsx'
import { collectConnection } from './collectConnection.ts'
import { createSummaryRefresh } from './summaryRefresh.ts'
import { collectFocusKey, useCollectSession, type CollectRowView } from './useCollectSession.ts'

const ROW_HEIGHT = 44
const OVERSCAN_ROWS = 4

const FORM_STATUS_LABELS: Record<CollectFormStatus, string> = {
  open: '开放中',
  closed: '已关闭',
  archived: '已归档',
}

interface ColumnEditDraft {
  key: string
  /** 已有列保留稳定 ID；追加的新列没有 ID，由服务端分配 */
  id?: string
  label: string
  type: CollectColumnType
  required: boolean
  optionsText: string
}

function parseOptionsText(text: string): string[] {
  return text.split(/[\n,，]/).map((item) => item.trim()).filter((item) => item.length > 0)
}

export interface CollectWorkspaceProps {
  form: CollectForm
  userName: string
  displayName: string
  userColor: string
  onNameChange: (name: string) => void
  mode: CollabMode
  /** 创建者凭证：管理接口与分片鉴权共用 */
  ownerToken: string
  /** 创建者凭证绑定的规范化后端 origin */
  origin?: string | null
  onExit: () => void
}

function formatTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—'
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function toDeadlineInput(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function exportErrorText(err: unknown): string {
  if (err instanceof DOMException && err.name === 'AbortError') return '请求超时，请检查网络连接后重试'
  if (err instanceof Error) {
    const message = err.message
    if (err.name === 'AbortError' || /aborted|timed? ?out/i.test(message)) return '请求超时，请检查网络连接后重试'
    if (/Failed to fetch|NetworkError|Load failed/i.test(message)) return '网络连接失败，请检查服务地址与网络后重试'
    return message
  }
  return String(err)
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
  form: initialForm, userName, displayName, userColor, onNameChange, mode, ownerToken,
  origin: credentialOrigin, onExit,
}: CollectWorkspaceProps) {
  const dialog = useDialog()
  const [form, setForm] = useState<CollectForm>(initialForm)
  useEffect(() => { setForm(initialForm) }, [initialForm])
  // 兼容旧版接口返回缺少新字段的表单对象
  const formStatus = form.status ?? 'open'
  const deadlineAt = form.deadlineAt ?? null
  const session = useCollectSession({
    form,
    userName: displayName,
    userColor,
    mode,
    enabled: true,
    ownerToken,
    origin: credentialOrigin,
  })
  const [adding, setAdding] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [lifecycleBusy, setLifecycleBusy] = useState(false)
  const [deadlineBusy, setDeadlineBusy] = useState(false)
  const [deadlineInput, setDeadlineInput] = useState(() => toDeadlineInput(initialForm.deadlineAt))
  useEffect(() => { setDeadlineInput(toDeadlineInput(form.deadlineAt ?? null)) }, [form.deadlineAt])
  const [deleting, setDeleting] = useState(false)
  const [editingColumns, setEditingColumns] = useState(false)
  const [columnDrafts, setColumnDrafts] = useState<ColumnEditDraft[]>([])
  const [columnsBusy, setColumnsBusy] = useState(false)
  const [columnsError, setColumnsError] = useState<string | null>(null)
  const [actionMessage, setActionMessage] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null)
  const [copied, setCopied] = useState(false)
  const [summary, setSummary] = useState<CollectSummary | null>(null)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const [summaryLoading, setSummaryLoading] = useState(false)
  const summaryRequestRef = useRef(0)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const wantBottomRef = useRef(false)
  const [scrollTick, setScrollTick] = useState(0)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(420)
  const previousRows = useRef(session.rows)

  const exportJobClient = useMemo(
    () => createExportJobClient('collect', form.id, ownerToken, credentialOrigin ?? undefined),
    [form.id, ownerToken, credentialOrigin],
  )
  const handleJobDownloaded = useCallback((job: ExportJobView, blob: Blob): void => {
    const fileName = job.filename ?? buildFileName({
      code: form.id, title: form.title, extension: job.format,
    })
    downloadBlob(fileName, blob)
    setActionMessage({
      kind: 'ok',
      text: job.format === 'csv'
        ? `后台导出完成：已下载 ${fileName}（单表扁平 CSV，含全部有效数据；不含统计汇总工作表）。`
        : `后台导出完成：已下载 ${fileName}，包含全部有效数据、统计汇总与选项计数。`,
    })
  }, [form.id, form.title])
  const {
    jobs: exportJobList, hasActiveJob, downloadingId, listLoading: exportListLoading,
    listError: exportListError, refreshJobs: refreshExportJobs, startJob, downloadJob,
  } = useExportJobs({
    client: exportJobClient,
    onDownloaded: handleJobDownloaded,
    onAuthError: (message) => { setActionMessage({ kind: 'error', text: `后台导出任务需要创建者管理权限：${message}` }) },
    onJobError: (_job, message) => { setActionMessage({ kind: 'error', text: `后台导出任务失败：${message}` }) },
  })
  // 导出、生命周期、列设置与删除互斥，避免并发请求导致 404 或状态相互覆盖。
  const otherActionBusy = exporting || hasActiveJob || deleting || lifecycleBusy || deadlineBusy || columnsBusy || editingColumns
  const exportActionRef = useRef(false)

  const loadSummary = useCallback(async (): Promise<void> => {
    const requestId = ++summaryRequestRef.current
    setSummaryLoading(true)
    setSummaryError(null)
    try {
      const next = await getFormSummary(form.id, ownerToken, undefined, credentialOrigin ?? undefined)
      if (requestId !== summaryRequestRef.current) return
      setSummary(next)
    } catch (err) {
      if (requestId !== summaryRequestRef.current) return
      setSummaryError(exportErrorText(err))
    } finally {
      if (requestId === summaryRequestRef.current) setSummaryLoading(false)
    }
  }, [form.id, ownerToken, credentialOrigin])

  const summaryRefresh = useMemo(
    () => createSummaryRefresh(loadSummary, () => document.hidden),
    [loadSummary],
  )

  useEffect(() => {
    void summaryRefresh.now()
    document.addEventListener('visibilitychange', summaryRefresh.onVisibilityChange)
    return () => {
      summaryRequestRef.current += 1
      summaryRefresh.cancel()
      document.removeEventListener('visibilitychange', summaryRefresh.onVisibilityChange)
    }
  }, [summaryRefresh])

  // 本地和远端修改都由行索引发布新快照，连接状态和光标变化不影响引用。
  useEffect(() => {
    if (previousRows.current === session.rows) return
    previousRows.current = session.rows
    summaryRefresh.schedule()
  }, [session.rows, summaryRefresh])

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

  const connection = collectConnection(session.shardStatuses)
  const origin = useMemo(() => resolveBackend()?.origin, [form.id, mode])
  const pendingSync = mode === 'ws' && connection.tone === 'warn' && session.shardStatuses.length > 0
  const [slowSync, setSlowSync] = useState(false)
  useEffect(() => {
    setSlowSync(false)
    if (!pendingSync) return
    const timer = window.setTimeout(() => setSlowSync(true), 4000)
    return () => window.clearTimeout(timer)
  }, [pendingSync, origin])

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
  const shareUrl = appShareUrl(`/collect?form=${encodeURIComponent(form.id)}`)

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
  }

  const handleCopyLink = async (): Promise<void> => {
    const ok = await copyText(shareUrl)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
      return
    }
    setActionMessage({ kind: 'error', text: `复制失败，请手动复制填写地址：${shareUrl}` })
  }

  const runExport = async (format: 'xlsx' | 'csv'): Promise<void> => {
    if (otherActionBusy || exportActionRef.current) return
    exportActionRef.current = true
    setExporting(true)
    setActionMessage(null)
    try {
      // 导出方式（直接导出 / 后台任务）必须基于最新汇总判断，不能用尚未加载或 800ms 防抖前的旧值。
      let checked: CollectSummary
      try {
        checked = await getFormSummary(form.id, ownerToken, undefined, credentialOrigin ?? undefined)
        setSummary(checked)
        setSummaryError(null)
      } catch (err) {
        const message = exportErrorText(err)
        setSummaryError(message)
        setActionMessage({ kind: 'error', text: `无法获取导出规模：${message}；请稍后重试。` })
        return
      }
      const label = format === 'xlsx' ? 'Excel' : 'CSV'
      if (checked.totalRows >= 5000) {
        const ok = await dialog.confirm({
          title: '创建后台导出任务？',
          description: `当前有效数据约 ${checked.totalRows} 行。将创建 ${label} 后台导出任务：服务端按队列分块生成并写入数据目录，进度显示在「后台导出任务」，完成后当前页面会自动下载；任务与文件保留 24 小时，生成期间该表的其他导出会被暂时拒绝。`,
          confirmText: '创建后台任务',
        })
        if (!ok) return
        try {
          await startJob(format)
          setActionMessage({
            kind: 'ok',
            text: format === 'csv'
              ? '已创建 CSV 后台导出任务，正在生成；完成后会自动下载，进度见「后台导出任务」。'
              : '已创建 Excel 后台导出任务，正在生成；完成后会自动下载，进度见「后台导出任务」。',
          })
        } catch (err) {
          setActionMessage({ kind: 'error', text: `创建后台导出任务失败：${exportErrorText(err)}` })
        }
        return
      }
      const blob = format === 'xlsx'
        ? await exportFormExcel(form.id, ownerToken, undefined, credentialOrigin ?? undefined)
        : await exportFormCsv(form.id, ownerToken, undefined, credentialOrigin ?? undefined)
      const fileName = buildFileName({ code: form.id, title: form.title, extension: format })
      downloadBlob(fileName, blob)
      setActionMessage({
        kind: 'ok',
        text: format === 'csv'
          ? `已导出 ${fileName}（单表扁平 CSV，含全部有效数据；不含统计汇总工作表）。`
          : `已导出 ${fileName}，包含全部有效数据、统计汇总与选项计数。`,
      })
    } catch (err) {
      const label = format === 'xlsx' ? 'Excel' : 'CSV'
      setActionMessage({ kind: 'error', text: `导出 ${label} 失败：${exportErrorText(err)}` })
    } finally {
      exportActionRef.current = false
      setExporting(false)
    }
  }

  const handleExportExcel = (): Promise<void> => runExport('xlsx')
  const handleExportCsv = (): Promise<void> => runExport('csv')

  const handleLifecycleChange = async (next: CollectFormStatus): Promise<void> => {
    if (otherActionBusy) return
    const confirmOptions = next === 'closed'
      ? {
          title: '关闭收集表？',
          description: '关闭后填写者将无法继续提交，已收集的数据仍可查看和导出；之后可以重新开放。',
          confirmText: '关闭收集',
        }
      : next === 'open'
        ? {
            title: '重新开放收集表？',
            description: '重新开放后，填写者可以继续提交填写内容。',
            confirmText: '重新开放',
          }
        : {
            title: '归档收集表？',
            description: '归档后不可恢复，填写者将无法继续填写，但已有数据仍可查看和导出。',
            confirmText: '归档',
            danger: true,
          }
    if (!(await dialog.confirm(confirmOptions))) return
    setLifecycleBusy(true)
    setActionMessage(null)
    try {
      const updated = await updateFormSettings(
        form.id, ownerToken, { status: next }, credentialOrigin ?? undefined,
      )
      setForm(updated)
      setActionMessage({
        kind: 'ok',
        text: next === 'closed'
          ? '收集表已关闭，填写者不能再提交。'
          : next === 'open'
            ? '收集表已重新开放，填写者可以继续提交。'
            : '收集表已归档，填写者不能再提交。',
      })
    } catch (err) {
      setActionMessage({ kind: 'error', text: `更新收集表状态失败：${err instanceof Error ? err.message : String(err)}` })
    } finally {
      setLifecycleBusy(false)
    }
  }

  const handleSaveDeadline = async (override?: number | null): Promise<void> => {
    if (otherActionBusy) return
    let nextDeadline: number | null = null
    if (override !== undefined) {
      nextDeadline = override
    } else if (deadlineInput) {
      const parsed = new Date(deadlineInput).getTime()
      if (!Number.isFinite(parsed)) {
        setActionMessage({ kind: 'error', text: '截止时间格式无效，请重新选择日期时间。' })
        return
      }
      nextDeadline = parsed
    }
    setDeadlineBusy(true)
    setActionMessage(null)
    try {
      const updated = await updateFormSettings(
        form.id, ownerToken, { deadlineAt: nextDeadline }, credentialOrigin ?? undefined,
      )
      setForm(updated)
      setActionMessage({
        kind: 'ok',
        text: nextDeadline === null
          ? '已清除截止时间，收集表不再自动截止。'
          : `已设置截止时间：${new Date(nextDeadline).toLocaleString()}。`,
      })
    } catch (err) {
      setActionMessage({ kind: 'error', text: `更新截止时间失败：${exportErrorText(err)}` })
    } finally {
      setDeadlineBusy(false)
    }
  }

  const openColumnEditor = (): void => {
    setColumnDrafts(form.columns.map((column) => ({
      key: column.id,
      id: column.id,
      label: column.label,
      type: column.type,
      required: column.required === true,
      optionsText: (column.options ?? []).join('\n'),
    })))
    setColumnsError(null)
    setEditingColumns(true)
  }

  const handleDeleteForm = async (): Promise<void> => {
    if (otherActionBusy) return
    const ok = await dialog.confirm({
      title: `删除收集表「${form.title}」？`,
      description: '删除后全部填写记录、分片与填写链接都会失效，且不可恢复；本机的管理记录也会一并移除。',
      confirmText: '删除收集表',
      danger: true,
    })
    if (!ok) return
    setDeleting(true)
    setActionMessage(null)
    try {
      await deleteForm(form.id, ownerToken, credentialOrigin ?? undefined)
    } catch (err) {
      setActionMessage({ kind: 'error', text: `删除失败：${exportErrorText(err)}` })
      setDeleting(false)
      return
    }
    forgetOwnedFeature('collect', form.id, credentialOrigin ?? undefined)
    onExit()
  }

  const handleExitClick = (): void => {
    if (deleting) return
    onExit()
  }

  const closeColumnEditor = (): void => {
    setEditingColumns(false)
    setColumnsError(null)
  }

  const updateColumnDraft = (key: string, patch: Partial<ColumnEditDraft>): void => {
    setColumnDrafts((current) => current.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft)))
    setColumnsError(null)
  }

  const addColumnDraft = (): void => {
    if (columnDrafts.length >= COLLECT_MAX_COLUMNS) {
      setColumnsError(`最多 ${COLLECT_MAX_COLUMNS} 列`)
      return
    }
    setColumnDrafts((current) => [...current, {
      key: `new-${Date.now()}-${current.length}`,
      label: '',
      type: 'text',
      required: false,
      optionsText: '',
    }])
    setColumnsError(null)
  }

  const removeNewColumnDraft = (key: string): void => {
    setColumnDrafts((current) => current.filter((draft) => draft.id !== undefined || draft.key !== key))
    setColumnsError(null)
  }

  const handleSaveColumns = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (columnsBusy || deleting || lifecycleBusy || exporting || hasActiveJob) return
    const columns = []
    for (let i = 0; i < columnDrafts.length; i++) {
      const draft = columnDrafts[i]!
      const label = draft.label.trim()
      if (!label) {
        setColumnsError(`第 ${i + 1} 列缺少标题`)
        return
      }
      const entry: {
        id?: string
        label: string
        type: CollectColumnType
        required: boolean
        options?: string[]
      } = { label, type: draft.type, required: draft.required }
      if (draft.id !== undefined) entry.id = draft.id
      if (draft.type === 'select') entry.options = parseOptionsText(draft.optionsText)
      columns.push(entry)
    }
    setColumnsBusy(true)
    setColumnsError(null)
    try {
      const updated = await updateFormColumns(
        form.id, ownerToken, { columns }, credentialOrigin ?? undefined,
      )
      setForm(updated)
      setEditingColumns(false)
      setActionMessage({ kind: 'ok', text: '列设置已保存；已有行的数据仍按原列 ID 对应。' })
    } catch (err) {
      setColumnsError(err instanceof Error ? err.message : String(err))
    } finally {
      setColumnsBusy(false)
    }
  }

  const handleLoadNext = async (): Promise<void> => {
    setActionMessage(null)
    const loaded = await session.loadNextShard()
    if (!loaded) {
      setActionMessage({ kind: 'info', text: '当前没有更多数据可加载（可能已全部加载或连接尚未就绪）。' })
      summaryRefresh.schedule()
    }
  }

  return (
    <div className="collect-workspace">
      <header className="collect-topbar">
        <button type="button" className="btn-ghost collect-back" onClick={handleExitClick} disabled={deleting}>← 收集表列表</button>
        <div className="collect-title-group">
          <h1>{form.title}</h1>
          <span className="collect-code" title="收集表短码，可用于邀请他人填写">短码 {form.id}</span>
          <span className="collect-owner-badge">状态：{FORM_STATUS_LABELS[formStatus] ?? formStatus}</span>
          <span className="collect-meta">
            截止：{deadlineAt !== null ? formatTimestamp(deadlineAt) : '不设截止'}
          </span>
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
        <button type="button" className="btn btn-primary" onClick={() => void handleCopyLink()}>
          <Icon name={copied ? 'check' : 'upRight'} size={16} />
          {copied ? '已复制填写链接' : '复制填写链接'}
        </button>
      </header>

      <div className="collect-statusbar">
        <span className={`collect-live is-${connection.tone}`} role="status">
          <i className="status-dot" aria-hidden="true" />{connection.label}
        </span>
        <span className="collect-meta">
          {session.onlineNames.length > 0
            ? `在线协作者：${session.onlineNames.join('、')}`
            : '暂无其他协作者'}
        </span>
        {pendingSync && origin && (
          <ServerCheck key={origin} origin={origin} hidden={!connection.disconnected && !slowSync} />
        )}
      </div>
      {session.error && <p className="collect-alert is-error" role="alert">{session.error}</p>}
      {actionMessage && (
        <p className={`collect-alert is-${actionMessage.kind}`} role={actionMessage.kind === 'error' ? 'alert' : 'status'}>{actionMessage.text}</p>
      )}

      <div className="collect-actions">
        <button type="button" className="btn btn-primary" onClick={() => void handleAddRow()} disabled={adding}>
          {adding ? '正在新增…' : '＋ 新增一行'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={() => void handleLoadNext()}>
          加载更多
        </button>
        <details className="collect-more-actions">
          <summary><Icon name="settings" size={16} /> 导出与管理设置</summary>
          <div className="collect-more-actions-content">
            <section className="collect-action-group" aria-labelledby="collect-export-heading">
              <h2 id="collect-export-heading">导出</h2>
              <div className="collect-action-buttons">
                <button type="button" className="btn btn-secondary" onClick={() => void handleExportExcel()} disabled={otherActionBusy}>
                  {exporting ? '正在导出…' : '导出 Excel'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => void handleExportCsv()} disabled={otherActionBusy}>
                  导出 CSV
                </button>
              </div>
              <p className="collect-actions-hint">
                小表直接由服务端生成后下载；大表自动转为后台导出任务。列表批量导出会在当前浏览器打包 ZIP。
              </p>
            </section>
            <section className="collect-action-group" aria-labelledby="collect-lifecycle-heading">
              <h2 id="collect-lifecycle-heading">状态与列设置</h2>
              <div className="collect-action-buttons">
                {formStatus === 'open' && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => void handleLifecycleChange('closed')}
                    disabled={otherActionBusy}
                  >
                    关闭收集
                  </button>
                )}
                {formStatus === 'closed' && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => void handleLifecycleChange('open')}
                    disabled={otherActionBusy}
                  >
                    重新开放
                  </button>
                )}
                {formStatus !== 'archived' && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => void handleLifecycleChange('archived')}
                    disabled={otherActionBusy}
                  >
                    归档
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => (editingColumns ? closeColumnEditor() : openColumnEditor())}
                  disabled={columnsBusy || deleting || lifecycleBusy || exporting || hasActiveJob}
                >
                  {editingColumns ? '收起列设置' : '编辑列'}
                </button>
                <label className="collect-name-field">
                  <span>截止时间</span>
                  <input
                    className="input"
                    type="datetime-local"
                    value={deadlineInput}
                    onChange={(event) => setDeadlineInput(event.target.value)}
                    disabled={otherActionBusy}
                    aria-label="收集表截止时间"
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => void handleSaveDeadline()}
                  disabled={otherActionBusy}
                >
                  {deadlineBusy ? '正在保存…' : '保存截止时间'}
                </button>
                {deadlineAt !== null && (
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => void handleSaveDeadline(null)}
                    disabled={otherActionBusy}
                  >
                    清除截止时间
                  </button>
                )}
              </div>
              <p className="collect-actions-hint">
                关闭或归档后填写者不能再提交；已收集数据仍可查看和导出。归档不可恢复。
              </p>
            </section>
            <section className="collect-action-group is-danger" aria-labelledby="collect-danger-heading">
              <h2 id="collect-danger-heading">危险操作</h2>
              <p className="collect-actions-hint">删除会永久移除收集表及全部填写数据，且无法恢复。</p>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleDeleteForm()}
                disabled={otherActionBusy}
                title="永久删除收集表及其全部填写数据（不可恢复）"
              >
                {deleting ? '正在删除…' : '删除收集表'}
              </button>
            </section>
          </div>
        </details>
      </div>

      <ExportJobPanel
        jobs={exportJobList}
        downloadingId={downloadingId}
        listLoading={exportListLoading}
        listError={exportListError}
        onRefresh={() => { void refreshExportJobs() }}
        retryHint="展开上方「导出与管理设置」后可重新导出"
        onDownload={(job) => { void downloadJob(job) }}
      />

      {editingColumns && (
        <form
          className="collect-column-editor"
          onSubmit={(event) => void handleSaveColumns(event)}
        >
          <div className="collect-summary-head">
            <strong>编辑列</strong>
            <span>已有列可改标题/必填并追加选项；新列只能追加在末尾，列类型不可修改。</span>
          </div>
          {columnDrafts.map((draft, index) => (
            <div
              key={draft.key}
              className="collect-column-row"
            >
              <input
                className="input"
                value={draft.label}
                maxLength={COLLECT_MAX_LABEL_LENGTH}
                placeholder={`第 ${index + 1} 列标题`}
                aria-label={`第 ${index + 1} 列标题`}
                onChange={(event) => updateColumnDraft(draft.key, { label: event.target.value })}
                disabled={columnsBusy}
              />
              <span className="collect-col-type">
                {draft.id !== undefined ? `${draft.id} · ` : '新列 · '}{collectColumnTypeLabel(draft.type)}
              </span>
              <label className="collect-column-required">
                <input
                  type="checkbox"
                  checked={draft.required}
                  onChange={(event) => updateColumnDraft(draft.key, { required: event.target.checked })}
                  disabled={columnsBusy}
                />
                必填
              </label>
              {draft.type === 'select' && (
                <input
                  className="input"
                  value={draft.optionsText}
                  placeholder="选项用换行或逗号分隔（只能追加，不能删除或改名已有选项）"
                  aria-label={`第 ${index + 1} 列选项`}
                  onChange={(event) => updateColumnDraft(draft.key, { optionsText: event.target.value })}
                  disabled={columnsBusy}
                />
              )}
              {draft.id === undefined && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => removeNewColumnDraft(draft.key)}
                  disabled={columnsBusy}
                >
                  移除新列
                </button>
              )}
            </div>
          ))}
          {columnsError && <p className="collect-alert is-error" role="alert">{columnsError}</p>}
          <div className="collect-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={addColumnDraft}
              disabled={columnsBusy || columnDrafts.length >= COLLECT_MAX_COLUMNS}
            >
              ＋ 添加新列
            </button>
            <button type="submit" className="btn btn-primary" disabled={columnsBusy}>
              {columnsBusy ? '正在保存…' : '保存列设置'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={closeColumnEditor}
              disabled={columnsBusy}
            >
              取消
            </button>
          </div>
        </form>
      )}

      <section className="collect-summary">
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
            onClick={summaryRefresh.now}
            disabled={summaryLoading}
          >
            {summaryLoading ? '刷新中…' : '刷新汇总'}
          </button>
        </div>
        {summaryError && <p className="collect-alert is-error" role="alert">汇总刷新失败：{summaryError}</p>}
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

      <div
        className="collect-table-scroll"
        ref={scrollRef}
        onScroll={handleScroll}
        role="grid"
        aria-label="收集结果表格"
        aria-rowcount={session.rows.length + 1}
        aria-colcount={form.columns.length + 4}
      >
        <div
          className="collect-table-header"
          style={{ ...gridStyle, minWidth: tableMinWidth }}
          role="row"
          aria-rowindex={1}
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
                aria-rowindex={absoluteIndex + 2}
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
