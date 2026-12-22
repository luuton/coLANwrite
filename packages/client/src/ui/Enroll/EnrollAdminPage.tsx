import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from 'react'
import { normalizeShortCode, resolveCredentialOrigin } from '@colanwrite/shared'
import type { ExportJobView } from '@colanwrite/shared/exportJobs'
import {
  DEFAULT_STUDENT_ID_PATTERN, MAX_COURSES, MAX_COURSE_CAPACITY, MAX_ENROLL_ALLOWLIST, MAX_ENROLL_ADMINS,
  MAX_ENROLL_ADMIN_LABEL_LENGTH, MAX_ENROLL_STUDENT_ID_LENGTH, MAX_ENROLL_TITLE_LENGTH,
  MAX_STUDENT_ID_HINT_LENGTH, MAX_STUDENT_ID_PATTERN_LENGTH, STUDENT_ID_PATTERN_PRESETS,
  enrollAdminCan, enrollAdminRoleLabel, enrollPhaseText, isValidCapacity, isValidCourseId,
  normalizeEnrollAdminLabel, normalizeEnrollTitle, normalizeStudentIdHint,
  testStudentIdPattern, validateStudentIdPattern,
  type EnrollAdminMember, type EnrollAdminPermission, type EnrollAdminRole, type EnrollAdminState,
  type EnrollCourseSeed, type EnrollCourseState,
} from '@colanwrite/shared/enroll'
import {
  forgetOwnedFeature, getOwnedFeatureToken, loadOwnedFeatures, type OwnedFeature,
} from '@colanwrite/shared/ownedFeatures'
import {
  addEnrollCourse, closeEnrollSystem, createEnrollAdmin, deleteEnrollSystem, EnrollApiError,
  exportEnrollCsv, exportEnrollExcel, fetchAdminEnrollState, removeEnrollCourse, revokeEnrollAdmin,
  scheduleEnrollClose, scheduleEnrollStart, setEnrollConfirmPolicy, setEnrollStudentIdRule,
  startEnrollSystem, updateEnrollCourse, removeWaitlistedStudent,
} from '../../api/enroll.ts'
import {
  forgetEnrollAdminToken, getEnrollAdminToken, rememberEnrollAdminToken,
} from './adminTokenStore.ts'
import { fetchEnrollAudit } from '../../api/audit.ts'
import { createExportJobClient, isExportJobAuthError } from '../../api/exportJobs.ts'
import { AuditPanel } from '../AuditPanel.tsx'
import { Icon } from '../LobbyIcons.tsx'
import { ManagementPageHeader } from '../ManagementPageHeader.tsx'
import { ManagementWorkbench } from '../WorkbenchShell.tsx'
import { ManagementPermissionHelp } from '../ManagementPermissionHelp.tsx'
import { OwnedFeatureList } from '../OwnedFeatureList.tsx'
import { SiteFooter } from '../SiteFooter.tsx'
import { useDialog } from '../Dialog.tsx'
import { copyText } from '../clipboard.ts'
import { appShareUrl, assignWithBackend, withBackendQuery } from '../navigation.ts'
import { OwnerTransferGenerator, OwnerTransferRedeemForm } from '../OwnerTransferPanels.tsx'
import { buildFileName, downloadBlob } from '../export/download.ts'
import {
  exportOwnedFeaturesCsvZip, exportOwnedFeaturesZip, findLargeBulkExports, shouldConfirmLargeExport,
  type BulkExportFormat, type BulkExportProgress,
} from '../export/bulkExport.ts'
import { buildEnrollArchive } from '../export/enrollArchive.ts'
import { ExportJobPanel } from '../export/ExportJobPanel.tsx'
import { hasActiveExportJob } from '../export/exportJobDisplay.ts'
import { useExportJobs } from '../export/useExportJobs.ts'
import { readCourseImportFile, type CourseImportResult } from './courseImport.ts'
import { RosterImport } from './RosterImport.tsx'
import { useEnrollEvents } from './useEnrollEvents.ts'
import {
  filterOwnedFeatures, getSelectedOwnedFeatures, toggleOwnedFeatureSelection,
  toggleVisibleOwnedFeatureSelection,
} from '../ownedFeatureList.ts'

