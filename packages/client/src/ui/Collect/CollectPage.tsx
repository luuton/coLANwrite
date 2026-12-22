import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { normalizeShortCode, resolveCredentialOrigin } from '@colanwrite/shared'
import {
  COLLECT_MAX_TITLE_LENGTH, type CollectForm, type CollectPublicForm,
} from '@colanwrite/shared/collect'
import {
  canPersistOwnedFeatures, forgetOwnedFeature, getOwnedFeatureToken, loadOwnedFeatures, rememberOwnedFeature,
  type OwnedFeature,
} from '@colanwrite/shared/ownedFeatures'
import {
  createForm, FormApiError, exportFormCsv, exportFormExcel, getForm, getFormSummary, getPublicForm,
  type CollectFormCreateInput,
} from '../../api/forms.ts'
import { useUserName } from '../../hooks/useUserName.ts'
import { clientLog } from '../../log.ts'
import { useDialog } from '../Dialog.tsx'
import { downloadBlob } from '../export/download.ts'
import {
  exportOwnedFeaturesCsvZip, exportOwnedFeaturesZip, findLargeBulkExports,
  type BulkExportFormat, type BulkExportProgress,
} from '../export/bulkExport.ts'
import { SiteFooter } from '../SiteFooter.tsx'
import { withBackendQuery } from '../navigation.ts'
import { AppIcon, Icon } from '../LobbyIcons.tsx'
import { ManagementNav, ManagementPageHeader } from '../ManagementPageHeader.tsx'
import { ManagementWorkbench } from '../WorkbenchShell.tsx'
import { ManagementPermissionHelp } from '../ManagementPermissionHelp.tsx'
import { OwnedFeatureList } from '../OwnedFeatureList.tsx'
import { OwnerTransferGenerator, OwnerTransferRedeemForm } from '../OwnerTransferPanels.tsx'
import {
  filterOwnedFeatures, getSelectedOwnedFeatures, toggleOwnedFeatureSelection,
  toggleVisibleOwnedFeatureSelection,
} from '../ownedFeatureList.ts'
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

/** 更新地址栏但不触发路由重载；保留服务地址等查询参数，清掉新建预填参数 */
function writeFormToUrl(
  code: string | null,
  historyMode: 'push' | 'replace' = 'replace',
  state: Record<string, unknown> | null = null,
): void {
  const url = new URL(window.location.href)
  url.searchParams.delete('new')
  url.searchParams.delete('title')
  if (code) url.searchParams.set('form', code)
  else url.searchParams.delete('form')
  const search = url.searchParams.toString()
  const target = search ? `/collect?${search}` : '/collect'
  if (historyMode === 'push') window.history.pushState(state, '', target)
  else window.history.replaceState(state, '', target)
}

interface CollectLandingProps {
  initialTitle?: string
  onOpen: (code: string) => void
}

