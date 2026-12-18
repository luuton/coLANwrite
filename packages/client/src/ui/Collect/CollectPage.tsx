import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { normalizeShortCode } from '@colanwrite/shared'
import {
  COLLECT_MAX_TITLE_LENGTH, type CollectForm, type CollectPublicForm,
} from '@colanwrite/shared/collect'
import {
  forgetOwnedFeature, getOwnedFeatureToken, loadOwnedFeatures, rememberOwnedFeature,
  type OwnedFeature,
} from '@colanwrite/shared/ownedFeatures'
import {
  createForm, FormApiError, exportFormCsv, exportFormExcel, getForm, getFormSummary, getPublicForm,
  type CollectFormCreateInput,
} from '../../api/forms.ts'
import { useUserName } from '../../hooks/useUserName.ts'
import { clientLog } from '../../log.ts'
import { BrandMark } from '../BrandMark.tsx'
import { useDialog } from '../Dialog.tsx'
import { downloadBlob } from '../export/download.ts'
import {
  exportOwnedFeaturesCsvZip, exportOwnedFeaturesZip, findLargeBulkExports,
  type BulkExportFormat, type BulkExportProgress,
} from '../export/bulkExport.ts'
import { SiteFooter } from '../SiteFooter.tsx'
import { OwnerTransferGenerator, OwnerTransferRedeemForm } from '../OwnerTransferPanels.tsx'
import { CollectFillPage } from './CollectFillPage.tsx'
import { CollectWorkspace } from './CollectWorkspace.tsx'
import { FormBuilder } from './FormBuilder.tsx'

function readInitialFormCode(): string | null {
  try {
    const raw = new URLSearchParams(window.location.search).get('form')
    return raw ? normalizeShortCode(raw) : null
  } catch {
    return null
  }
}

function readInitialTitle(): string | undefined {
  try {
    const raw = new URLSearchParams(window.location.search).get('title')
    const trimmed = raw?.trim().slice(0, COLLECT_MAX_TITLE_LENGTH)
    return trimmed ? trimmed : undefined
  } catch {
    return undefined
  }
}

function formErrorMessage(err: unknown): string {
  if (err instanceof FormApiError) {
    if (err.status === 404) return '未找到该收集表，或该收集表已失效'
    if (err.status === 401 || err.status === 403) {
      return '当前浏览器保存的管理权限已失效，无法进入管理页面；可以改为填写者身份打开'
    }
    return err.message
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return '请求超时，请检查网络连接后重试'
  }
  return err instanceof Error ? err.message : String(err)
}

function isOwnerAuthError(err: unknown): boolean {
  return err instanceof FormApiError && (err.status === 401 || err.status === 403)
}