function formatDateTime(ts: number | null): string {
  if (ts === null) return '—'
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function toDateTimeLocalValue(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function parseDateTimeLocalValue(value: string): number | null {
  if (!value.trim()) return null
  const ts = new Date(value).getTime()
  return Number.isFinite(ts) ? ts : null
}

function errorText(error: unknown): string {
  if (error instanceof EnrollApiError) return error.message
  if (error instanceof DOMException && error.name === 'AbortError') return '请求超时，请稍后重试'
  return error instanceof Error ? error.message : String(error)
}

function isAuthError(error: unknown): boolean {
  return error instanceof EnrollApiError && (error.status === 401 || error.status === 403)
}

function parseAllowlistText(text: string): { ok: true; ids: string[] } | { ok: false; error: string } {
  const parts = text
    .split(/[\n,，;；]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  const ids: string[] = []
  const seen = new Set<string>()
  for (const raw of parts) {
    if (raw.length > MAX_ENROLL_STUDENT_ID_LENGTH) {
      return { ok: false, error: `允许名单中的学号过长（最多 ${MAX_ENROLL_STUDENT_ID_LENGTH} 个字符）` }
    }
    if (/[\u0000-\u001F\u007F]/.test(raw)) {
      return { ok: false, error: '允许名单不能包含控制字符' }
    }
    if (seen.has(raw)) continue
    seen.add(raw)
    ids.push(raw)
  }
  if (ids.length > MAX_ENROLL_ALLOWLIST) {
    return { ok: false, error: `允许名单最多包含 ${MAX_ENROLL_ALLOWLIST} 个学号` }
  }
  return { ok: true, ids }
}

const ENROLL_ADMIN_TABS = [
  { id: 'enroll-schedule', label: '选课时间', icon: 'pulse' },
  { id: 'enroll-rules', label: '身份校验', icon: 'settings' },
  { id: 'enroll-add', label: '添加课程', icon: 'add' },
  { id: 'enroll-list', label: '课程与名单', icon: 'users' },
  { id: 'enroll-access', label: '权限与审计', icon: 'lock' },
] as const

type EnrollAdminTabId = (typeof ENROLL_ADMIN_TABS)[number]['id']

function tabIdFromHash(hash: string): EnrollAdminTabId | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  if (!raw) return null
  const match = ENROLL_ADMIN_TABS.find((tab) => tab.id === raw)
  return match ? match.id : null
}

function AdminLanding({ invalid }: { invalid?: string }) {
  const dialog = useDialog()
  const [owned, setOwned] = useState<OwnedFeature[]>(() => loadOwnedFeatures('enroll'))
  const [ownedQuery, setOwnedQuery] = useState('')
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [exportPhase, setExportPhase] = useState<'checking' | 'exporting' | null>(null)
  const [exportFormat, setExportFormat] = useState<BulkExportFormat | null>(null)
  const [exportProgress, setExportProgress] = useState<BulkExportProgress | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [codeInput, setCodeInput] = useState(invalid ?? '')
  const [error, setError] = useState<string | null>(
    invalid ? '链接中的选课系统短码格式不正确' : null,
  )
  const [adminCodeInput, setAdminCodeInput] = useState('')
  const [adminTokenInput, setAdminTokenInput] = useState('')
  const [adminError, setAdminError] = useState<string | null>(null)
  const visibleOwned = filterOwnedFeatures(owned, ownedQuery)
  const selectedVisible = getSelectedOwnedFeatures(visibleOwned, selected)
  const exportBusy = exportPhase !== null
  const busy = deleteBusy || exportBusy
  const refreshOwned = (): void => {
    const next = loadOwnedFeatures('enroll')
    setOwned(next)
    setSelected((prev) => new Set([...prev].filter((id) => next.some((item) => item.id === id))))
  }
  const openSystem = (code: string): void => {
    if (busy) return
    assignWithBackend(`/enroll/admin?system=${encodeURIComponent(code)}`)
  }
  const handleOpen = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const code = normalizeShortCode(codeInput)
    if (!code) { setError('请输入有效的 6 位选课系统短码'); return }
    setError(null)
    openSystem(code)
  }
  const handleOpenWithAdminToken = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const code = normalizeShortCode(adminCodeInput)
    const token = adminTokenInput.trim()
    if (!code) { setAdminError('请输入有效的 6 位选课系统短码'); return }
    if (!token || token.length > 128 || /\s/.test(token)) {
      setAdminError('请输入创建者签发的管理员凭证')
      return
    }
    const origin = resolveCredentialOrigin()
    if (!rememberEnrollAdminToken(code, token, origin ?? undefined)) {
      setAdminError('无法在当前浏览器保存管理员凭证（可能处于隐私模式或存储空间不足）')
      return
    }
    setAdminError(null)
    openSystem(code)
  }
  const toggleSelected = (id: string): void => {
    setSelected((prev) => toggleOwnedFeatureSelection(prev, id))
  }
  const toggleAll = (): void => {
    setSelected((prev) => toggleVisibleOwnedFeatureSelection(prev, visibleOwned))
  }
  const deleteSystems = async (items: OwnedFeature[]): Promise<void> => {
    if (busy || items.length === 0) return
    const single = items.length === 1 ? items[0] : null
    const ok = await dialog.confirm({
      title: single ? `删除选课系统「${single.title}」？` : `删除选中的 ${items.length} 个选课系统？`,
      description: single
        ? `短码 ${single.id} 下的课程、已选名单与名额状态将被永久删除，学生端会立即失效且无法恢复。`
        : `短码 ${items.map((item) => item.id).join('、')} 下的课程、已选名单与名额状态将被永久删除，对应学生端会立即失效且无法恢复。`,
      confirmText: single ? '删除选课系统' : `删除 ${items.length} 个`,
      cancelText: '取消',
      danger: true,
    })
    if (!ok) return
    setDeleteBusy(true)
    setNotice(null)
    setError(null)
    const succeeded: string[] = []
    const failed: { id: string; title: string; message: string }[] = []
    let alreadyGone = 0
    for (const item of items) {
      const origin = item.origin ?? resolveCredentialOrigin() ?? undefined
      try {
        await deleteEnrollSystem(item.id, item.token, origin)
        succeeded.push(item.id)
        forgetOwnedFeature('enroll', item.id, origin)
      } catch (err) {
        if (err instanceof EnrollApiError && err.status === 404) {
          alreadyGone += 1
          succeeded.push(item.id)
          forgetOwnedFeature('enroll', item.id, origin)
        } else {
          failed.push({ id: item.id, title: item.title, message: errorText(err) })
        }
      }
    }
    const nextOwned = loadOwnedFeatures('enroll')
    setOwned(nextOwned)
    const succeededSet = new Set(succeeded)
    setSelected((prev) => new Set([...prev].filter((id) => !succeededSet.has(id) && nextOwned.some((item) => item.id === id))))
    if (failed.length > 0) {
      const failText = failed.map((item) => `「${item.title}」（${item.id}）：${item.message}`).join('；')
      setNotice({
        kind: 'error',
        text: succeeded.length > 0
          ? `已删除 ${succeeded.length} 个，另有 ${failed.length} 个删除失败：${failText}`
          : `删除失败：${failText}`,
      })
    } else {
      const goneText = alreadyGone > 0 ? `（其中 ${alreadyGone} 个已不存在，已从列表移除）` : ''
      setNotice({
        kind: 'ok',
        text: single
          ? `已删除选课系统「${single.title}」${goneText}。`
          : `已删除 ${succeeded.length} 个选课系统${goneText}。`,
      })
    }
    setDeleteBusy(false)
  }
  const exportSystems = async (items: OwnedFeature[], format: BulkExportFormat): Promise<void> => {
    if (busy || items.length === 0) return
    const single = items.length === 1 ? items[0]! : null
    const csv = format === 'csv'
    const ok = await dialog.confirm({
      title: csv
        ? (single ? `导出选课系统「${single.title}」并打包为 CSV ZIP？` : `导出选中的 ${items.length} 个选课系统的 CSV ZIP？`)
        : (single ? `导出选课系统「${single.title}」并打包为 ZIP？` : `导出选中的 ${items.length} 个选课系统？`),
      description: csv
        ? (single
          ? '将使用当前浏览器保存的创建者凭证导出该系统的 .csv 扁平明细（每门课每名已选学生一行，不含系统信息、课程汇总等统计工作表），并在浏览器本地打包为含单个文件的 ZIP。'
          : '将依次使用当前浏览器保存的创建者凭证导出每个系统的 .csv 扁平明细（每门课每名已选学生一行，不含系统信息、课程汇总等统计工作表），再在浏览器本地打包为一个 ZIP。某个系统失败不会中断其余系统，但归档可能不完整。')
        : (single
          ? '将使用当前浏览器保存的创建者凭证导出该系统的 .xlsx（包含课程汇总与完整名单），并在浏览器本地打包为含单个文件的 ZIP。'
          : '将依次使用当前浏览器保存的创建者凭证导出每个系统的 .xlsx（包含课程汇总与完整名单），再在浏览器本地打包为一个 ZIP。某个系统失败不会中断其余系统，但归档可能不完整。'),
      confirmText: csv ? '生成 CSV ZIP' : '生成 ZIP',
      cancelText: '取消',
    })
    if (!ok) return
    setExportPhase('checking')
    setExportFormat(format)
    setNotice(null)
    setError(null)
    setExportProgress(null)
    try {
      // 单资源导出对 ≥2000 条已选名单会先确认；批量 XLSX 与 CSV 都逐项预检，不能绕过该提示。
      const large = await findLargeBulkExports('enroll', items, async (item) => {
        const snapshot = await fetchAdminEnrollState(item.id, item.token, undefined, item.origin)
        return snapshot.courses.reduce((sum, course) => sum + course.roster.length, 0)
      }, setExportProgress)
      if (large.length > 0) {
        const largeText = large
          .map((entry) => `「${entry.item.title}」（${entry.item.id}）约 ${entry.count} 条已选名单`)
          .join('；')
        const formatLabel = csv ? 'CSV' : 'XLSX'
        const proceed = await dialog.confirm({
          title: '导出较大的选课结果？',
          description: `以下选课系统达到大规模导出提示：${largeText}。服务端会逐个在内存生成完整 ${formatLabel}，数据较大时可能需要数秒并占用较多内存；生成期间该系统的其他导出会被暂时拒绝。仍要继续导出选中的 ${items.length} 个系统吗？`,
          confirmText: '继续导出',
          cancelText: '取消',
        })
        if (!proceed) return
      }
      setExportPhase('exporting')
      setExportProgress(null)
      const result = csv
        ? await exportOwnedFeaturesCsvZip(
          'enroll',
          items,
          (item) => exportEnrollCsv(item.id, item.token, undefined, item.origin),
          { onProgress: setExportProgress, errorMessage: errorText },
        )
        : await exportOwnedFeaturesZip(
          'enroll',
          items,
          (item) => exportEnrollExcel(item.id, item.token, undefined, item.origin),
          { onProgress: setExportProgress, errorMessage: errorText },
        )
      const failureText = result.failures
        .map((item) => `「${item.title}」（${item.id}）：${item.message}`)
        .join('；')
      if (!result.blob) {
        setNotice({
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
        ? `${result.entries.length} 个选课系统的 CSV 已打包为 ${result.fileName}（${size}）`
        : `${result.entries.length} 个选课系统已打包为 ${result.fileName}（${size}）`
      const csvHint = csv ? '（每个条目为单表扁平 CSV 明细，不含系统信息、课程汇总等统计工作表）' : ''
      setNotice(result.failures.length > 0
        ? { kind: 'error', text: `已导出 ${okText}${csvHint}；另有 ${result.failures.length} 个失败：${failureText}` }
        : { kind: 'ok', text: `已导出 ${okText}${csvHint}。` })
    } catch (err) {
      setNotice({ kind: 'error', text: `导出失败：${errorText(err)}` })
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
  return (
    <ManagementWorkbench kind="enroll">
      <div className="enroll-page enroll-admin-page">
        <ManagementPageHeader
          title="选课系统 · 管理后台"
          description="管理课程与名单，设置选课时间和校验规则。"
          links={[{ href: '/enroll', label: '学生选课页面' }]}
          action={<a className="btn btn-primary" href={withBackendQuery('/?new=enroll')}>＋ 新建选课系统</a>}
        />
        <div className="enroll-main management-grid">
        <section className="lobby-card enroll-admin-list-card management-list">
          <div className="collect-list-head">
            <h2>我创建的选课系统 <span>{owned.length}</span></h2>
            <button type="button" className="btn-ghost" onClick={refreshOwned} disabled={busy}>
              <Icon name="refresh" size={16} />刷新
            </button>
          </div>
          <OwnedFeatureList
            items={visibleOwned}
            itemCount={owned.length}
            itemName="选课系统"
            selectedIds={selected}
            query={ownedQuery}
            busy={busy}
            actions={(
              <>
                <button
                  type="button"
                  className="btn btn-primary enroll-owned-bulk-export"
                  disabled={busy || selectedVisible.length === 0}
                  onClick={() => void exportSystems(selectedVisible, 'xlsx')}
                >
                  {bulkExportLabel('xlsx', `导出所选 ZIP（${selectedVisible.length}）`)}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary enroll-owned-bulk-export"
                  disabled={busy || selectedVisible.length === 0}
                  onClick={() => void exportSystems(selectedVisible, 'csv')}
                >
                  {bulkExportLabel('csv', `导出所选 CSV ZIP（${selectedVisible.length}）`)}
                </button>
                <button
                  type="button"
                  className="btn btn-danger enroll-owned-bulk-delete"
                  disabled={busy || selectedVisible.length === 0}
                  onClick={() => void deleteSystems(selectedVisible)}
                >
                  {deleteBusy ? '正在删除…' : `删除所选（${selectedVisible.length}）`}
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
            rowAction={(item) => (
              <button
                type="button"
                className="btn-ghost enroll-owned-delete"
                disabled={busy}
                onClick={() => void deleteSystems([item])}
                aria-label={`删除选课系统「${item.title}」`}
              >
                删除
              </button>
            )}
            onQueryChange={setOwnedQuery}
            onToggleAll={toggleAll}
            onToggle={toggleSelected}
            onOpen={(item) => openSystem(item.id)}
            emptyMessage="创建后即可管理课程、名单与选课时间。"
            noMatchesMessage="没有匹配的选课系统。"
            metadataText={() => '创建者管理后台'}
          />
          {notice && (
            <p className={`enroll-notice is-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
              {notice.text}
            </p>
          )}
        </section>
        <aside className="management-tools">
          <section className="lobby-card">
            <h2><Icon name="hash" />按短码打开</h2>
            <form className="collect-join-row" onSubmit={handleOpen}>
              <input
                className="input room-input"
                value={codeInput}
                onChange={(event) => { setCodeInput(event.target.value); setError(null) }}
                placeholder="6 位选课系统短码"
                maxLength={8}
                aria-label="选课系统短码"
                autoComplete="off"
              />
              <button type="submit" className="btn btn-primary" disabled={!codeInput.trim() || busy} aria-label="打开选课系统管理后台">打开</button>
            </form>
            {error && <p className="field-error" role="alert">{error}</p>}
            <p className="collect-muted">仅可打开在当前浏览器拥有管理权限的选课系统。</p>
          </section>
          <section className="lobby-card">
            <h2><Icon name="lock" />使用管理员凭证</h2>
            <form className="enroll-admin-token-form" onSubmit={handleOpenWithAdminToken} noValidate>
              <label htmlFor="enroll-landing-admin-code">
                <span>选课系统短码</span>
                <input
                  id="enroll-landing-admin-code"
                  className="input room-input"
                  value={adminCodeInput}
                  onChange={(event) => { setAdminCodeInput(event.target.value); setAdminError(null) }}
                  placeholder="6 位选课系统短码"
                  maxLength={8}
                  autoComplete="off"
                  disabled={busy}
                />
              </label>
              <label htmlFor="enroll-landing-admin-token">
                <span>管理员凭证（由创建者签发）</span>
                <textarea
                  id="enroll-landing-admin-token"
                  className="input enroll-admin-token-input"
                  value={adminTokenInput}
                  onChange={(event) => { setAdminTokenInput(event.target.value); setAdminError(null) }}
                  placeholder="粘贴创建者提供的一次性管理员凭证"
                  rows={2}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
              </label>
              <button type="submit" className="btn btn-secondary" disabled={busy || !adminCodeInput.trim() || !adminTokenInput.trim()}>
                使用管理员凭证打开
              </button>
            </form>
            {adminError && <p className="field-error" role="alert">{adminError}</p>}
            <p className="collect-muted">管理员凭证只显示一次，由创建者分配角色；凭证仅保存在当前浏览器，遗失后需创建者重新签发。</p>
          </section>
          <section className="lobby-card">
            <h2><Icon name="peers" />使用转移码导入管理权限</h2>
            <OwnerTransferRedeemForm
              idPrefix="enroll-landing"
              disabled={busy}
              note="在原设备的选课系统管理后台生成 12 位一次性转移码，输入后即可在本浏览器继续管理该选课系统。"
            />
          </section>
          <ManagementPermissionHelp
            featureName="选课系统"
            sourceLocation="原设备的选课系统管理后台"
            destinationLocation="新设备的选课系统管理后台列表"
            hint="也可在首页「新建房间」中选择「选课系统」直接创建并进入后台；管理凭证丢失不影响学生选课页面继续使用。"
          />
        </aside>
        </div>
        <SiteFooter />
      </div>
    </ManagementWorkbench>
  )
}

function AdminConsole({ systemId }: { systemId: string }) {
  const dialog = useDialog()
  const [credentialOrigin] = useState<string | null>(() => resolveCredentialOrigin())
  const [ownerToken, setOwnerToken] = useState<string | null>(() =>
    getOwnedFeatureToken('enroll', systemId, credentialOrigin ?? undefined) ??
      getEnrollAdminToken(systemId, credentialOrigin ?? undefined))
  const [state, setState] = useState<EnrollAdminState | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadErrorAuth, setLoadErrorAuth] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const requestIdRef = useRef(0)
  const tabListRef = useRef<HTMLDivElement>(null)
  const [activeTab, setActiveTab] = useState<EnrollAdminTabId>(
    () => (typeof window === 'undefined' ? null : tabIdFromHash(window.location.hash)) ?? 'enroll-schedule',
  )
  const selectTab = useCallback((id: EnrollAdminTabId): void => {
    setActiveTab(id)
    if (typeof window === 'undefined' || window.location.hash === `#${id}`) return
    const url = new URL(window.location.href)
    url.hash = id
    window.history.replaceState(window.history.state, '', url.toString())
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onHashChange = (): void => {
      const next = tabIdFromHash(window.location.hash)
      if (next) setActiveTab(next)
    }
    window.addEventListener('hashchange', onHashChange)
    return () => window.removeEventListener('hashchange', onHashChange)
  }, [])

  // 窄屏下标签栏可横向滚动，切换/深链进入时把当前标签带回可视区
  useEffect(() => {
    const list = tabListRef.current
    const active = list?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')
    if (!list || !active) return
    const start = active.offsetLeft
    const end = start + active.offsetWidth
    const padding = 8
    if (start - padding < list.scrollLeft) list.scrollLeft = Math.max(0, start - padding)
    else if (end + padding > list.scrollLeft + list.clientWidth) list.scrollLeft = end + padding - list.clientWidth
  }, [activeTab])

  const handleTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End']
    if (!keys.includes(event.key)) return
    const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    if (tabs.length === 0) return
    const selectedIndex = tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true')
    const base = selectedIndex >= 0 ? selectedIndex : 0
    let nextIndex = base
    if (event.key === 'ArrowLeft') nextIndex = (base - 1 + tabs.length) % tabs.length
    else if (event.key === 'ArrowRight') nextIndex = (base + 1) % tabs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabs.length - 1
    event.preventDefault()
    const next = tabs[nextIndex]!
    const nextId = next.dataset.tabId as EnrollAdminTabId | undefined
    if (nextId) selectTab(nextId)
    next.focus()
  }

  const [newId, setNewId] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [newCapacity, setNewCapacity] = useState('30')
  const [addBusy, setAddBusy] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [phaseBusy, setPhaseBusy] = useState<string | null>(null)
  const [phaseError, setPhaseError] = useState<string | null>(null)
  const [scheduleInput, setScheduleInput] = useState('')
  const [closeScheduleInput, setCloseScheduleInput] = useState('')
  const scheduleDirtyRef = useRef(false)
  const closeScheduleDirtyRef = useRef(false)
  const [patternInput, setPatternInput] = useState(DEFAULT_STUDENT_ID_PATTERN)
  const [studentIdHintInput, setStudentIdHintInput] = useState('')
  const [allowlistInput, setAllowlistInput] = useState('')
  const [patternTestInput, setPatternTestInput] = useState('')
  const [ruleBusy, setRuleBusy] = useState(false)
  const [ruleError, setRuleError] = useState<string | null>(null)
  const [exportBusy, setExportBusy] = useState(false)
  const [archiveBusy, setArchiveBusy] = useState(false)
  const [archiveStage, setArchiveStage] = useState<'xlsx' | 'csv' | 'pack' | null>(null)
  const [confirmDropInput, setConfirmDropInput] = useState(true)
  const [confirmCancelWaitlistInput, setConfirmCancelWaitlistInput] = useState(true)
  const policyDirtyRef = useRef(false)
  const [policyBusy, setPolicyBusy] = useState(false)
  const [policyError, setPolicyError] = useState<string | null>(null)
  const [adminLabelInput, setAdminLabelInput] = useState('')
  const [adminRoleInput, setAdminRoleInput] = useState<EnrollAdminRole>('view')
  const [adminBusy, setAdminBusy] = useState(false)
  const [adminError, setAdminError] = useState<string | null>(null)
  const [issuedAdmin, setIssuedAdmin] = useState<{ admin: EnrollAdminMember; token: string } | null>(null)
  const [copiedAdminToken, setCopiedAdminToken] = useState(false)
  const [revokingAdminId, setRevokingAdminId] = useState<string | null>(null)

  const role: EnrollAdminPermission = state?.role ?? 'owner'
  const isOwner = role === 'owner'
  const canManage = enrollAdminCan(role, 'manage')
  const canDelete = enrollAdminCan(role, 'delete')

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editCapacity, setEditCapacity] = useState('')
  const [courseBusy, setCourseBusy] = useState<string | null>(null)
  const [courseError, setCourseError] = useState<string | null>(null)

  const [importPreview, setImportPreview] = useState<{ fileName: string; result: CourseImportResult } | null>(null)
  const [importBusy, setImportBusy] = useState(false)
  const [importProgress, setImportProgress] = useState<{ done: number; total: number } | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [importNotice, setImportNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [importFailures, setImportFailures] = useState<Array<{ row: number; id: string; title: string; message: string }>>([])
  const importInputRef = useRef<HTMLInputElement>(null)

  const exportJobClient = useMemo(
    () => (ownerToken
      ? createExportJobClient('enroll', systemId, ownerToken, credentialOrigin ?? undefined)
      : null),
    [ownerToken, systemId, credentialOrigin],
  )
  const handleJobDownloaded = useCallback((job: ExportJobView, blob: Blob): void => {
    const fileName = job.filename ?? buildFileName({
      code: systemId, title: state?.system.title ?? systemId, extension: job.format,
    })
    downloadBlob(fileName, blob)
    setNotice({
      kind: 'ok',
      text: job.format === 'csv'
        ? `后台导出完成：已下载 ${fileName}（单表扁平 CSV 名单；不含系统信息/课程汇总等工作表）。`
        : `后台导出完成：已下载 ${fileName}（含系统信息、课程汇总与完整选课名单）。`,
    })
  }, [systemId, state?.system.title])
  const {
    jobs: exportJobList, hasActiveJob, downloadingId, listLoading: exportListLoading,
    listError: exportListError, refreshJobs: refreshExportJobs, startJob, downloadJob,
  } = useExportJobs({
    client: exportJobClient,
    onDownloaded: handleJobDownloaded,
    onAuthError: (message) => { setLoadError(message); setLoadErrorAuth(true) },
    onJobError: (_job, message) => { setNotice({ kind: 'error', text: `后台导出任务失败：${message}` }) },
  })

  // 归档与导出/删除/阶段/规则/课程/导入互斥：任一侧进行中时另一侧都不能启动。
  const archiveBlocked = archiveBusy || exportBusy || deleteBusy || importBusy ||
    phaseBusy !== null || addBusy || ruleBusy || courseBusy !== null || refreshing ||
    hasActiveExportJob(exportJobList)

  const refresh = useCallback(async (): Promise<void> => {
    if (!ownerToken) { setLoading(false); return }
    const requestId = ++requestIdRef.current
    try {
      const next = await fetchAdminEnrollState(systemId, ownerToken, undefined, credentialOrigin ?? undefined)
      if (requestId !== requestIdRef.current) return
      setState(next)
      setLoadError(null)
      setLoadErrorAuth(false)
    } catch (error) {
      if (requestId !== requestIdRef.current) return
      setLoadError(errorText(error))
      setLoadErrorAuth(isAuthError(error))
    } finally {
      if (requestId === requestIdRef.current) setLoading(false)
    }
  }, [systemId, ownerToken, credentialOrigin])

  useEffect(() => {
    void refresh()
    return () => { requestIdRef.current += 1 }
  }, [refresh])

  // 学生端选课/退课、生命周期与规则变更都会通过 /enroll-ws 广播脱敏公开快照（不含名单）；
  // 管理后台收到广播后自动重拉一次创建者鉴权的完整状态（含名单），无需手动刷新。
  // 短防抖合并连续事件（如并发选课、批量操作），避免每个广播都打一次全量请求。
  const liveRefreshTimer = useRef<number | undefined>(undefined)
  const scheduleLiveRefresh = useCallback((): void => {
    if (!ownerToken) return
    window.clearTimeout(liveRefreshTimer.current)
    liveRefreshTimer.current = window.setTimeout(() => { void refresh() }, 120)
  }, [ownerToken, refresh])
  useEnrollEvents(systemId, scheduleLiveRefresh, credentialOrigin)
  useEffect(() => () => window.clearTimeout(liveRefreshTimer.current), [])

  useEffect(() => {
    if (!state) return
    // 自动刷新/学生端事件刷新不得静默覆盖管理员尚未保存的定时输入。
    if (!scheduleDirtyRef.current) {
      setScheduleInput(state.system.phase === 'pending' && state.system.startAt !== null
        ? toDateTimeLocalValue(state.system.startAt)
        : '')
    }
    if (!closeScheduleDirtyRef.current) {
      setCloseScheduleInput(state.system.phase !== 'closed' && state.system.closeAt !== null
        ? toDateTimeLocalValue(state.system.closeAt)
        : '')
    }
  }, [state])

  const currentPattern = state?.system.studentIdPattern ?? ''
  const currentHint = state?.system.studentIdHint ?? ''
  const currentAllowlistText = (state?.allowedStudentIds ?? []).join('\n')
  useEffect(() => {
    if (!currentPattern) return
    setPatternInput(currentPattern)
    setStudentIdHintInput(currentHint)
  }, [currentPattern, currentHint])
  useEffect(() => {
    setAllowlistInput(currentAllowlistText)
  }, [currentAllowlistText])
  useEffect(() => {
    if (!state || policyDirtyRef.current) return
    setConfirmDropInput(state.system.confirmDrop !== false)
    setConfirmCancelWaitlistInput(state.system.confirmCancelWaitlist !== false)
  }, [state])

  const patternValidation = validateStudentIdPattern(patternInput)
  const trimmedPatternInput = patternInput.trim()
  const trimmedHintInput = normalizeStudentIdHint(studentIdHintInput)
  const allowlistParsed = parseAllowlistText(allowlistInput)
  const currentAllowlistKey = allowlistParsed.ok ? allowlistParsed.ids.join('\n') : ''
  const idRule = patternValidation.ok ? new RegExp(`^(?:${patternValidation.value})$`) : null
  const allowlistInvalidId = allowlistParsed.ok && idRule
    ? allowlistParsed.ids.find((id) => !idRule.test(id)) ?? null
    : null
  const allowlistError = !allowlistParsed.ok
    ? allowlistParsed.error
    : allowlistInvalidId !== null
      ? `允许名单中的学号「${allowlistInvalidId}」不符合当前校验规则`
      : null
  const patternTestResult = patternTestInput.trim().length > 0 && patternValidation.ok
    ? testStudentIdPattern(patternValidation.value, patternTestInput)
    : null
  const ruleDirty = !!state && (
    trimmedPatternInput !== state.system.studentIdPattern ||
    (trimmedHintInput ?? '') !== state.system.studentIdHint ||
    !allowlistParsed.ok ||
    currentAllowlistKey !== currentAllowlistText
  )

  const manualRefresh = async (): Promise<void> => {
    if (importBusy || archiveBusy) return
    setRefreshing(true)
    await refresh()
    setRefreshing(false)
  }

  const forgetAccess = (): void => {
    forgetOwnedFeature('enroll', systemId, credentialOrigin ?? undefined)
    forgetEnrollAdminToken(systemId, credentialOrigin ?? undefined)
    setOwnerToken(null)
    setState(null)
    setLoadError(null)
    assignWithBackend('/enroll/admin')
  }

  const handleAddCourse = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (addBusy || importBusy || archiveBusy || !ownerToken || !canManage) return
    const id = newId.trim()
    const title = normalizeEnrollTitle(newTitle)
    const capacity = Number(newCapacity)
    if (!isValidCourseId(id)) { setAddError('课程编号需以小写字母或数字开头，只含小写字母、数字、_、-，最长 32 位'); return }
    if (!title) { setAddError(`课程标题需为 1-${MAX_ENROLL_TITLE_LENGTH} 个字符`); return }
    if (!isValidCapacity(capacity)) { setAddError(`容量需为 1-${MAX_COURSE_CAPACITY} 的整数`); return }
    setAddBusy(true)
    setAddError(null)
    setNotice(null)
    try {
      const course = await addEnrollCourse(
        systemId, ownerToken, { id, title, capacity }, credentialOrigin ?? undefined,
      )
      setNotice({ kind: 'ok', text: `已添加课程「${course.title}」。` })
      setNewId('')
      setNewTitle('')
      setNewCapacity('30')
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setAddError(errorText(error))
    } finally {
      setAddBusy(false)
    }
  }

  const startEdit = (course: EnrollCourseState): void => {
    if (importBusy || archiveBusy || !canManage) return
    setEditingId(course.id)
    setEditTitle(course.title)
    setEditCapacity(String(course.capacity))
    setCourseError(null)
    setNotice(null)
  }

  const handleSaveEdit = async (event: FormEvent<HTMLFormElement>, course: EnrollCourseState): Promise<void> => {
    event.preventDefault()
    if (courseBusy || importBusy || archiveBusy || !ownerToken || !canManage) return
    const title = normalizeEnrollTitle(editTitle)
    const capacity = Number(editCapacity)
    if (!title) { setCourseError(`课程标题需为 1-${MAX_ENROLL_TITLE_LENGTH} 个字符`); return }
    if (!isValidCapacity(capacity)) { setCourseError(`容量需为 1-${MAX_COURSE_CAPACITY} 的整数`); return }
    if (capacity < course.used) { setCourseError(`容量不能小于当前已选人数（${course.used}）`); return }
    setCourseBusy(course.id)
    setCourseError(null)
    setNotice(null)
    try {
      const updated = await updateEnrollCourse(
        systemId, ownerToken, course.id, { title, capacity }, credentialOrigin ?? undefined,
      )
      setNotice({ kind: 'ok', text: `已更新课程「${updated.title}」（容量 ${updated.capacity}）。` })
      setEditingId(null)
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setCourseError(errorText(error))
    } finally {
      setCourseBusy(null)
    }
  }

  const handleRemoveWaiting = async (course: EnrollCourseState, studentId: string) => {
    if (!ownerToken || courseBusy || archiveBusy || importBusy || !canManage || state?.system.phase !== 'open') return
    if (!await dialog.confirm({
      title: '移除候补学生？',
      description: `将学号 ${studentId} 从「${course.title}」的候补队列中移除。若其重新申请，将排在队尾。`,
      confirmText: '确认移除', cancelText: '取消', danger: true,
    })) return
    setCourseBusy(course.id)
    try {
      await removeWaitlistedStudent(
        systemId, ownerToken, course.id, studentId, credentialOrigin ?? undefined,
      )
      setNotice({ kind: 'ok', text: '已移除候补申请。' })
    } catch (error) {
      setNotice({ kind: 'error', text: errorText(error) })
    } finally {
      await refresh()
      setCourseBusy(null)
    }
  }

  const handleRemove = async (course: EnrollCourseState): Promise<void> => {
    if (courseBusy || importBusy || archiveBusy || !ownerToken || !canManage || course.roster.length > 0) return
    const ok = await dialog.confirm({
      title: `移除课程「${course.title}」？`,
      description: '只有无人选课的课程可以移除；移除后课程将从系统中删除。',
      confirmText: '移除',
      cancelText: '取消',
      danger: true,
    })
    if (!ok) return
    setCourseBusy(course.id)
    setCourseError(null)
    setNotice(null)
    try {
      await removeEnrollCourse(systemId, ownerToken, course.id, credentialOrigin ?? undefined)
      setNotice({ kind: 'ok', text: `已移除课程「${course.title}」。` })
      if (editingId === course.id) setEditingId(null)
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setNotice({ kind: 'error', text: errorText(error) })
    } finally {
      setCourseBusy(null)
    }
  }

  const clearImportPreview = (): void => {
    if (importBusy || archiveBusy) return
    setImportPreview(null)
    setImportProgress(null)
    setImportError(null)
    setImportNotice(null)
    setImportFailures([])
  }

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || importBusy || archiveBusy || !state || !canManage) return
    setImportPreview(null)
    setImportProgress(null)
    setImportError(null)
    setImportNotice(null)
    setImportFailures([])
    setImportBusy(true)
    try {
      const result = await readCourseImportFile(file, {
        existingCourseIds: state.courses.map((course) => course.id),
        existingCourseCount: state.courses.length,
        maxCourses: MAX_COURSES,
      })
      setImportPreview({ fileName: file.name, result })
    } catch (error) {
      setImportError(errorText(error))
    } finally {
      setImportBusy(false)
    }
  }

  const handleConfirmImport = async (): Promise<void> => {
    if (importBusy || archiveBusy || !ownerToken || !state || !importPreview || !canManage) return
    const { fileName, result } = importPreview
    if (result.errors.length > 0 || result.courses.length === 0) return

    const existingIds = new Set(state.courses.map((course) => course.id))
    const conflict = result.courses.find((course) => existingIds.has(course.id))
    if (conflict) {
      setImportError(`课程编号「${conflict.id}」已存在于当前选课系统，请刷新后重新选择文件预览。`)
      return
    }
    if (state.courses.length + result.courses.length > MAX_COURSES) {
      setImportError(`导入后课程数量将超过上限 ${MAX_COURSES} 门（当前已有 ${state.courses.length} 门），请刷新后重新选择文件预览。`)
      return
    }

    const count = result.courses.length
    const ok = await dialog.confirm({
      title: `确认导入 ${count} 门课程？`,
      description: `将按顺序把「${fileName}」中通过校验的 ${count} 门课程添加到当前选课系统。导入会逐门调用现有添加课程接口；若中途部分失败，已成功添加的课程会保留。`,
      confirmText: `确认导入 ${count} 门课程`,
      cancelText: '取消',
    })
    if (!ok) return

    setImportBusy(true)
    setImportError(null)
    setImportNotice(null)
    setImportFailures([])
    setImportProgress({ done: 0, total: count })
    const succeeded: EnrollCourseSeed[] = []
    const failed: Array<{ row: number; id: string; title: string; message: string }> = []
    let authFailure = false
    try {
      for (let index = 0; index < count; index++) {
        const course = result.courses[index]!
        const row = result.courseRows[index] ?? 0
        try {
          await addEnrollCourse(systemId, ownerToken, course, credentialOrigin ?? undefined)
          succeeded.push(course)
        } catch (error) {
          if (isAuthError(error)) {
            authFailure = true
            setLoadError(errorText(error))
            setLoadErrorAuth(true)
            for (let rest = index; rest < count; rest++) {
              const pendingCourse = result.courses[rest]!
              failed.push({
                row: result.courseRows[rest] ?? 0,
                id: pendingCourse.id,
                title: pendingCourse.title,
                message: rest === index ? errorText(error) : '管理权限已失效，未尝试导入',
              })
            }
            break
          }
          failed.push({ row, id: course.id, title: course.title, message: errorText(error) })
        }
        setImportProgress({ done: index + 1, total: count })
      }
      await refresh()
    } finally {
      setImportBusy(false)
      setImportProgress(null)
    }

    if (failed.length === 0) {
      setImportPreview(null)
      setImportNotice({ kind: 'ok', text: `已导入 ${succeeded.length} 门课程（来自「${fileName}」）。` })
      return
    }

    setImportFailures(failed)
    const authNote = authFailure ? ' 当前管理权限可能已失效，请按页面提示重新获取管理权限后再继续。' : ''
    if (succeeded.length > 0) {
      setImportPreview(null)
      const succeededIds = succeeded.map((course) => course.id).join('、')
      setImportNotice({
        kind: 'error',
        text: `部分导入成功：已添加 ${succeeded.length} 门课程，${failed.length} 门失败。已成功添加的课程（${succeededIds}）会保留在课程列表中；请按下方失败行修正文件，从文件中删除已成功的课程后重新导入剩余课程，或在课程列表中手动移除已成功课程后再重试原文件。${authNote}`,
      })
    } else {
      if (authFailure) setImportPreview(null)
      setImportNotice({
        kind: 'error',
        text: `导入失败：0 门课程被添加，${failed.length} 门全部失败。${authFailure ? '已停止后续导入。' : '未修改课程列表，可直接重试；或清除预览后修正文件重新选择。'}${authNote}`,
      })
    }
  }

  const handleStartSystem = async (): Promise<void> => {
    if (phaseBusy || archiveBusy || deleteBusy || !ownerToken || !state || !canManage) return
    if (state.system.phase !== 'pending') return
    const ok = await dialog.confirm({
      title: `立即开始选课「${state.system.title}」？`,
      description: state.system.startAt !== null
        ? `开始后学生即可选课或退课；已设置的定时开始会被取消${state.system.closeAt !== null ? '，定时结束保持不变' : ''}。`
        : '开始后学生即可选课或退课。',
      confirmText: '开始选课',
      cancelText: '取消',
    })
    if (!ok) return
    setPhaseBusy('start')
    setPhaseError(null)
    setNotice(null)
    try {
      await startEnrollSystem(systemId, ownerToken, credentialOrigin ?? undefined)
      setNotice({ kind: 'ok', text: '选课已开始，学生现在可以选课或退课。' })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setPhaseError(errorText(error))
    } finally {
      setPhaseBusy(null)
    }
  }

  const handleScheduleStart = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (phaseBusy || archiveBusy || deleteBusy || !ownerToken || !state || !canManage) return
    if (state.system.phase !== 'pending') return
    const startAt = parseDateTimeLocalValue(scheduleInput)
    if (startAt === null) { setPhaseError('请选择有效的定时开始时间'); return }
    if (startAt <= Date.now()) { setPhaseError('定时开始时间必须晚于当前时间'); return }
    if (state.system.closeAt !== null && startAt >= state.system.closeAt) {
      setPhaseError('定时开始时间必须早于定时结束时间'); return
    }
    setPhaseBusy('schedule')
    setPhaseError(null)
    setNotice(null)
    try {
      const system = await scheduleEnrollStart(
        systemId, ownerToken, startAt, credentialOrigin ?? undefined,
      )
      scheduleDirtyRef.current = false
      setNotice({ kind: 'ok', text: `已设置定时开始：${formatDateTime(system.startAt ?? startAt)}（到点自动开放选课）。` })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setPhaseError(errorText(error))
    } finally {
      setPhaseBusy(null)
    }
  }

  const handleCancelSchedule = async (): Promise<void> => {
    if (phaseBusy || archiveBusy || deleteBusy || !ownerToken || !state || !canManage) return
    if (state.system.phase !== 'pending' || state.system.startAt === null) return
    const ok = await dialog.confirm({
      title: '取消定时开始？',
      description: '取消后不会自动开始选课，你仍可手动开始或重新设置定时开始时间。',
      confirmText: '取消定时',
      cancelText: '保留定时',
      danger: true,
    })
    if (!ok) return
    setPhaseBusy('cancel')
    setPhaseError(null)
    setNotice(null)
    try {
      await scheduleEnrollStart(systemId, ownerToken, null, credentialOrigin ?? undefined)
      scheduleDirtyRef.current = false
      setNotice({ kind: 'ok', text: '已取消定时开始。' })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setPhaseError(errorText(error))
    } finally {
      setPhaseBusy(null)
    }
  }

  const handleScheduleClose = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (phaseBusy || archiveBusy || deleteBusy || !ownerToken || !state || !canManage) return
    if (state.system.phase === 'closed') return
    const closeAt = parseDateTimeLocalValue(closeScheduleInput)
    if (closeAt === null) { setPhaseError('请选择有效的定时结束时间'); return }
    if (closeAt <= Date.now()) { setPhaseError('定时结束时间必须晚于当前时间'); return }
    if (state.system.phase === 'pending' && state.system.startAt !== null && closeAt <= state.system.startAt) {
      setPhaseError('定时结束时间必须晚于定时开始时间'); return
    }
    setPhaseBusy('schedule-close')
    setPhaseError(null)
    setNotice(null)
    try {
      const system = await scheduleEnrollClose(
        systemId, ownerToken, closeAt, credentialOrigin ?? undefined,
      )
      closeScheduleDirtyRef.current = false
      setNotice({ kind: 'ok', text: `已设置定时结束：${formatDateTime(system.closeAt ?? closeAt)}（到点自动关闭选课）。` })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setPhaseError(errorText(error))
    } finally {
      setPhaseBusy(null)
    }
  }

  const handleCancelCloseSchedule = async (): Promise<void> => {
    if (phaseBusy || archiveBusy || deleteBusy || !ownerToken || !state || !canManage) return
    if (state.system.phase === 'closed' || state.system.closeAt === null) return
    const ok = await dialog.confirm({
      title: '取消定时结束？',
      description: '取消后选课不会自动关闭，你仍可手动关闭或重新设置定时结束时间。',
      confirmText: '取消定时结束',
      cancelText: '保留定时',
      danger: true,
    })
    if (!ok) return
    setPhaseBusy('cancel-close')
    setPhaseError(null)
    setNotice(null)
    try {
      await scheduleEnrollClose(systemId, ownerToken, null, credentialOrigin ?? undefined)
      closeScheduleDirtyRef.current = false
      setNotice({ kind: 'ok', text: '已取消定时结束。' })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setPhaseError(errorText(error))
    } finally {
      setPhaseBusy(null)
    }
  }

  const handleCloseSystem = async (): Promise<void> => {
    if (phaseBusy || archiveBusy || deleteBusy || !ownerToken || !state || !canManage) return
    if (state.system.phase === 'closed') return
    const pending = state.system.phase === 'pending'
    const ok = await dialog.confirm({
      title: `关闭选课「${state.system.title}」？`,
      description: pending
        ? '当前系统尚未开始。关闭后学生将无法选课或退课，尚未到达的定时开始或定时结束也会被取消；学生端仍可查看课程与个人选课结果，关闭后不能重新开始。'
        : '关闭后学生将无法继续选课或退课，尚未到达的定时结束也会被取消；已选名单与名额结果会保留，学生端仍可查看个人选课结果，关闭后不能重新开始。',
      confirmText: '关闭选课',
      cancelText: '取消',
      danger: true,
    })
    if (!ok) return
    setPhaseBusy('close')
    setPhaseError(null)
    setNotice(null)
    try {
      await closeEnrollSystem(systemId, ownerToken, credentialOrigin ?? undefined)
      setNotice({ kind: 'ok', text: '选课已关闭，学生端现在只能查看课程与个人选课结果。' })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setPhaseError(errorText(error))
    } finally {
      setPhaseBusy(null)
    }
  }

  const handleDeleteSystem = async (): Promise<void> => {
    if (deleteBusy || importBusy || archiveBusy || !ownerToken || !state || !canDelete) return
    const rosterCount = state.courses.reduce((sum, course) => sum + course.roster.length, 0)
    const ok = await dialog.confirm({
      title: `删除选课系统「${state.system.title}」？`,
      description: rosterCount > 0
        ? `系统短码 ${systemId} 下的 ${state.courses.length} 门课程与 ${rosterCount} 条已选名单将被永久删除，学生端会立即失效且无法恢复。`
        : `系统短码 ${systemId} 下的 ${state.courses.length} 门课程和全部名额状态将被永久删除，学生端会立即失效且无法恢复。`,
      confirmText: '删除系统',
      cancelText: '取消',
      danger: true,
    })
    if (!ok) return
    setDeleteBusy(true)
    setLoadError(null)
    setNotice(null)
    try {
      await deleteEnrollSystem(systemId, ownerToken, credentialOrigin ?? undefined)
      forgetOwnedFeature('enroll', systemId, credentialOrigin ?? undefined)
      forgetEnrollAdminToken(systemId, credentialOrigin ?? undefined)
      setOwnerToken(null)
      setState(null)
      assignWithBackend('/enroll/admin')
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setNotice({ kind: 'error', text: `删除失败：${errorText(error)}` })
      setDeleteBusy(false)
    }
  }

  const [copiedLink, setCopiedLink] = useState(false)
  const handleCopyStudentLink = async (): Promise<void> => {
    const url = appShareUrl(`/enroll?system=${encodeURIComponent(systemId)}`)
    const ok = await copyText(url)
    if (ok) {
      setCopiedLink(true)
      window.setTimeout(() => setCopiedLink(false), 2000)
      return
    }
    setNotice({ kind: 'error', text: `复制失败，请手动复制学生选课链接：${url}` })
  }

  const handleSaveRule = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (ruleBusy || archiveBusy || deleteBusy || !ownerToken || !state || !canManage) return
    const validated = validateStudentIdPattern(patternInput)
    if (!validated.ok) { setRuleError(validated.error); return }
    const hint = normalizeStudentIdHint(studentIdHintInput)
    if (hint === null) {
      setRuleError(`学生端提示不能超过 ${MAX_STUDENT_ID_HINT_LENGTH} 个字符`)
      return
    }
    if (!allowlistParsed.ok) { setRuleError(allowlistParsed.error); return }
    if (allowlistInvalidId !== null || !idRule) {
      setRuleError(`允许名单中的学号「${allowlistInvalidId}」不符合当前校验规则`)
      return
    }
    const allowed = new Set(allowlistParsed.ids)
    const removals = state?.system.phase === 'open' ? state.courses.reduce((count, course) =>
      count + (course.waitlist ?? []).filter(id =>
        (allowed.size > 0 && !allowed.has(id)) || !idRule.test(id)).length, 0) : 0
    if (removals && !await dialog.confirm({
      title: '更新候补资格？',
      description: `保存后将移除 ${removals} 条不符合新规则的候补申请，已选名单会保留。`,
      confirmText: '更新规则', cancelText: '取消', danger: true,
    })) return
    setRuleBusy(true)
    setRuleError(null)
    setNotice(null)
    try {
      await setEnrollStudentIdRule(systemId, ownerToken, {
        pattern: validated.value,
        hint,
        allowedStudentIds: allowlistParsed.ids,
      }, credentialOrigin ?? undefined)
      setNotice({
        kind: 'ok',
        text: allowlistParsed.ids.length > 0
          ? `已保存学生标识校验规则与允许名单（${allowlistParsed.ids.length} 个学号），学生端会实时应用新规则。`
          : '已保存学生标识校验规则，未启用允许名单；学生端会实时应用新规则。',
      })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setRuleError(errorText(error))
    } finally {
      setRuleBusy(false)
    }
  }

  const handleSaveConfirmPolicy = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!ownerToken || !state || !canManage || policyBusy) return
    setPolicyBusy(true)
    setPolicyError(null)
    setNotice(null)
    try {
      await setEnrollConfirmPolicy(systemId, ownerToken, {
        confirmDrop: confirmDropInput,
        confirmCancelWaitlist: confirmCancelWaitlistInput,
      }, credentialOrigin ?? undefined)
      policyDirtyRef.current = false
      setNotice({ kind: 'ok', text: '已保存学生端二次确认策略，学生端会实时应用新设置。' })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setPolicyError(errorText(error))
    } finally {
      setPolicyBusy(false)
    }
  }

  const handleCreateAdmin = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (!ownerToken || !isOwner || adminBusy) return
    const label = normalizeEnrollAdminLabel(adminLabelInput)
    if (!label) {
      setAdminError(`管理员名称需为 1-${MAX_ENROLL_ADMIN_LABEL_LENGTH} 个字符，且不能包含控制字符`)
      return
    }
    setAdminBusy(true)
    setAdminError(null)
    setNotice(null)
    setIssuedAdmin(null)
    setCopiedAdminToken(false)
    try {
      const result = await createEnrollAdmin(
        systemId, ownerToken, { label, role: adminRoleInput }, credentialOrigin ?? undefined,
      )
      setIssuedAdmin(result)
      setAdminLabelInput('')
      setNotice({ kind: 'ok', text: `已创建管理员「${result.admin.label}」（${enrollAdminRoleLabel(result.admin.role)}）。请立即保存下方凭证。` })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setAdminError(errorText(error))
    } finally {
      setAdminBusy(false)
    }
  }

  const handleCopyAdminToken = async (): Promise<void> => {
    if (!issuedAdmin) return
    const ok = await copyText(issuedAdmin.token)
    if (ok) {
      setCopiedAdminToken(true)
      window.setTimeout(() => setCopiedAdminToken(false), 2000)
      return
    }
    setNotice({ kind: 'error', text: `复制失败，请手动保存管理员凭证：${issuedAdmin.token}` })
  }

  const handleRevokeAdmin = async (admin: EnrollAdminMember): Promise<void> => {
    if (!ownerToken || !isOwner || revokingAdminId !== null) return
    const ok = await dialog.confirm({
      title: `撤销管理员「${admin.label}」？`,
      description: `该管理员当前角色为「${enrollAdminRoleLabel(admin.role)}」。撤销后其管理员凭证立即失效，无法再打开本选课系统管理后台；该操作不可恢复。`,
      confirmText: '撤销管理员',
      cancelText: '取消',
      danger: true,
    })
    if (!ok) return
    setRevokingAdminId(admin.id)
    setAdminError(null)
    setNotice(null)
    try {
      await revokeEnrollAdmin(systemId, ownerToken, admin.id, credentialOrigin ?? undefined)
      if (issuedAdmin?.admin.id === admin.id) setIssuedAdmin(null)
      setNotice({ kind: 'ok', text: `已撤销管理员「${admin.label}」。` })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setNotice({ kind: 'error', text: `撤销管理员失败：${errorText(error)}` })
    } finally {
      setRevokingAdminId(null)
    }
  }

  const startBackgroundExport = async (format: 'xlsx' | 'csv'): Promise<void> => {
    setExportBusy(true)
    setNotice(null)
    try {
      await startJob(format)
      setNotice({
        kind: 'ok',
        text: format === 'csv'
          ? '已创建 CSV 后台导出任务，正在生成；完成后会自动下载，进度见「后台导出任务」。'
          : '已创建 Excel 后台导出任务，正在生成；完成后会自动下载，进度见「后台导出任务」。',
      })
    } catch (error) {
      if (isExportJobAuthError(error)) {
        setLoadError(errorText(error))
        setLoadErrorAuth(true)
      } else {
        setNotice({ kind: 'error', text: `创建后台导出任务失败：${errorText(error)}` })
      }
    } finally {
      setExportBusy(false)
    }
  }

  const handleExportExcel = async (): Promise<void> => {
    if (exportBusy || archiveBusy || deleteBusy || hasActiveJob || !ownerToken || !state) return
    const rosterCount = state.courses.reduce((sum, course) => sum + course.roster.length, 0)
    if (shouldConfirmLargeExport('enroll', rosterCount)) {
      const ok = await dialog.confirm({
        title: '创建后台导出任务？',
        description: `当前约 ${rosterCount} 条已选名单。将创建 Excel 后台导出任务：服务端按队列分块生成并写入数据目录，进度显示在「后台导出任务」，完成后当前页面会自动下载；任务与文件保留 24 小时，生成期间其他导出会被暂时拒绝。`,
        confirmText: '创建后台任务',
      })
      if (!ok) return
      await startBackgroundExport('xlsx')
      return
    }
    setExportBusy(true)
    setNotice(null)
    try {
      const blob = await exportEnrollExcel(systemId, ownerToken, undefined, credentialOrigin ?? undefined)
      const fileName = buildFileName({ code: systemId, title: state.system.title, extension: 'xlsx' })
      downloadBlob(fileName, blob)
      setNotice({ kind: 'ok', text: `已导出 ${fileName}（含系统信息、课程汇总与完整选课名单）。` })
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setNotice({ kind: 'error', text: `导出 Excel 失败：${errorText(error)}` })
    } finally {
      setExportBusy(false)
    }
  }

  const handleExportCsv = async (): Promise<void> => {
    if (exportBusy || archiveBusy || deleteBusy || hasActiveJob || !ownerToken || !state) return
    const rosterCount = state.courses.reduce((sum, course) => sum + course.roster.length, 0)
    if (shouldConfirmLargeExport('enroll', rosterCount)) {
      const ok = await dialog.confirm({
        title: '创建后台导出任务？',
        description: `当前约 ${rosterCount} 条已选名单。将创建 CSV 后台导出任务：服务端按队列分块生成并写入数据目录，进度显示在「后台导出任务」，完成后当前页面会自动下载；任务与文件保留 24 小时，生成期间其他导出会被暂时拒绝。`,
        confirmText: '创建后台任务',
      })
      if (!ok) return
      await startBackgroundExport('csv')
      return
    }
    setExportBusy(true)
    setNotice(null)
    try {
      const blob = await exportEnrollCsv(systemId, ownerToken, undefined, credentialOrigin ?? undefined)
      const fileName = buildFileName({ code: systemId, title: state.system.title, extension: 'csv' })
      downloadBlob(fileName, blob)
      setNotice({ kind: 'ok', text: `已导出 ${fileName}（单表扁平 CSV 名单；不含系统信息/课程汇总等工作表）。` })
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setNotice({ kind: 'error', text: `导出 CSV 失败：${errorText(error)}` })
    } finally {
      setExportBusy(false)
    }
  }

  const handleArchive = async (): Promise<void> => {
    if (archiveBlocked || !ownerToken || !state || state.system.phase !== 'closed') return
    const rosterCount = state.courses.reduce((sum, course) => sum + course.roster.length, 0)
    if (shouldConfirmLargeExport('enroll', rosterCount)) {
      const ok = await dialog.confirm({
        title: '归档较大的选课结果？',
        description: `当前约 ${rosterCount} 条已选名单。将依次使用当前浏览器保存的创建者凭证导出完整 Excel 工作簿与扁平 CSV 名单，再在浏览器本地打包为含 manifest.json 的全量结束快照 ZIP；数据较大时可能需要数秒并占用较多内存，生成期间该系统的其他导出会被暂时拒绝。`,
        confirmText: '继续归档',
        cancelText: '取消',
      })
      if (!ok) return
    }
    setArchiveBusy(true)
    setArchiveStage('xlsx')
    setNotice(null)
    try {
      // 服务端导出互斥（同一系统同一时刻只允许一个导出），因此严格顺序调用，不能并发。
      const xlsx = await exportEnrollExcel(systemId, ownerToken, undefined, credentialOrigin ?? undefined)
      setArchiveStage('csv')
      const csv = await exportEnrollCsv(systemId, ownerToken, undefined, credentialOrigin ?? undefined)
      setArchiveStage('pack')
      const archive = await buildEnrollArchive(state, { xlsx, csv })
      downloadBlob(archive.fileName, archive.blob)
      const size = archive.blob.size < 1048576
        ? `${(archive.blob.size / 1024).toFixed(1)} KB`
        : `${(archive.blob.size / 1048576).toFixed(2)} MB`
      setNotice({
        kind: 'ok',
        text: `已生成结束归档 ${archive.fileName}（${size}；含完整 Excel 工作簿、扁平 CSV 名单与不含学号的 manifest.json）。`,
      })
    } catch (error) {
      if (isAuthError(error)) {
        setLoadError(errorText(error))
        setLoadErrorAuth(true)
        setNotice({ kind: 'error', text: '生成结束归档失败：创建者管理权限已失效，请重新确认管理权限后再试。' })
      } else {
        setNotice({ kind: 'error', text: `生成结束归档失败：${errorText(error)}` })
      }
    } finally {
      setArchiveBusy(false)
      setArchiveStage(null)
    }
  }

  const archiveStageText = archiveStage === 'xlsx'
    ? '正在生成结束归档 1 / 3：导出完整 Excel 工作簿…'
    : archiveStage === 'csv'
      ? '正在生成结束归档 2 / 3：导出扁平 CSV 名单…'
      : archiveStage === 'pack'
        ? '正在生成结束归档 3 / 3：本地打包 ZIP 与 manifest.json…'
        : '正在生成结束归档…'

  const policyDirty = !!state && (
    confirmDropInput !== (state.system.confirmDrop !== false) ||
    confirmCancelWaitlistInput !== (state.system.confirmCancelWaitlist !== false)
  )

  const studentLink = `/enroll?system=${encodeURIComponent(systemId)}`

  if (!ownerToken) {
    return (
      <ManagementWorkbench kind="enroll">
        <div className="enroll-page enroll-admin-page">
          <ManagementPageHeader
            title="选课系统管理后台"
            description="需要创建者或管理员凭证，用于查看与管理课程、名单和选课时间。"
            links={[{ href: '/enroll/admin', label: '管理后台列表' }]}
          />
          <div className="enroll-main">
            <section className="lobby-card enroll-admin-denied" role="alert">
              <h2>需要管理权限</h2>
              <p>当前浏览器没有选课系统 {systemId} 的管理权限，无法打开管理后台或查看完整名单。</p>
              <p className="collect-muted">
                如果你要选课，请打开学生选课页面。创建者凭证仅在创建时保存到当前浏览器，管理员凭证由创建者签发且只显示一次；
                可在管理后台列表粘贴管理员凭证，或由原设备生成一次性转移码导入创建者权限。
              </p>
              <div className="collect-state-actions">
                <a className="btn btn-primary" href={withBackendQuery(studentLink)}>打开学生选课页面</a>
                <a className="btn btn-ghost" href={withBackendQuery('/enroll/admin')}>返回管理后台</a>
              </div>
            </section>
          </div>
          <SiteFooter />
        </div>
      </ManagementWorkbench>
    )
  }

  if (loadError && !state) {
    return (
      <ManagementWorkbench kind="enroll">
        <div className="enroll-page enroll-admin-page">
          <ManagementPageHeader
            title="选课系统管理后台"
            description={loadErrorAuth ? '管理权限已失效或系统已不存在。' : '无法读取管理数据。'}
            links={[{ href: '/enroll/admin', label: '管理后台列表' }]}
          />
          <div className="enroll-main">
            <section className="enroll-empty" role="alert">
              <p>{loadErrorAuth ? '管理权限已失效或该系统已被删除，无法打开管理后台。' : `读取管理数据失败：${loadError}`}</p>
              <div className="collect-state-actions">
                <button type="button" className="btn-primary" onClick={() => void manualRefresh()}>重试</button>
                {loadErrorAuth && (
                  <button type="button" className="btn-secondary" onClick={forgetAccess}>移除当前浏览器的管理权限并返回</button>
                )}
              </div>
            </section>
          </div>
          <SiteFooter />
        </div>
      </ManagementWorkbench>
    )
  }

  if (!state) {
    return (
      <ManagementWorkbench kind="enroll">
        <div className="enroll-page enroll-admin-page">
          <ManagementPageHeader
            title="选课系统管理后台"
            description="正在加载管理数据。"
            links={[{ href: '/enroll/admin', label: '管理后台列表' }]}
          />
          <div className="enroll-main">
            <p className="enroll-empty" role="status">
              {loading ? '正在加载管理数据…' : '暂无管理数据'}
            </p>
          </div>
          <SiteFooter />
        </div>
      </ManagementWorkbench>
    )
  }

  return (
    <ManagementWorkbench kind="enroll">
      <div className="enroll-page enroll-admin-page">
        <ManagementPageHeader
          title={state.system.title}
          description={<>管理后台（{enrollAdminRoleLabel(role)}） · 短码 <strong>{systemId}</strong>。完整名单仅管理后台可见，学生端不会看到他人信息。</>}
          links={[
            { href: '/enroll/admin', label: '管理后台列表' },
            { href: studentLink, label: '学生选课页面', target: '_blank' },
          ]}
        />

        <div className="enroll-main">
        {notice && (
          <p className={`enroll-notice is-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
            {notice.text}
          </p>
        )}
        {loadError && (
          <p className="enroll-notice is-error" role="alert">
            刷新失败：{loadError}。当前显示最近一次成功获取的数据。
            {loadErrorAuth && (
              <button type="button" className="btn-ghost" onClick={forgetAccess}>移除当前浏览器的管理权限</button>
            )}
          </p>
        )}
        {!canManage && (
          <p className="enroll-notice is-info" role="status">
            当前凭证为「{enrollAdminRoleLabel(role)}」权限：可查看后台数据、导出与审计记录，不能修改课程、规则、名单或选课时间。
          </p>
        )}
        <section className="enroll-intro">
          <div className="enroll-intro-head">
            <div className="enroll-admin-actions">
              <button type="button" className="btn-ghost" onClick={() => void manualRefresh()} disabled={refreshing || importBusy || archiveBusy}>
                <Icon name="refresh" size={16} />{refreshing ? '刷新中…' : '刷新管理数据'}
              </button>
              <button type="button" className="btn btn-primary" onClick={() => void handleCopyStudentLink()}>
                <Icon name={copiedLink ? 'check' : 'upRight'} size={16} />
                {copiedLink ? '已复制学生链接' : '复制学生选课链接'}
              </button>
              <button type="button" className="btn-secondary" onClick={() => void handleExportExcel()} disabled={exportBusy || deleteBusy || archiveBusy || hasActiveJob}>
                {exportBusy ? '正在导出…' : '导出 Excel'}
              </button>
              <button type="button" className="btn-secondary" onClick={() => void handleExportCsv()} disabled={exportBusy || deleteBusy || archiveBusy || hasActiveJob}>
                导出 CSV
              </button>
              {state.system.phase === 'closed' && (
                <button
                  type="button"
                  className="btn btn-primary enroll-archive-button"
                  onClick={() => void handleArchive()}
                  disabled={archiveBlocked}
                  title="打包完整 Excel 工作簿、扁平 CSV 名单与 manifest.json（不含学号）"
                >
                  {archiveBusy ? '正在归档…' : '一键归档 ZIP'}
                </button>
              )}
              {canDelete && (
                <button type="button" className="btn btn-danger" onClick={() => void handleDeleteSystem()} disabled={deleteBusy || exportBusy || importBusy || archiveBusy || hasActiveJob}>
                  {deleteBusy ? '正在删除…' : '删除选课系统'}
                </button>
              )}
            </div>
          </div>
          {archiveBusy && (
            <p className="collect-muted" role="status">{archiveStageText}</p>
          )}
          <p className="enroll-hint">
            当前身份：{enrollAdminRoleLabel(role)}。邀请学生选课时，请复制学生选课链接。
          </p>
        </section>

        <ExportJobPanel
          jobs={exportJobList}
          downloadingId={downloadingId}
          listLoading={exportListLoading}
          listError={exportListError}
          onRefresh={() => { void refreshExportJobs() }}
          retryHint="可重新点击上方导出按钮"
          onDownload={(job) => { void downloadJob(job) }}
        />

        <div ref={tabListRef} className="enroll-sections" role="tablist" aria-label="选课管理分区" onKeyDown={handleTabListKeyDown}>
          {ENROLL_ADMIN_TABS.map((tab) => {
            const isActive = activeTab === tab.id
            return (
              <button
                key={tab.id}
                id={`enroll-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-controls={tab.id}
                tabIndex={isActive ? 0 : -1}
                data-tab-id={tab.id}
                className={`enroll-tab${isActive ? ' is-active' : ''}`}
                onClick={() => selectTab(tab.id)}
              >
                <Icon name={tab.icon} size={16} />{tab.label}
              </button>
            )
          })}
        </div>

        <section
          id="enroll-schedule"
          className="lobby-card enroll-lifecycle-card enroll-tab-panel"
          role="tabpanel"
          aria-labelledby="enroll-tab-enroll-schedule"
          hidden={activeTab !== 'enroll-schedule'}
        >
          <div className="enroll-lifecycle-head">
            <div>
              <h2>选课进行状态</h2>
              <p className="enroll-hint">
                {state.system.phase === 'pending'
                  ? `${state.system.startAt !== null
                      ? `已设置定时开始：${formatDateTime(state.system.startAt)}。开始前学生可查看可选课程，但不能选课或退课。`
                      : '尚未开始。学生可查看可选课程，但不能选课或退课；可手动立即开始或设置定时开始。'}${state.system.closeAt !== null ? ` 已设置定时结束：${formatDateTime(state.system.closeAt)}，到点后自动关闭选课。` : ''}`
                  : state.system.phase === 'open'
                    ? `选课进行中${state.system.startedAt !== null ? `（开始于 ${formatDateTime(state.system.startedAt)}）` : ''}，学生可以选课或退课。${state.system.closeAt !== null ? `已设置定时结束：${formatDateTime(state.system.closeAt)}，到点后自动关闭选课。` : ''}`
                    : `选课已结束${state.system.startedAt !== null ? `（开始于 ${formatDateTime(state.system.startedAt)}）` : ''}${state.system.closedAt !== null ? `，关闭于 ${formatDateTime(state.system.closedAt)}` : ''}。学生端保留课程与个人选课结果，不能再选课或退课。`}
              </p>
            </div>
            <span className={`enroll-phase-badge is-${state.system.phase}`}>{enrollPhaseText(state.system.phase)}</span>
          </div>
          {state.system.phase === 'pending' && (
            <>
              <div className="enroll-lifecycle-actions">
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => void handleStartSystem()}
                  disabled={!!phaseBusy || archiveBusy || deleteBusy || !canManage}
                >
                  {phaseBusy === 'start' ? '正在开始…' : '手动开始选课'}
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => void handleCloseSystem()}
                  disabled={!!phaseBusy || archiveBusy || deleteBusy || !canManage}
                >
                  {phaseBusy === 'close' ? '正在关闭…' : '关闭选课'}
                </button>
              </div>
              <form className="enroll-schedule-form" onSubmit={(event) => void handleScheduleStart(event)} noValidate>
                <label htmlFor="admin-schedule-start-at">
                  <span>定时开始时间</span>
                  <input
                    id="admin-schedule-start-at"
                    className="input"
                    type="datetime-local"
                    value={scheduleInput}
                    onChange={(event) => { scheduleDirtyRef.current = true; setScheduleInput(event.target.value); setPhaseError(null) }}
                    disabled={!!phaseBusy || archiveBusy || deleteBusy || !canManage}
                  />
                </label>
                <button
                  type="submit"
                  className="btn-secondary"
                  disabled={!!phaseBusy || archiveBusy || deleteBusy || !canManage || !scheduleInput.trim()}
                >
                  {phaseBusy === 'schedule' ? '正在保存…' : state.system.startAt !== null ? '更新定时开始' : '保存定时开始'}
                </button>
                {state.system.startAt !== null && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => void handleCancelSchedule()}
                    disabled={!!phaseBusy || archiveBusy || deleteBusy || !canManage}
                  >
                    {phaseBusy === 'cancel' ? '正在取消…' : '取消定时'}
                  </button>
                )}
              </form>
            </>
          )}
          {state.system.phase === 'open' && (
            <div className="enroll-lifecycle-actions">
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleCloseSystem()}
                disabled={!!phaseBusy || archiveBusy || deleteBusy || !canManage}
              >
                {phaseBusy === 'close' ? '正在关闭…' : '关闭选课'}
              </button>
            </div>
          )}
          {(state.system.phase === 'pending' || state.system.phase === 'open') && (
            <form className="enroll-schedule-form" onSubmit={(event) => void handleScheduleClose(event)} noValidate>
              <label htmlFor="admin-schedule-close-at">
                <span>
                  定时结束时间{state.system.closeAt !== null ? `（当前：${formatDateTime(state.system.closeAt)}）` : ''}
                </span>
                <input
                  id="admin-schedule-close-at"
                  className="input"
                  type="datetime-local"
                  value={closeScheduleInput}
                  onChange={(event) => { closeScheduleDirtyRef.current = true; setCloseScheduleInput(event.target.value); setPhaseError(null) }}
                  disabled={!!phaseBusy || archiveBusy || deleteBusy || !canManage}
                />
              </label>
              <button
                type="submit"
                className="btn-secondary"
                disabled={!!phaseBusy || archiveBusy || deleteBusy || !canManage || !closeScheduleInput.trim()}
              >
                {phaseBusy === 'schedule-close' ? '正在保存…' : state.system.closeAt !== null ? '更新定时结束' : '保存定时结束'}
              </button>
              {state.system.closeAt !== null && (
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => void handleCancelCloseSchedule()}
                  disabled={!!phaseBusy || archiveBusy || deleteBusy || !canManage}
                >
                  {phaseBusy === 'cancel-close' ? '正在取消…' : '取消定时结束'}
                </button>
              )}
            </form>
          )}
          {phaseError && <p className="field-error" role="alert">{phaseError}</p>}
          {state.system.phase === 'closed' && (
            <p className="enroll-hint">
              选课已结束：可点击顶部「一键归档 ZIP」下载全量结束快照（完整 Excel 工作簿 + 扁平 CSV 名单 + 不含学号的 manifest.json）。
            </p>
          )}
        </section>

        <section
          id="enroll-rules"
          className="lobby-card enroll-rule-card enroll-tab-panel"
          role="tabpanel"
          aria-labelledby="enroll-tab-enroll-rules"
          hidden={activeTab !== 'enroll-rules'}
        >
          <div className="enroll-lifecycle-head">
            <div>
              <h2>学生标识校验规则（可视化配置）</h2>
              <p className="enroll-hint">
                学生验证身份时，学号 / 学生标识必须完整匹配下面的规则。
                修改规则会保留已选学生，但可能移除不符合条件的候补申请。允许名单只校验报名资格，不能证明填写者本人身份。
              </p>
            </div>
            <span className="enroll-rule-badge">当前规则 <code>{state.system.studentIdPattern}</code></span>
          </div>
          <div className="enroll-rule-presets" role="group" aria-label="常用规则预设">
            {STUDENT_ID_PATTERN_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`btn-ghost enroll-rule-preset${trimmedPatternInput === preset.pattern ? ' is-active' : ''}`}
                aria-pressed={trimmedPatternInput === preset.pattern}
                title={`示例：${preset.example}`}
                onClick={() => {
                  setPatternInput(preset.pattern)
                  setRuleError(null)
                }}
                disabled={ruleBusy || archiveBusy || deleteBusy || !canManage}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <form className="enroll-rule-form" onSubmit={(event) => void handleSaveRule(event)} noValidate>
            <label htmlFor="admin-student-id-pattern">
              <span>正则表达式（整串匹配，无需自行添加 ^ $）</span>
              <input
                id="admin-student-id-pattern"
                className="input enroll-rule-code"
                value={patternInput}
                onChange={(event) => { setPatternInput(event.target.value); setRuleError(null) }}
                maxLength={MAX_STUDENT_ID_PATTERN_LENGTH}
                autoComplete="off"
                spellCheck={false}
                disabled={ruleBusy || archiveBusy || deleteBusy || !canManage}
                aria-invalid={!patternValidation.ok && patternInput.length > 0 ? 'true' : 'false'}
                aria-describedby="admin-student-id-pattern-status"
              />
            </label>
            <p id="admin-student-id-pattern-status" className={`enroll-rule-status${patternValidation.ok ? ' is-ok' : ' is-error'}`} role="status">
              {patternValidation.ok
                ? '规则格式正确'
                : patternValidation.error}
            </p>
            <label htmlFor="admin-student-id-hint">
              <span>学生端提示（可选，最多 {MAX_STUDENT_ID_HINT_LENGTH} 字）</span>
              <input
                id="admin-student-id-hint"
                className="input"
                value={studentIdHintInput}
                onChange={(event) => { setStudentIdHintInput(event.target.value); setRuleError(null) }}
                maxLength={MAX_STUDENT_ID_HINT_LENGTH}
                placeholder="例如：请输入 10 位学号"
                disabled={ruleBusy || archiveBusy || deleteBusy || !canManage}
                aria-invalid={trimmedHintInput === null ? 'true' : 'false'}
              />
            </label>
            <RosterImport key={patternInput} disabled={ruleBusy || archiveBusy || deleteBusy || !canManage || !patternValidation.ok}
              pattern={patternInput} onApply={text => { setAllowlistInput(text); setRuleError(null) }} />
            <label htmlFor="admin-student-id-allowlist" className="enroll-rule-allowlist-field">
              <span>允许名单（可选，每行或逗号分隔，最多 {MAX_ENROLL_ALLOWLIST} 个；留空表示不启用）</span>
              <textarea
                id="admin-student-id-allowlist"
                className="input enroll-rule-allowlist"
                rows={4}
                value={allowlistInput}
                onChange={(event) => { setAllowlistInput(event.target.value); setRuleError(null) }}
                placeholder={'2026001\n2026002'}
                autoComplete="off"
                spellCheck={false}
                disabled={ruleBusy || archiveBusy || deleteBusy || !canManage}
                aria-invalid={allowlistError !== null ? 'true' : 'false'}
              />
            </label>
            <p className={`enroll-rule-status${allowlistError ? ' is-error' : ''}`} role="status">
              {allowlistError ?? (allowlistParsed.ok && allowlistParsed.ids.length > 0
                ? `名单包含 ${allowlistParsed.ids.length} 个学号；启用后只有名单内学号能通过身份验证，名单不会出现在学生端或公开接口中。`
                : '未填写允许名单时，任何符合校验规则的学号都能识别身份；正式课堂建议导入班级名单并接入真实身份认证。')}
            </p>
            <label htmlFor="admin-student-id-test">
              <span>测试输入（实时检查是否匹配当前规则）</span>
              <input
                id="admin-student-id-test"
                className="input"
                value={patternTestInput}
                onChange={(event) => setPatternTestInput(event.target.value)}
                maxLength={64}
                placeholder="输入示例学号查看是否匹配"
                autoComplete="off"
                spellCheck={false}
                disabled={ruleBusy || archiveBusy || deleteBusy || !canManage}
                aria-invalid={patternTestResult === false ? 'true' : 'false'}
              />
            </label>
            <div className="enroll-rule-test" role="status" aria-live="polite">
              {patternTestInput.trim().length === 0
                ? '输入示例学号即可测试当前规则'
                : !patternValidation.ok
                  ? '请先修正规则表达式'
                  : patternTestResult
                    ? '✓ 匹配当前规则'
                    : '✗ 不匹配当前规则'}
            </div>
            <div className="enroll-rule-actions">
              <button
                type="submit"
                className="btn-primary"
                disabled={ruleBusy || archiveBusy || deleteBusy || !canManage || !patternValidation.ok || !ruleDirty || trimmedHintInput === null || !allowlistParsed.ok || allowlistInvalidId !== null}
              >
                {ruleBusy ? '正在保存…' : '保存校验规则'}
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => { setPatternInput(DEFAULT_STUDENT_ID_PATTERN); setRuleError(null) }}
                disabled={ruleBusy || archiveBusy || deleteBusy || !canManage || (trimmedPatternInput === DEFAULT_STUDENT_ID_PATTERN && state.system.studentIdPattern === DEFAULT_STUDENT_ID_PATTERN)}
              >
                恢复默认规则
              </button>
            </div>
          </form>
          {(ruleError || trimmedHintInput === null) && (
            <p className="field-error" role="alert">
              {ruleError ?? `学生端提示不能超过 ${MAX_STUDENT_ID_HINT_LENGTH} 个字符`}
            </p>
          )}
          <hr className="enroll-rule-divider" />
          <div className="enroll-confirm-policy">
            <div className="enroll-lifecycle-head">
              <div>
                <h3>学生端操作确认策略</h3>
                <p className="enroll-hint">
                  控制学生在选课页面退课或退出候补时是否需要弹出二次确认。关闭后点击按钮会直接提交对应操作；已选名额与候补排名规则不变。
                </p>
              </div>
            </div>
            <form className="enroll-confirm-policy-form" onSubmit={(event) => void handleSaveConfirmPolicy(event)}>
              <label className="enroll-confirm-policy-option" htmlFor="admin-confirm-drop">
                <input
                  id="admin-confirm-drop"
                  type="checkbox"
                  checked={confirmDropInput}
                  onChange={(event) => {
                    const next = event.target.checked
                    policyDirtyRef.current = next !== (state.system.confirmDrop !== false) ||
                      confirmCancelWaitlistInput !== (state.system.confirmCancelWaitlist !== false)
                    setConfirmDropInput(next)
                    setPolicyError(null)
                  }}
                  disabled={policyBusy || archiveBusy || deleteBusy || !canManage}
                />
                <span>
                  <strong>退课前二次确认</strong>
                  <small>关闭后学生点击「退课」立即退课，不再弹出确认框。</small>
                </span>
              </label>
              <label className="enroll-confirm-policy-option" htmlFor="admin-confirm-cancel-waitlist">
                <input
                  id="admin-confirm-cancel-waitlist"
                  type="checkbox"
                  checked={confirmCancelWaitlistInput}
                  onChange={(event) => {
                    const next = event.target.checked
                    policyDirtyRef.current = confirmDropInput !== (state.system.confirmDrop !== false) ||
                      next !== (state.system.confirmCancelWaitlist !== false)
                    setConfirmCancelWaitlistInput(next)
                    setPolicyError(null)
                  }}
                  disabled={policyBusy || archiveBusy || deleteBusy || !canManage}
                />
                <span>
                  <strong>退出候补前二次确认</strong>
                  <small>关闭后学生点击「退出候补」立即退出，不再弹出确认框。</small>
                </span>
              </label>
              <div className="enroll-rule-actions">
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={policyBusy || archiveBusy || deleteBusy || !canManage || !policyDirty}
                >
                  {policyBusy ? '正在保存…' : '保存确认策略'}
                </button>
              </div>
            </form>
            {policyError && <p className="field-error" role="alert">{policyError}</p>}
          </div>
        </section>

        <div
          id="enroll-add"
          className="enroll-tab-panel enroll-tab-panel-add"
          role="tabpanel"
          aria-labelledby="enroll-tab-enroll-add"
          hidden={activeTab !== 'enroll-add'}
        >
        <section className="lobby-card enroll-admin-add-card">
          <h2>添加课程</h2>
          {!canManage && (
            <p className="enroll-hint" role="status">当前凭证为「{enrollAdminRoleLabel(role)}」权限，不能添加或导入课程。</p>
          )}
          <form className="enroll-admin-add-form" onSubmit={(event) => void handleAddCourse(event)} noValidate>
            <label htmlFor="admin-new-course-id">
              <span>课程编号</span>
              <input id="admin-new-course-id" className="input" value={newId}
                onChange={(event) => { setNewId(event.target.value); setAddError(null) }}
                placeholder="例如 cs101" maxLength={32} autoComplete="off" spellCheck={false} disabled={addBusy || importBusy || archiveBusy || !canManage} />
            </label>
            <label htmlFor="admin-new-course-title">
              <span>标题</span>
              <input id="admin-new-course-title" className="input" value={newTitle}
                onChange={(event) => { setNewTitle(event.target.value); setAddError(null) }}
                placeholder="例如 分布式系统" maxLength={MAX_ENROLL_TITLE_LENGTH} disabled={addBusy || importBusy || archiveBusy || !canManage} />
            </label>
            <label htmlFor="admin-new-course-capacity">
              <span>容量</span>
              <input id="admin-new-course-capacity" className="input" type="number" min={1}
                max={MAX_COURSE_CAPACITY} value={newCapacity}
                onChange={(event) => { setNewCapacity(event.target.value); setAddError(null) }}
                disabled={addBusy || importBusy || archiveBusy || !canManage} />
            </label>
            <button type="submit" className="btn-primary" disabled={addBusy || importBusy || archiveBusy || !canManage}>
              {addBusy ? '正在添加…' : '添加课程'}
            </button>
          </form>
          {addError && <p className="field-error" role="alert">{addError}</p>}
        </section>

        <section className="lobby-card enroll-admin-add-card" aria-label="批量导入课程（CSV/Excel）">
          <h2>批量导入课程（CSV/Excel）</h2>
          <p className="enroll-hint">
            从本地选择 .csv 或 .xlsx 文件批量添加课程：文件只在当前浏览器本地读取与校验，不会上传服务器；
            确认后才会逐门调用现有添加课程接口写入当前选课系统（CSV 最大 1 MB，Excel 最大 5 MB，.xlsx 仅读取第一个工作表）。
          </p>
          <p className="enroll-hint">
            首行为表头，需包含三列：课程编号（课程编号 / 课程ID / id；小写字母或数字开头，仅含小写字母、数字、_、-，最长 32 位）；
            课程标题（课程标题 / 课程名称 / title；1-{MAX_ENROLL_TITLE_LENGTH} 个字符）；
            容量（容量 / capacity；1-{MAX_COURSE_CAPACITY} 的整数）。示例表头：<code>课程编号,课程标题,容量</code>。
            空白行自动跳过，CSV 请使用 UTF-8 编码；仅允许以上三列，未知列或重复列会被拒绝；任一数据行有错误、课程编号重复或超出系统课程数量上限（最多 {MAX_COURSES} 门）时会阻止导入，请修正文件后重新选择。
          </p>
          <div className="enroll-admin-actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => importInputRef.current?.click()}
              disabled={importBusy || archiveBusy || !canManage}
            >
              {importBusy && !importProgress ? '正在解析文件…' : '选择 CSV/Excel 文件'}
            </button>
            <input
              ref={importInputRef}
              type="file"
              accept=".csv,.xlsx"
              hidden
              disabled={importBusy || archiveBusy || !canManage}
              aria-label="选择课程导入文件（CSV 或 Excel）"
              onChange={(event) => { void handleImportFile(event) }}
            />
            {importPreview && (
              <button type="button" className="btn-ghost" onClick={clearImportPreview} disabled={importBusy || archiveBusy || !canManage}>
                清除预览
              </button>
            )}
          </div>
          {importError && <p className="field-error" role="alert">{importError}</p>}
          {importNotice && (
            <p className={`enroll-notice is-${importNotice.kind}`} role={importNotice.kind === 'error' ? 'alert' : 'status'}>
              {importNotice.text}
            </p>
          )}
          {importFailures.length > 0 && (
            <ul role="alert" className="enroll-import-errors">
              {importFailures.map((failure) => (
                <li key={`${failure.row}-${failure.id}`}>
                  第 {failure.row} 行「{failure.id}」{failure.title}：{failure.message}
                </li>
              ))}
            </ul>
          )}
          {importPreview && (
            <div role="region" aria-label="导入预览" className="enroll-import-preview">
              <p className="collect-muted" role="status">
                文件「{importPreview.fileName}」：读取到 {importPreview.result.rawRowCount} 行数据，
                校验通过 {importPreview.result.courses.length} 门
                {importPreview.result.errors.length > 0 ? `，发现 ${importPreview.result.errors.length} 处错误` : ''}。
              </p>
              {importPreview.result.errors.length > 0 && (
                <>
                  <p className="field-error" role="alert">
                    存在错误时不会开始导入，请修改文件后重新选择。
                  </p>
                  <ul role="alert" className="enroll-import-errors">
                    {importPreview.result.errors.map((error, index) => (
                      <li key={`${error.row}-${index}`}>
                        {error.row > 0 ? `第 ${error.row} 行：` : ''}{error.message}
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {importPreview.result.courses.length > 0 && (
                <>
                  <p className="enroll-hint">
                    {importPreview.result.errors.length > 0
                      ? '校验通过的课程（需先修正错误并重新选择文件才会导入）：'
                      : '待导入课程预览：'}
                  </p>
                  <div className="enroll-import-courses">
                    <ul className="enroll-import-list">
                      {importPreview.result.courses.map((course, index) => (
                        <li key={course.id}>
                          第 {importPreview.result.courseRows[index] ?? '—'} 行：
                          <code>{course.id}</code> · {course.title} · 容量 {course.capacity}
                        </li>
                      ))}
                    </ul>
                  </div>
                </>
              )}
              {importPreview.result.errors.length === 0 && importPreview.result.courses.length > 0 && (
                <div className="enroll-admin-actions">
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => void handleConfirmImport()}
                    disabled={importBusy || archiveBusy || !canManage}
                  >
                    {importBusy && importProgress
                      ? `正在导入 ${importProgress.done}/${importProgress.total}…`
                      : `确认导入 ${importPreview.result.courses.length} 门课程`}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
        </div>

        <section
          id="enroll-list"
          className="enroll-admin-courses enroll-tab-panel"
          role="tabpanel"
          aria-labelledby="enroll-tab-enroll-list"
          hidden={activeTab !== 'enroll-list'}
        >
          {state.courses.length === 0 ? (
            <p className="enroll-empty">还没有课程，请先在「添加课程」标签页添加第一门课程。</p>
          ) : (
            state.courses.map((course) => {
              const editing = editingId === course.id
              const busy = courseBusy === course.id
              const controlsDisabled = busy || importBusy || archiveBusy || !canManage
              const percent = course.capacity > 0
                ? Math.min(100, Math.round((course.used / course.capacity) * 100))
                : 0
              return (
                <article key={course.id} className={`enroll-card enroll-admin-course${busy ? ' is-pending' : ''}`}>
                  <header className="enroll-card-head">
                    <div>
                      <h2>{course.title}</h2>
                      <span className="enroll-course-id">课程编号：{course.id}</span>
                    </div>
                  </header>

                  <div className="enroll-metrics">
                    <span className="enroll-metric">
                      已选 <strong>{course.used}</strong>
                      <span className="enroll-metric-sep">/</span>
                      {course.capacity}
                    </span>
                    <span className={`enroll-metric is-remaining${course.remaining === 0 ? ' is-zero' : ''}`}>
                      剩余 <strong>{course.remaining}</strong>
                    </span>
                  </div>
                  <div
                    className="enroll-progress"
                    role="progressbar"
                    aria-label={`${course.title} 名额使用情况`}
                    aria-valuemin={0}
                    aria-valuemax={course.capacity}
                    aria-valuenow={course.used}
                  >
                    <span style={{ width: `${percent}%` }} />
                  </div>

                  <div className="enroll-roster">
                    <h3>完整名单（仅管理后台可见）</h3>
                    {course.roster.length === 0 ? (
                      <p className="enroll-roster-empty">暂无已选学生</p>
                    ) : (
                      <ol className="enroll-roster-list">
                        {course.roster.map((studentId, index) => (
                          <li key={studentId}>
                            <span className="enroll-seat">{index + 1}</span>
                            <span className="enroll-student">{studentId}</span>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>

                  {!!course.waitlist?.length && (
                    <div className="enroll-roster enroll-waitlist">
                      <h3>{state.system.phase === 'closed' ? '结束时未递补' : '候补顺序'} · {course.waitlist.length} 人</h3>
                      {state.system.phase === 'open' && <p className="enroll-hint">退课或扩容时，系统按以下顺序自动递补。</p>}
                      <ol className="enroll-roster-list">
                        {course.waitlist.map((id, index) => (
                          <li key={id}>
                            <span className="enroll-seat">{index + 1}</span>
                            <span className="enroll-student">{id}</span>
                            {state.system.phase === 'open' && <button className="btn-ghost" type="button"
                              disabled={controlsDisabled || !!courseBusy || deleteBusy || ruleBusy || !!phaseBusy}
                              aria-label={`移除候补 ${id}`} onClick={() => void handleRemoveWaiting(course, id)}>移除</button>}
                          </li>
                        ))}
                      </ol>
                    </div>
                  )}

                  {editing && (
                    <form className="enroll-admin-edit-form" onSubmit={(event) => void handleSaveEdit(event, course)} noValidate>
                      <label htmlFor={`admin-edit-title-${course.id}`}>
                        <span>课程标题</span>
                        <input id={`admin-edit-title-${course.id}`} className="input" value={editTitle}
                          onChange={(event) => { setEditTitle(event.target.value); setCourseError(null) }}
                          maxLength={MAX_ENROLL_TITLE_LENGTH} disabled={controlsDisabled} />
                      </label>
                      <label htmlFor={`admin-edit-capacity-${course.id}`}>
                        <span>容量</span>
                        <input id={`admin-edit-capacity-${course.id}`} className="input" type="number"
                          min={Math.max(1, course.used)} max={MAX_COURSE_CAPACITY} value={editCapacity}
                          onChange={(event) => { setEditCapacity(event.target.value); setCourseError(null) }}
                          disabled={controlsDisabled} />
                      </label>
                      <button type="submit" className="btn-primary" disabled={controlsDisabled}>
                        {busy ? '保存中…' : '保存修改'}
                      </button>
                      <button type="button" className="btn-ghost" onClick={() => { setEditingId(null); setCourseError(null) }}
                        disabled={controlsDisabled}>
                        取消
                      </button>
                    </form>
                  )}
                  {editing && courseError && <p className="field-error" role="alert">{courseError}</p>}

                  <footer className="enroll-card-actions">
                    <button type="button" className="btn-secondary" onClick={() => startEdit(course)} disabled={controlsDisabled}>
                      编辑标题/容量
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => void handleRemove(course)}
                      disabled={controlsDisabled || course.roster.length > 0}
                      title={course.roster.length > 0 ? '已有学生选课，不能移除课程' : undefined}
                    >
                      移除课程
                    </button>
                    {course.roster.length > 0 && (
                      <span className="enroll-pending">已有学生选课，需先由学生退课或保留课程</span>
                    )}
                  </footer>
                </article>
              )
            })
          )}
        </section>

        <div
          className="enroll-access enroll-tab-panel"
          id="enroll-access"
          role="tabpanel"
          aria-labelledby="enroll-tab-enroll-access"
          hidden={activeTab !== 'enroll-access'}
        >
          {isOwner && (
            <section className="lobby-card enroll-admins-card" aria-labelledby="enroll-admins-heading">
              <div className="enroll-lifecycle-head">
                <div>
                  <h2 id="enroll-admins-heading"><Icon name="users" />管理员与角色</h2>
                  <p className="enroll-hint">
                    创建者可按角色签发管理员凭证：仅查看可查看后台、导出与审计；可管理还可管理课程、规则、时间与候补；可删除还可删除整个选课系统。
                    管理员不能管理其他管理员或生成转移码。每个凭证只显示一次，最多 {MAX_ENROLL_ADMINS} 个；如需调整角色，请撤销后重新签发。
                  </p>
                </div>
              </div>
              {issuedAdmin && (
                <div className="enroll-issued-admin" role="status" aria-live="polite">
                  <strong>管理员「{issuedAdmin.admin.label}」的凭证（{enrollAdminRoleLabel(issuedAdmin.admin.role)}）</strong>
                  <p className="enroll-hint">请立即复制并交给本人。关闭或刷新页面后将无法再次查看该凭证；遗失后只能撤销并重新签发。</p>
                  <div className="enroll-issued-admin-row">
                    <code className="enroll-admin-token-value">{issuedAdmin.token}</code>
                    <button type="button" className="btn-secondary" onClick={() => void handleCopyAdminToken()}>
                      {copiedAdminToken ? '已复制凭证' : '复制凭证'}
                    </button>
                  </div>
                </div>
              )}
              <form className="enroll-admin-create-form" onSubmit={(event) => void handleCreateAdmin(event)} noValidate>
                <label htmlFor="admin-new-label">
                  <span>管理员名称</span>
                  <input
                    id="admin-new-label"
                    className="input"
                    value={adminLabelInput}
                    onChange={(event) => { setAdminLabelInput(event.target.value); setAdminError(null) }}
                    placeholder="例如 助教小王"
                    maxLength={MAX_ENROLL_ADMIN_LABEL_LENGTH}
                    autoComplete="off"
                    disabled={adminBusy}
                  />
                </label>
                <label htmlFor="admin-new-role">
                  <span>角色</span>
                  <select
                    id="admin-new-role"
                    className="input"
                    value={adminRoleInput}
                    onChange={(event) => { setAdminRoleInput(event.target.value as EnrollAdminRole); setAdminError(null) }}
                    disabled={adminBusy}
                  >
                    <option value="view">仅查看</option>
                    <option value="manage">可管理</option>
                    <option value="delete">可删除</option>
                  </select>
                </label>
                <button type="submit" className="btn-primary" disabled={adminBusy || !adminLabelInput.trim()}>
                  {adminBusy ? '正在签发…' : '签发管理员凭证'}
                </button>
              </form>
              {adminError && <p className="field-error" role="alert">{adminError}</p>}
              <div className="enroll-admin-members">
                <h3>已创建管理员（{(state.admins ?? []).length} / {MAX_ENROLL_ADMINS}）</h3>
                {(state.admins ?? []).length === 0 ? (
                  <p className="collect-muted">还没有管理员。创建者之外的人需要使用上方签发的凭证进入管理后台。</p>
                ) : (
                  <ul className="enroll-admin-member-list">
                    {(state.admins ?? []).map((admin) => (
                      <li key={admin.id} className="enroll-admin-member">
                        <div>
                          <strong>{admin.label}</strong>
                          <span className="enroll-role-badge">{enrollAdminRoleLabel(admin.role)}</span>
                          <span className="collect-muted">创建于 {formatDateTime(admin.createdAt)}</span>
                        </div>
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={() => void handleRevokeAdmin(admin)}
                          disabled={revokingAdminId !== null}
                          aria-label={`撤销管理员「${admin.label}」`}
                        >
                          {revokingAdminId === admin.id ? '正在撤销…' : '撤销'}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </section>
          )}
          {isOwner && (
            <OwnerTransferGenerator
              kind="enroll"
              id={systemId}
              ownerToken={ownerToken}
              origin={credentialOrigin}
              buttonLabel="转移管理权限"
              onAuthError={(message) => { setLoadError(message); setLoadErrorAuth(true) }}
            />
          )}
          <AuditPanel
            title="操作审计"
            description="当前选课系统的最近 200 条操作记录（配置变更、开始/关闭、课程、导出等），时间倒序；为保护隐私，管理后台视图不显示请求来源 IP 地址。"
            className="lobby-card"
            kindFilter={false}
            load={(signal) => fetchEnrollAudit(
              systemId, ownerToken, { limit: 200 }, signal, credentialOrigin ?? undefined,
            )}
            onAuthError={(message) => {
              setLoadError(message)
              setLoadErrorAuth(true)
            }}
            emptyText="暂无该选课系统的操作审计记录。"
          />
        </div>
        </div>
        <SiteFooter />
      </div>
    </ManagementWorkbench>
  )
}

function readSystemParam(): string | null {
  try {
    const raw = new URLSearchParams(window.location.search).get('system')
    return raw === null ? null : raw
  } catch {
    return null
  }
}

/** 独立创建者管理后台路由：/enroll/admin 或 /enroll/admin?system=CODE */
export function EnrollAdminPage() {
  const rawSystem = readSystemParam()
  const systemId = rawSystem ? normalizeShortCode(rawSystem) : null
  if (!rawSystem) return <AdminLanding />
  if (!systemId) return <AdminLanding invalid={rawSystem} />
  return <AdminConsole systemId={systemId} />
}