function CollectLanding({ initialTitle, onOpen }: CollectLandingProps) {
  const normalizedPath = location.pathname.replace(/\/+$/, '') || '/'
  const isCreatePage = normalizedPath === '/collect/new'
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
  const visibleOwned = filterOwnedFeatures(owned, ownedQuery)
  const selectedVisible = getSelectedOwnedFeatures(visibleOwned, selected)
  const exportBusy = exportPhase !== null
  const refreshOwned = (): void => {
    const next = loadOwnedFeatures('collect')
    setOwned(next)
    setSelected((prev) => new Set([...prev].filter((id) => next.some((item) => item.id === id))))
  }
  const toggleSelected = (id: string): void => {
    setSelected((prev) => toggleOwnedFeatureSelection(prev, id))
  }
  const toggleAll = (): void => {
    setSelected((prev) => toggleVisibleOwnedFeatureSelection(prev, visibleOwned))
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
    if (!canPersistOwnedFeatures()) {
      setCreateError('无法保存管理权限：浏览器本地存储不可用或空间不足。请先允许站点存储并清理空间，再创建收集表。')
      return
    }
    setCreating(true)
    setCreateError(null)
    try {
      const origin = resolveCredentialOrigin()
      const created = await createForm(input, origin ?? undefined)
      const saved = rememberOwnedFeature('collect', {
        id: created.form.id,
        token: created.ownerToken,
        title: created.form.title,
        createdAt: created.form.createdAt,
      }, origin ?? undefined)
      if (!saved) {
        setCreateError('收集表已创建但无法保存管理权限到本机存储；请恢复浏览器存储后重新创建。')
        return
      }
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
        ? (single ? `导出收集表「${single.title}」并打包为 CSV ZIP？` : `导出选中的 ${items.length} 个收集表的 CSV ZIP？`)
        : (single ? `导出收集表「${single.title}」并打包为 ZIP？` : `导出选中的 ${items.length} 个收集表？`),
      description: csv
        ? (single
          ? '将使用当前浏览器保存的创建者凭证导出该收集表的 .csv 扁平明细（每条有效响应一行，不含统计汇总与选项统计工作表），并在浏览器本地打包为含单个文件的 ZIP。'
          : '将依次使用当前浏览器保存的创建者凭证导出每个收集表的 .csv 扁平明细（每条有效响应一行，不含统计汇总与选项统计工作表），再在浏览器本地打包为一个 ZIP。某个收集表失败不会中断其余收集表，但归档可能不完整。')
        : (single
          ? '将使用当前浏览器保存的创建者凭证导出该收集表的 .xlsx（包含填写数据、统计汇总与选项统计），并在浏览器本地打包为含单个文件的 ZIP。'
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
      // 单资源导出对 ≥5000 行有效数据会先确认；批量 XLSX 与 CSV 都逐项预检，不能绕过该提示。
      const large = await findLargeBulkExports('collect', items, async (item) => {
        const summary = await getFormSummary(item.id, item.token, undefined, item.origin)
        return summary.totalRows
      }, setExportProgress)
      if (large.length > 0) {
        const largeText = large
          .map((entry) => `「${entry.item.title}」（${entry.item.id}）约 ${entry.count} 行有效数据`)
          .join('；')
        const formatLabel = csv ? 'CSV' : 'XLSX'
        const proceed = await dialog.confirm({
          title: '导出较大的收集表？',
          description: `以下收集表达到大规模导出提示：${largeText}。服务端会逐个在内存生成完整 ${formatLabel}，数据较大时可能需要数秒并占用较多内存；生成期间该表的其他导出会被暂时拒绝。仍要继续导出选中的 ${items.length} 个收集表吗？`,
          confirmText: '继续导出',
          cancelText: '取消',
        })
        if (!proceed) return
      }
      setExportPhase('exporting')
      setExportProgress(null)
      const result = csv
        ? await exportOwnedFeaturesCsvZip(
          'collect',
          items,
          (item) => exportFormCsv(item.id, item.token, undefined, item.origin),
          { onProgress: setExportProgress, errorMessage: formErrorMessage },
        )
        : await exportOwnedFeaturesZip(
          'collect',
          items,
          (item) => exportFormExcel(item.id, item.token, undefined, item.origin),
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
      <ManagementWorkbench kind="collect">
        <div className="collect-page collect-landing">
          <ManagementPageHeader
            kind="collect"
            title="新建收集表"
            description="设置填写列并预览表单，创建后即可分享链接。"
            links={[{ href: '/collect', label: '返回收集表管理' }]}
          />
          <FormBuilder busy={creating} error={createError} initialTitle={initialTitle} onCreate={handleCreate} />
          <SiteFooter />
        </div>
      </ManagementWorkbench>
    )
  }

  return (
    <ManagementWorkbench kind="collect">
      <div className="collect-page collect-landing">
        <ManagementPageHeader
          kind="collect"
          title="收集表管理"
          description="创建并分享表单，集中管理和导出收集结果。"
          action={(
            <a
              className="btn btn-primary collect-create-link"
              href={withBackendQuery('/collect/new')}
              aria-disabled={exportBusy || undefined}
              onClick={(event) => {
                if (exportBusy) {
                  event.preventDefault()
                  setExportNotice({ kind: 'error', text: '正在导出所选收集表，请等待当前导出完成后再新建，避免中断打包下载。' })
                }
              }}
            >
              ＋ 新建收集表
            </a>
          )}
        />

        <div className="management-grid">
        <section className="lobby-card management-list">
          <div className="collect-list-head">
            <h2>我创建的收集表 <span>{owned.length}</span></h2>
            <button type="button" className="btn-ghost" onClick={refreshOwned} disabled={exportBusy}>
              <Icon name="refresh" size={16} />刷新
            </button>
          </div>
          <OwnedFeatureList
            items={visibleOwned}
            itemCount={owned.length}
            itemName="收集表"
            selectedIds={selected}
            query={ownedQuery}
            busy={exportBusy}
            actions={(
              <>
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
              </>
            )}
            toolbarNotice={(
              <>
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
              </>
            )}
            onQueryChange={setOwnedQuery}
            onToggleAll={toggleAll}
            onToggle={toggleSelected}
            onOpen={(item) => onOpen(item.id)}
            emptyMessage="点击“新建收集表”，开始第一次收集。"
            noMatchesMessage="没有匹配的收集表。"
            metadataText={() => '创建者'}
          />
          {exportNotice && (
            <p className={`enroll-notice is-${exportNotice.kind}`} role={exportNotice.kind === 'error' ? 'alert' : 'status'}>
              {exportNotice.text}
            </p>
          )}
        </section>
        <aside className="management-tools">
          <section className="lobby-card">
            <h2><Icon name="hash" />打开收集表</h2>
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
              创建者可进入管理页面，其他人将进入填写页。
            </p>
          </section>
          <section className="lobby-card">
            <h2><Icon name="peers" />使用转移码导入管理权限</h2>
            <OwnerTransferRedeemForm
              idPrefix="collect-landing"
              disabled={exportBusy}
              note="在原设备的收集表工作区生成 12 位一次性转移码，输入后即可在本浏览器继续管理该收集表。"
            />
          </section>
          <ManagementPermissionHelp
            featureName="收集表"
            sourceLocation="原设备的收集表工作区"
            destinationLocation="新设备的收集表管理页"
            hint="管理凭证丢失不影响已分享的填写链接；填写者仍可继续提交。"
          />
        </aside>
        </div>

        <SiteFooter />
      </div>
    </ManagementWorkbench>
  )
}

export function CollectPage() {
  const { name: userName, displayName, color: userColor, setName } = useUserName()
  const [activeCode, setActiveCode] = useState<string | null>(readInitialFormCode)
  const [initialTitle] = useState<string | undefined>(readInitialTitle)
  const [ownerToken, setOwnerToken] = useState<string | null>(() =>
    activeCode ? getOwnedFeatureToken('collect', activeCode) : null)
  const [ownerOrigin, setOwnerOrigin] = useState<string | null>(() =>
    activeCode ? resolveCredentialOrigin() : null)
  const [ownerForm, setOwnerForm] = useState<CollectForm | null>(null)
  const [publicForm, setPublicForm] = useState<CollectPublicForm | null>(null)
  const [loadError, setLoadError] = useState<{ text: string; auth: boolean } | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    if (!activeCode) {
      setOwnerToken(null)
      setOwnerOrigin(null)
      setOwnerForm(null)
      setPublicForm(null)
      setLoadError(null)
      return
    }
    const controller = new AbortController()
    let alive = true
    const origin = resolveCredentialOrigin()
    const token = getOwnedFeatureToken('collect', activeCode, origin ?? undefined)
    setOwnerToken(token)
    setOwnerOrigin(origin)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    if (token) {
      getForm(activeCode, token, controller.signal, origin ?? undefined)
        .then((form) => { if (alive) setOwnerForm(form) })
        .catch((err) => {
          if (!alive || controller.signal.aborted) return
          const message = formErrorMessage(err)
          clientLog.warn('collect-form-load-failed', activeCode + ': ' + message)
          setLoadError({ text: message, auth: isOwnerAuthError(err) })
        })
    } else {
      getPublicForm(activeCode, controller.signal, origin ?? undefined)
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
    const pathname = location.pathname.replace(/\/+$/, '') || '/'
    const fromCreate = pathname === '/collect/new' || new URLSearchParams(location.search).get('new') === '1'
    if (fromCreate) writeFormToUrl(code, 'replace', null)
    else writeFormToUrl(code, 'push', { collectBackTo: 'list' })
    setActiveCode(code)
    setOwnerToken(null)
    setOwnerOrigin(null)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    setReloadToken((value) => value + 1)
    window.scrollTo(0, 0)
  }, [])

  const backToList = useCallback((): void => {
    if (window.history.state && (window.history.state as { collectBackTo?: string }).collectBackTo === 'list') {
      window.history.back()
      return
    }
    writeFormToUrl(null, 'replace', null)
    setActiveCode(null)
    setOwnerToken(null)
    setOwnerOrigin(null)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    window.scrollTo(0, 0)
  }, [])

  // 浏览器前进/后退同步列表与表单视图，避免 replaceState 覆盖历史记录。
  useEffect(() => {
    const onPopState = (): void => {
      const raw = new URLSearchParams(location.search).get('form')
      const next = raw ? normalizeShortCode(raw) : null
      setActiveCode(next)
      setOwnerToken(null)
      setOwnerOrigin(null)
      setOwnerForm(null)
      setPublicForm(null)
      setLoadError(null)
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const retryLoad = useCallback((): void => {
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    setReloadToken((value) => value + 1)
  }, [])

  const openAsFiller = useCallback((): void => {
    if (!activeCode) return
    const origin = ownerOrigin ?? resolveCredentialOrigin()
    forgetOwnedFeature('collect', activeCode, origin ?? undefined)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    setReloadToken((value) => value + 1)
  }, [activeCode, ownerOrigin])

  if (activeCode && loadError) {
    const card = (
      <section className="collect-state-card">
        <AppIcon kind="collect" size={54} />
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
    )
    if (loadError.auth || ownerToken) {
      return (
        <ManagementWorkbench kind="collect">
          <div className="collect-page collect-state-page">
            <ManagementPageHeader
              kind="collect"
              title="收集表管理"
              description="无法打开当前收集表。"
              links={[{ href: '/collect', label: '返回收集表管理' }]}
            />
            {card}
          </div>
        </ManagementWorkbench>
      )
    }
    return (
      <main className="collect-page collect-state-page">
        <ManagementNav links={[{ href: '/', label: '工作台' }]} />
        {card}
      </main>
    )
  }

  if (ownerForm && ownerToken) {
    return (
      <ManagementWorkbench kind="collect">
        <div className="collect-page collect-page-workspace">
          <CollectWorkspace
            key={ownerForm.id}
            form={ownerForm}
            userName={userName}
            displayName={displayName}
            userColor={userColor}
            onNameChange={setName}
            mode="ws"
            ownerToken={ownerToken}
            origin={ownerOrigin}
            onExit={backToList}
          />
          <OwnerTransferGenerator
            kind="collect"
            id={ownerForm.id}
            ownerToken={ownerToken}
            origin={ownerOrigin}
            compact
            buttonLabel="生成转移码"
          />
        </div>
      </ManagementWorkbench>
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
    const loadingCard = (
      <section className="collect-state-card">
        <AppIcon kind="collect" size={54} />
        <h1>收集表</h1>
        <p className="collect-muted" role="status">正在加载收集表 {activeCode}…</p>
      </section>
    )
    if (ownerToken) {
      return (
        <ManagementWorkbench kind="collect">
          <div className="collect-page collect-state-page">
            <ManagementPageHeader
              kind="collect"
              title="收集表管理"
              description="正在加载收集表。"
              links={[{ href: '/collect', label: '返回收集表管理' }]}
            />
            {loadingCard}
          </div>
        </ManagementWorkbench>
      )
    }
    return (
      <main className="collect-page collect-state-page">
        <ManagementNav links={[{ href: '/', label: '工作台' }]} />
        {loadingCard}
      </main>
    )
  }

  return <CollectLanding initialTitle={initialTitle} onOpen={openForm} />
}