function formatCreatedAt(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 更新地址栏但不触发路由重载；保留服务地址等查询参数，清掉新建预填参数 */
function writeFormToUrl(code: string | null): void {
  const url = new URL(window.location.href)
  url.searchParams.delete('new')
  url.searchParams.delete('title')
  if (code) url.searchParams.set('form', code)
  else url.searchParams.delete('form')
  const search = url.searchParams.toString()
  window.history.replaceState(null, '', search ? `/collect?${search}` : '/collect')
}

interface CollectLandingProps {
  initialTitle?: string
  onOpen: (code: string) => void
}

function CollectLanding({ initialTitle, onOpen }: CollectLandingProps) {
  const isCreatePage = location.pathname === '/collect/new'
    || new URLSearchParams(location.search).get('new') === '1'
  const dialog = useDialog()
  const [joinCode, setJoinCode] = useState('')
  const [joinError, setJoinError] = useState<string | null>(null)
  const [owned, setOwned] = useState(() => loadOwnedFeatures('collect'))
  const [ownedQuery, setOwnedQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [exportPhase, setExportPhase] = useState<'checking' | 'exporting' | null>(null)
  const [exportFormat, setExportFormat] = useState<BulkExportFormat | null>(null)
  const [exportProgress, setExportProgress] = useState<BulkExportProgress | null>(null)
  const [exportNotice, setExportNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const trimmedOwnedQuery = ownedQuery.trim().toLowerCase()
  const visibleOwned = trimmedOwnedQuery
    ? owned.filter((item) => item.id.toLowerCase().includes(trimmedOwnedQuery) || item.title.toLowerCase().includes(trimmedOwnedQuery))
    : owned
  const selectedVisible = visibleOwned.filter((item) => selected.has(item.id))
  const exportBusy = exportPhase !== null
  const allSelected = visibleOwned.length > 0 && visibleOwned.every((item) => selected.has(item.id))
  const refreshOwned = (): void => {
    const next = loadOwnedFeatures('collect')
    setOwned(next)
    setSelected((prev) => new Set([...prev].filter((id) => next.some((item) => item.id === id))))
  }
  const toggleSelected = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const toggleAll = (): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (allSelected) {
        for (const item of visibleOwned) next.delete(item.id)
      } else {
        for (const item of visibleOwned) next.add(item.id)
      }
      return next
    })
  }

  const handleJoin = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (exportBusy) return
    const code = normalizeShortCode(joinCode)
    if (!code) {
      setJoinError('请输入有效的 6 位收集表短码')
      return
    }
    setJoinError(null)
    onOpen(code)
  }

  const handleCreate = async (input: CollectFormCreateInput): Promise<void> => {
    if (creating || exportBusy) return
    setCreating(true)
    setCreateError(null)
    try {
      const created = await createForm(input)
      rememberOwnedFeature('collect', {
        id: created.form.id,
        token: created.ownerToken,
        title: created.form.title,
        createdAt: created.form.createdAt,
      })
      onOpen(created.form.id)
    } catch (err) {
      clientLog.warn('collect-form-create-failed', err instanceof Error ? err.message : String(err))
      setCreateError(formErrorMessage(err))
    } finally {
      setCreating(false)
    }
  }

  const exportForms = async (items: OwnedFeature[], format: BulkExportFormat): Promise<void> => {
    if (exportBusy || items.length === 0) return
    const single = items.length === 1 ? items[0]! : null
    const csv = format === 'csv'
    const ok = await dialog.confirm({
      title: csv
        ? (single ? `导出收集表「${single.title}」的 CSV？` : `导出选中的 ${items.length} 个收集表的 CSV？`)
        : (single ? `导出收集表「${single.title}」？` : `导出选中的 ${items.length} 个收集表？`),
      description: csv
        ? (single
          ? '将使用当前浏览器保存的创建者凭证导出该收集表的 .csv 扁平明细：每条有效响应一行，不含统计汇总与选项统计工作表。'
          : '将依次使用当前浏览器保存的创建者凭证导出每个收集表的 .csv 扁平明细（每条有效响应一行，不含统计汇总与选项统计工作表），再在浏览器本地打包为一个 ZIP。某个收集表失败不会中断其余收集表，但归档可能不完整。')
        : (single
          ? '将使用当前浏览器保存的创建者凭证导出该收集表的 .xlsx（包含填写数据、统计汇总与选项统计）。'
          : '将依次使用当前浏览器保存的创建者凭证导出每个收集表的 .xlsx（包含填写数据、统计汇总与选项统计），再在浏览器本地打包为一个 ZIP。某个收集表失败不会中断其余收集表，但归档可能不完整。'),
      confirmText: csv ? '生成 CSV ZIP' : '生成 ZIP',
      cancelText: '取消',
    })
    if (!ok) return
    setExportPhase('checking')
    setExportFormat(format)
    setExportNotice(null)
    setExportProgress(null)
    try {
      if (csv) {
        // 单资源导出对 ≥5000 行有效数据会先确认；批量 CSV 同样逐项预检，不能绕过该提示。
        const large = await findLargeBulkExports('collect', items, async (item) => {
          const summary = await getFormSummary(item.id, item.token)
          return summary.totalRows
        }, setExportProgress)
        if (large.length > 0) {
          const largeText = large
            .map((entry) => `「${entry.item.title}」（${entry.item.id}）约 ${entry.count} 行有效数据`)
            .join('；')
          const proceed = await dialog.confirm({
            title: '导出较大的收集表？',
            description: `以下收集表达到大规模导出提示：${largeText}。服务端会逐个在内存生成完整 CSV，数据较大时可能需要数秒并占用较多内存；生成期间该表的其他导出会被暂时拒绝。仍要继续导出选中的 ${items.length} 个收集表吗？`,
            confirmText: '继续导出',
            cancelText: '取消',
          })
          if (!proceed) return
        }
      }
      setExportPhase('exporting')
      setExportProgress(null)
      const result = csv
        ? await exportOwnedFeaturesCsvZip(
          'collect',
          items,
          (item) => exportFormCsv(item.id, item.token),
          { onProgress: setExportProgress, errorMessage: formErrorMessage },
        )
        : await exportOwnedFeaturesZip(
          'collect',
          items,
          (item) => exportFormExcel(item.id, item.token),
          { onProgress: setExportProgress, errorMessage: formErrorMessage },
        )
      const failureText = result.failures
        .map((item) => `「${item.title}」（${item.id}）：${item.message}`)
        .join('；')
      if (!result.blob) {
        setExportNotice({
          kind: 'error',
          text: `导出失败：${failureText || '没有可导出的内容'}`,
        })
        return
      }
      downloadBlob(result.fileName, result.blob)
      const size = result.blob.size < 1048576
        ? `${(result.blob.size / 1024).toFixed(1)} KB`
        : `${(result.blob.size / 1048576).toFixed(2)} MB`
      const okText = csv
        ? `${result.entries.length} 个收集表的 CSV 已打包为 ${result.fileName}（${size}）`
        : `${result.entries.length} 个收集表已打包为 ${result.fileName}（${size}）`
      const csvHint = csv ? '（每个条目为单表扁平 CSV 明细，不含统计汇总与选项统计工作表）' : ''
      setExportNotice(result.failures.length > 0
        ? { kind: 'error', text: `已导出 ${okText}${csvHint}；另有 ${result.failures.length} 个失败：${failureText}` }
        : { kind: 'ok', text: `已导出 ${okText}${csvHint}。` })
    } catch (err) {
      setExportNotice({ kind: 'error', text: `导出失败：${formErrorMessage(err)}` })
    } finally {
      setExportPhase(null)
      setExportFormat(null)
      setExportProgress(null)
    }
  }

  const bulkExportLabel = (format: BulkExportFormat, idle: string): string => {
    if (exportFormat !== format || exportPhase === null) return idle
    if (exportPhase === 'checking') return '正在检查导出规模…'
    if (exportProgress) return `正在导出 ${exportProgress.index}/${exportProgress.total}…`
    return format === 'csv' ? '正在生成 CSV ZIP…' : '正在生成 ZIP…'
  }

  if (isCreatePage) {
    return (
      <div className="collect-page collect-landing">
        <header className="collect-page-head">
          <a className="collect-back-link" href="/collect">← 返回收集表管理</a>
          <div className="collect-page-title">
            <a className="collect-brand-link" href="/" aria-label="coLANwrite 主页" title="返回主页">
              <BrandMark size={30} />
            </a>
            <h1>新建收集表</h1>
          </div>
          <p className="collect-page-lead">
            设置标题与填写列，创建后即可分享填写链接并管理收集结果。
          </p>
        </header>
        <section className="lobby-card collect-create-card">
          <FormBuilder busy={creating} error={createError} initialTitle={initialTitle} onCreate={handleCreate} />
        </section>
        <SiteFooter />
      </div>
    )
  }

  return (
    <div className="collect-page collect-landing">
      <header className="collect-page-head">
        <a className="collect-back-link" href="/">← 返回大厅</a>
        <div className="collect-page-title">
          <a className="collect-brand-link" href="/" aria-label="coLANwrite 主页" title="返回主页">
            <BrandMark size={30} />
          </a>
          <h1>收集表管理</h1>
        </div>
        <p className="collect-page-lead">
          管理当前浏览器保存的收集表，或输入短码打开其他收集表。
        </p>
      </header>

      <a className="btn btn-primary collect-create-link" href="/collect/new">＋ 新建收集表</a>

      <p className="collect-mode-note is-private">
        管理权限只保存在当前浏览器，没有账号体系或后门找回；换浏览器或清除浏览器数据前，
        请在原设备的收集表工作区生成一次性转移码，并在下方使用转移码导入。填写链接仍可正常使用。
      </p>

      <div className="collect-landing-grid is-list">
        <section className="lobby-card collect-join-card">
          <h2>打开收集表</h2>
          <form className="collect-join-row" onSubmit={handleJoin}>
            <input
              className="input room-input"
              value={joinCode}
              onChange={(event) => { setJoinCode(event.target.value); setJoinError(null) }}
              placeholder="6 位收集表短码"
              maxLength={8}
              aria-label="收集表短码"
              autoComplete="off"
              disabled={exportBusy}
            />
            <button type="submit" className="btn btn-primary" disabled={!joinCode.trim() || exportBusy}>打开</button>
          </form>
          {joinError && <p className="field-error" role="alert">{joinError}</p>}
          <p className="collect-muted">
            在当前浏览器创建过该表时进入管理页面；否则显示填写表单。
          </p>

          <div className="lobby-divider"><span>使用转移码导入管理权限</span></div>
          <OwnerTransferRedeemForm
            idPrefix="collect-landing"
            note="在原设备的收集表工作区生成 12 位一次性转移码，输入后即可在本浏览器继续管理该收集表。"
          />

          <div className="lobby-divider"><span>我创建的收集表</span></div>
          <div className="collect-list-head">
            <span>创建记录</span>
            <button type="button" className="btn-ghost" onClick={refreshOwned} disabled={exportBusy}>
              刷新
            </button>
          </div>
          {owned.length > 0 && (
            <>
              <div className="enroll-owned-toolbar">
                <label>
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={toggleAll}
                    disabled={exportBusy || visibleOwned.length === 0}
                    aria-label="全选当前列表中的收集表"
                  />
                  全选
                </label>
                <span className="enroll-owned-count">
                  已选 {selectedVisible.length} / {visibleOwned.length}
                  {trimmedOwnedQuery ? `（共 ${owned.length} 个）` : ''}
                </span>
                <button
                  type="button"
                  className="btn btn-primary enroll-owned-bulk-export"
                  disabled={exportBusy || selectedVisible.length === 0}
                  onClick={() => void exportForms(selectedVisible, 'xlsx')}
                >
                  {bulkExportLabel('xlsx', `导出所选 ZIP（${selectedVisible.length}）`)}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary enroll-owned-bulk-export"
                  disabled={exportBusy || selectedVisible.length === 0}
                  onClick={() => void exportForms(selectedVisible, 'csv')}
                >
                  {bulkExportLabel('csv', `导出所选 CSV ZIP（${selectedVisible.length}）`)}
                </button>
              </div>
              <p className="collect-export-hint">
                单表文件由服务端生成；所选文件会在当前浏览器打包为 ZIP，失败项会单独提示。
              </p>
              {exportPhase === 'checking' && (
                <p className="collect-muted" role="status">
                  {exportProgress
                    ? `正在检查导出规模 ${exportProgress.index} / ${exportProgress.total}：${exportProgress.item.title}`
                    : '正在检查导出规模…'}
                </p>
              )}
              {exportPhase === 'exporting' && exportProgress && (
                <p className="collect-muted" role="status">
                  正在导出 {exportProgress.index} / {exportProgress.total}：{exportProgress.item.title}
                </p>
              )}
              <div className="collect-join-row enroll-owned-search">
                <input
                  className="input room-input"
                  value={ownedQuery}
                  onChange={(event) => setOwnedQuery(event.target.value)}
                  placeholder="按短码或标题筛选我创建的收集表"
                  aria-label="按短码或标题筛选我创建的收集表"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={exportBusy}
                />
                {ownedQuery.trim() && (
                  <button type="button" className="btn-ghost" onClick={() => setOwnedQuery('')} disabled={exportBusy}>清除</button>
                )}
              </div>
            </>
          )}
          {owned.length === 0 ? (
            <p className="collect-muted">当前浏览器还没有你创建的收集表；点击“新建收集表”即可开始收集。</p>
          ) : visibleOwned.length === 0 ? (
            <p className="collect-muted">没有匹配的收集表。</p>
          ) : (
            <ul className="collect-form-list">
              {visibleOwned.map((item) => (
                <li key={item.id} className="enroll-owned-row">
                  <input
                    type="checkbox"
                    checked={selected.has(item.id)}
                    onChange={() => toggleSelected(item.id)}
                    disabled={exportBusy}
                    aria-label={`选择收集表「${item.title}」`}
                  />
                  <button
                    type="button"
                    className="collect-form-item"
                    onClick={() => onOpen(item.id)}
                    disabled={exportBusy}
                  >
                    <span className="collect-form-item-title">{item.title}</span>
                    <span className="collect-form-item-meta">
                      短码 {item.id} · 创建于 {formatCreatedAt(item.createdAt)} · 创建者
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {exportNotice && (
            <p className={`enroll-notice is-${exportNotice.kind}`} role={exportNotice.kind === 'error' ? 'alert' : 'status'}>
              {exportNotice.text}
            </p>
          )}
        </section>
      </div>

      <SiteFooter />
    </div>
  )
}

export function CollectPage() {
  const { name: userName, displayName, color: userColor, setName } = useUserName()
  const [activeCode, setActiveCode] = useState<string | null>(readInitialFormCode)
  const [initialTitle] = useState<string | undefined>(readInitialTitle)
  const [ownerToken, setOwnerToken] = useState<string | null>(null)
  const [ownerForm, setOwnerForm] = useState<CollectForm | null>(null)
  const [publicForm, setPublicForm] = useState<CollectPublicForm | null>(null)
  const [loadError, setLoadError] = useState<{ text: string; auth: boolean } | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    if (!activeCode) {
      setOwnerToken(null)
      setOwnerForm(null)
      setPublicForm(null)
      setLoadError(null)
      return
    }
    const controller = new AbortController()
    let alive = true
    const token = getOwnedFeatureToken('collect', activeCode)
    setOwnerToken(token)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    if (token) {
      getForm(activeCode, token, controller.signal)
        .then((form) => { if (alive) setOwnerForm(form) })
        .catch((err) => {
          if (!alive || controller.signal.aborted) return
          const message = formErrorMessage(err)
          clientLog.warn('collect-form-load-failed', activeCode + ': ' + message)
          setLoadError({ text: message, auth: isOwnerAuthError(err) })
        })
    } else {
      getPublicForm(activeCode, controller.signal)
        .then((form) => { if (alive) setPublicForm(form) })
        .catch((err) => {
          if (!alive || controller.signal.aborted) return
          const message = formErrorMessage(err)
          clientLog.warn('collect-form-load-failed', activeCode + ': ' + message)
          setLoadError({ text: message, auth: false })
        })
    }
    return () => { alive = false; controller.abort() }
  }, [activeCode, reloadToken])

  const openForm = useCallback((raw: string): void => {
    const code = normalizeShortCode(raw)
    if (!code) return
    writeFormToUrl(code)
    setActiveCode(code)
    setOwnerToken(null)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    setReloadToken((value) => value + 1)
    window.scrollTo(0, 0)
  }, [])

  const backToList = useCallback((): void => {
    writeFormToUrl(null)
    setActiveCode(null)
    setOwnerToken(null)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    window.scrollTo(0, 0)
  }, [])

  const retryLoad = useCallback((): void => {
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    setReloadToken((value) => value + 1)
  }, [])

  const openAsFiller = useCallback((): void => {
    if (!activeCode) return
    forgetOwnedFeature('collect', activeCode)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    setReloadToken((value) => value + 1)
  }, [activeCode])

  if (activeCode && loadError) {
    return (
      <div className="collect-page collect-state-page">
        <section className="collect-state-card">
          <h1>无法打开收集表</h1>
          <p className="field-error" role="alert">{loadError.text}</p>
          <p className="collect-muted">收集表短码：{activeCode}</p>
          <div className="collect-state-actions">
            <button type="button" className="btn btn-primary" onClick={retryLoad}>重试</button>
            {loadError.auth && (
              <button type="button" className="btn btn-secondary" onClick={openAsFiller}>
                改为填写者身份打开
              </button>
            )}
            <button type="button" className="btn btn-ghost" onClick={backToList}>返回收集表入口</button>
          </div>
        </section>
      </div>
    )
  }

  if (ownerForm && ownerToken) {
    return (
      <div className="collect-page collect-page-workspace">
        <OwnerTransferGenerator
          kind="collect"
          id={ownerForm.id}
          ownerToken={ownerToken}
          compact
          buttonLabel="生成转移码"
        />
        <CollectWorkspace
          key={ownerForm.id}
          form={ownerForm}
          userName={userName}
          displayName={displayName}
          userColor={userColor}
          onNameChange={setName}
          mode="ws"
          ownerToken={ownerToken}
          onExit={backToList}
        />
      </div>
    )
  }

  if (publicForm) {
    return (
      <CollectFillPage
        key={publicForm.id}
        form={publicForm}
        defaultAuthor={displayName}
        onExit={backToList}
      />
    )
  }

  if (activeCode) {
    return (
      <div className="collect-page collect-state-page">
        <section className="collect-state-card">
          <h1>收集表</h1>
          <p className="collect-muted" role="status">正在加载收集表 {activeCode}…</p>
        </section>
      </div>
    )
  }

  return <CollectLanding initialTitle={initialTitle} onOpen={openForm} />
}
