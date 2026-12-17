import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { normalizeShortCode } from '@colanwrite/shared'
import {
  DEFAULT_STUDENT_ID_PATTERN, MAX_COURSE_CAPACITY, MAX_ENROLL_TITLE_LENGTH,
  MAX_STUDENT_ID_HINT_LENGTH, MAX_STUDENT_ID_PATTERN_LENGTH, STUDENT_ID_PATTERN_PRESETS,
  enrollPhaseText, isValidCapacity, isValidCourseId, normalizeEnrollTitle, normalizeStudentIdHint,
  testStudentIdPattern, validateStudentIdPattern,
  type EnrollAdminState, type EnrollCourseState,
} from '@colanwrite/shared/enroll'
import {
  forgetOwnedFeature, getOwnedFeatureToken, loadOwnedFeatures, type OwnedFeature,
} from '@colanwrite/shared/ownedFeatures'
import {
  addEnrollCourse, closeEnrollSystem, deleteEnrollSystem, EnrollApiError,
  exportEnrollExcel, fetchAdminEnrollState, removeEnrollCourse, scheduleEnrollStart,
  setEnrollStudentIdRule, startEnrollSystem, updateEnrollCourse,
} from '../../api/enroll.ts'
import { BrandMark } from '../BrandMark.tsx'
import { SiteFooter } from '../SiteFooter.tsx'
import { useDialog } from '../Dialog.tsx'
import { buildFileName, downloadBlob } from '../export/download.ts'

function formatCreatedAt(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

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

function AdminLanding({ invalid }: { invalid?: string }) {
  const dialog = useDialog()
  const [owned, setOwned] = useState<OwnedFeature[]>(() => loadOwnedFeatures('enroll'))
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const [codeInput, setCodeInput] = useState(invalid ?? '')
  const [error, setError] = useState<string | null>(
    invalid ? '链接中的选课系统短码格式不正确' : null,
  )
  const refreshOwned = (): void => {
    const next = loadOwnedFeatures('enroll')
    setOwned(next)
    setSelected((prev) => new Set([...prev].filter((id) => next.some((item) => item.id === id))))
  }
  const openSystem = (code: string): void => {
    if (deleteBusy) return
    window.location.assign(`/enroll/admin?system=${encodeURIComponent(code)}`)
  }
  const handleOpen = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const code = normalizeShortCode(codeInput)
    if (!code) { setError('请输入有效的 6 位选课系统短码'); return }
    setError(null)
    openSystem(code)
  }
  const toggleSelected = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const allSelected = owned.length > 0 && owned.every((item) => selected.has(item.id))
  const toggleAll = (): void => {
    setSelected(allSelected ? new Set() : new Set(owned.map((item) => item.id)))
  }
  const deleteSystems = async (items: OwnedFeature[]): Promise<void> => {
    if (deleteBusy || items.length === 0) return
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
      try {
        await deleteEnrollSystem(item.id, item.token)
        succeeded.push(item.id)
        forgetOwnedFeature('enroll', item.id)
      } catch (err) {
        if (err instanceof EnrollApiError && err.status === 404) {
          alreadyGone += 1
          succeeded.push(item.id)
          forgetOwnedFeature('enroll', item.id)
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
  return (
    <div className="enroll-page enroll-admin-page">
      <header className="enroll-header">
        <a className="enroll-brand" href="/"><BrandMark size={26} /><span>coLANwrite</span></a>
        <nav className="enroll-nav" aria-label="页面导航">
          <a href="/enroll">学生选课页面</a>
          <a href="/">返回大厅</a>
        </nav>
      </header>
      <main className="enroll-main">
        <section className="enroll-intro">
          <div className="enroll-intro-head">
            <div>
              <h1>选课系统 · 管理后台</h1>
              <p>
                管理后台仅供创建者进入，可管理课程、查看完整名单并安排选课时间；
                学生端只显示名额与本人状态。
              </p>
            </div>
          </div>
          <p className="enroll-hint">
            管理权限只保存在当前浏览器；换设备或清除浏览器数据后将无法进入管理后台。
            可在首页「新建房间」中选择「选课系统」直接创建并进入后台。
          </p>
        </section>

        <section className="lobby-card enroll-admin-list-card">
          <h2>我创建的选课系统</h2>
          {owned.length === 0 ? (
            <p className="collect-muted">当前浏览器还没有你创建的选课系统，请先到首页「新建房间」创建一个。</p>
          ) : (
            <>
              <div className="enroll-owned-toolbar">
                <label>
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={toggleAll}
                    disabled={deleteBusy}
                    aria-label="全选选课系统"
                  />
                  全选
                </label>
                <span className="enroll-owned-count">已选 {selected.size} / {owned.length}</span>
                <button
                  type="button"
                  className="btn btn-danger enroll-owned-bulk-delete"
                  disabled={deleteBusy || selected.size === 0}
                  onClick={() => void deleteSystems(owned.filter((item) => selected.has(item.id)))}
                >
                  {deleteBusy ? '正在删除…' : `删除所选（${selected.size}）`}
                </button>
              </div>
              <ul className="collect-form-list">
                {owned.map((item) => (
                  <li key={item.id} className="enroll-owned-row">
                    <input
                      type="checkbox"
                      checked={selected.has(item.id)}
                      onChange={() => toggleSelected(item.id)}
                      disabled={deleteBusy}
                      aria-label={`选择选课系统「${item.title}」`}
                    />
                    <button
                      type="button"
                      className="collect-form-item"
                      onClick={() => openSystem(item.id)}
                      disabled={deleteBusy}
                    >
                      <span className="collect-form-item-title">{item.title}</span>
                      <span className="collect-form-item-meta">
                        短码 {item.id} · 创建于 {formatCreatedAt(item.createdAt)} · 创建者管理后台
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn-ghost enroll-owned-delete"
                      disabled={deleteBusy}
                      onClick={() => void deleteSystems([item])}
                      aria-label={`删除选课系统「${item.title}」`}
                    >
                      删除
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {notice && (
            <p className={`enroll-notice is-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
              {notice.text}
            </p>
          )}
          <div className="collect-list-head">
            <span>按短码打开（需在当前浏览器创建过）</span>
            <button type="button" className="btn-ghost" onClick={refreshOwned} disabled={deleteBusy}>
              刷新
            </button>
          </div>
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
            <button type="submit" className="btn-primary" disabled={!codeInput.trim() || deleteBusy}>打开管理后台</button>
          </form>
          {error && <p className="field-error" role="alert">{error}</p>}
        </section>
      </main>
      <SiteFooter />
    </div>
  )
}

function AdminConsole({ systemId }: { systemId: string }) {
  const dialog = useDialog()
  const [ownerToken, setOwnerToken] = useState<string | null>(() => getOwnedFeatureToken('enroll', systemId))
  const [state, setState] = useState<EnrollAdminState | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadErrorAuth, setLoadErrorAuth] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const requestIdRef = useRef(0)

  const [newId, setNewId] = useState('')
  const [newTitle, setNewTitle] = useState('')
  const [newCapacity, setNewCapacity] = useState('30')
  const [addBusy, setAddBusy] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [phaseBusy, setPhaseBusy] = useState<string | null>(null)
  const [phaseError, setPhaseError] = useState<string | null>(null)
  const [scheduleInput, setScheduleInput] = useState('')
  const [patternInput, setPatternInput] = useState(DEFAULT_STUDENT_ID_PATTERN)
  const [studentIdHintInput, setStudentIdHintInput] = useState('')
  const [patternTestInput, setPatternTestInput] = useState('')
  const [ruleBusy, setRuleBusy] = useState(false)
  const [ruleError, setRuleError] = useState<string | null>(null)
  const [exportBusy, setExportBusy] = useState(false)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editCapacity, setEditCapacity] = useState('')
  const [courseBusy, setCourseBusy] = useState<string | null>(null)
  const [courseError, setCourseError] = useState<string | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    if (!ownerToken) { setLoading(false); return }
    const requestId = ++requestIdRef.current
    try {
      const next = await fetchAdminEnrollState(systemId, ownerToken)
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
  }, [systemId, ownerToken])

  useEffect(() => {
    void refresh()
    return () => { requestIdRef.current += 1 }
  }, [refresh])

  useEffect(() => {
    if (!state) return
    setScheduleInput(state.system.phase === 'pending' && state.system.startAt !== null
      ? toDateTimeLocalValue(state.system.startAt)
      : '')
  }, [state])

  const currentPattern = state?.system.studentIdPattern ?? ''
  const currentHint = state?.system.studentIdHint ?? ''
  useEffect(() => {
    setPatternInput(currentPattern)
    setStudentIdHintInput(currentHint)
  }, [currentPattern, currentHint])

  const patternValidation = validateStudentIdPattern(patternInput)
  const trimmedPatternInput = patternInput.trim()
  const trimmedHintInput = normalizeStudentIdHint(studentIdHintInput)
  const patternTestResult = patternTestInput.trim().length > 0 && patternValidation.ok
    ? testStudentIdPattern(patternValidation.value, patternTestInput)
    : null
  const ruleDirty = !!state && (
    trimmedPatternInput !== state.system.studentIdPattern ||
    (trimmedHintInput ?? '') !== state.system.studentIdHint
  )

  const manualRefresh = async (): Promise<void> => {
    setRefreshing(true)
    await refresh()
    setRefreshing(false)
  }

  const forgetAccess = (): void => {
    forgetOwnedFeature('enroll', systemId)
    setOwnerToken(null)
    setState(null)
    setLoadError(null)
    window.location.assign('/enroll/admin')
  }

  const handleAddCourse = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (addBusy || !ownerToken) return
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
      const course = await addEnrollCourse(systemId, ownerToken, { id, title, capacity })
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
    setEditingId(course.id)
    setEditTitle(course.title)
    setEditCapacity(String(course.capacity))
    setCourseError(null)
    setNotice(null)
  }

  const handleSaveEdit = async (event: FormEvent<HTMLFormElement>, course: EnrollCourseState): Promise<void> => {
    event.preventDefault()
    if (courseBusy || !ownerToken) return
    const title = normalizeEnrollTitle(editTitle)
    const capacity = Number(editCapacity)
    if (!title) { setCourseError(`课程标题需为 1-${MAX_ENROLL_TITLE_LENGTH} 个字符`); return }
    if (!isValidCapacity(capacity)) { setCourseError(`容量需为 1-${MAX_COURSE_CAPACITY} 的整数`); return }
    if (capacity < course.used) { setCourseError(`容量不能小于当前已选人数（${course.used}）`); return }
    setCourseBusy(course.id)
    setCourseError(null)
    setNotice(null)
    try {
      const updated = await updateEnrollCourse(systemId, ownerToken, course.id, { title, capacity })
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

  const handleRemove = async (course: EnrollCourseState): Promise<void> => {
    if (courseBusy || !ownerToken || course.roster.length > 0) return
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
      await removeEnrollCourse(systemId, ownerToken, course.id)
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

  const handleStartSystem = async (): Promise<void> => {
    if (phaseBusy || deleteBusy || !ownerToken || !state || state.system.phase !== 'pending') return
    const ok = await dialog.confirm({
      title: `立即开始选课「${state.system.title}」？`,
      description: state.system.startAt !== null
        ? '开始后学生即可选课或退课；已设置的定时开始会被取消。'
        : '开始后学生即可选课或退课。',
      confirmText: '开始选课',
      cancelText: '取消',
    })
    if (!ok) return
    setPhaseBusy('start')
    setPhaseError(null)
    setNotice(null)
    try {
      await startEnrollSystem(systemId, ownerToken)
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
    if (phaseBusy || deleteBusy || !ownerToken || !state || state.system.phase !== 'pending') return
    const startAt = parseDateTimeLocalValue(scheduleInput)
    if (startAt === null) { setPhaseError('请选择有效的定时开始时间'); return }
    if (startAt <= Date.now()) { setPhaseError('定时开始时间必须晚于当前时间'); return }
    setPhaseBusy('schedule')
    setPhaseError(null)
    setNotice(null)
    try {
      const system = await scheduleEnrollStart(systemId, ownerToken, startAt)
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
    if (phaseBusy || deleteBusy || !ownerToken || !state) return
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
      await scheduleEnrollStart(systemId, ownerToken, null)
      setNotice({ kind: 'ok', text: '已取消定时开始。' })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setPhaseError(errorText(error))
    } finally {
      setPhaseBusy(null)
    }
  }

  const handleCloseSystem = async (): Promise<void> => {
    if (phaseBusy || deleteBusy || !ownerToken || !state || state.system.phase === 'closed') return
    const pending = state.system.phase === 'pending'
    const ok = await dialog.confirm({
      title: `关闭选课「${state.system.title}」？`,
      description: pending
        ? '当前系统尚未开始。关闭后学生将无法选课或退课，尚未到达的定时开始也会被取消；学生端仍可查看课程与个人选课结果，关闭后不能重新开始。'
        : '关闭后学生将无法继续选课或退课，已选名单与名额结果会保留；学生端仍可查看个人选课结果，关闭后不能重新开始。',
      confirmText: '关闭选课',
      cancelText: '取消',
      danger: true,
    })
    if (!ok) return
    setPhaseBusy('close')
    setPhaseError(null)
    setNotice(null)
    try {
      await closeEnrollSystem(systemId, ownerToken)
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
    if (deleteBusy || !ownerToken || !state) return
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
      await deleteEnrollSystem(systemId, ownerToken)
      forgetOwnedFeature('enroll', systemId)
      setOwnerToken(null)
      setState(null)
      window.location.assign('/enroll/admin')
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setNotice({ kind: 'error', text: `删除失败：${errorText(error)}` })
      setDeleteBusy(false)
    }
  }

  const [copiedLink, setCopiedLink] = useState(false)
  const handleCopyStudentLink = async (): Promise<void> => {
    const url = `${window.location.origin}/enroll?system=${encodeURIComponent(systemId)}`
    try {
      await navigator.clipboard.writeText(url)
      setCopiedLink(true)
      window.setTimeout(() => setCopiedLink(false), 2000)
    } catch {
      setNotice({ kind: 'error', text: `复制失败，请手动复制学生选课链接：${url}` })
    }
  }

  const handleSaveRule = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (ruleBusy || deleteBusy || !ownerToken || !state) return
    const validated = validateStudentIdPattern(patternInput)
    if (!validated.ok) { setRuleError(validated.error); return }
    const hint = normalizeStudentIdHint(studentIdHintInput)
    if (hint === null) {
      setRuleError(`学生端提示不能超过 ${MAX_STUDENT_ID_HINT_LENGTH} 个字符`)
      return
    }
    setRuleBusy(true)
    setRuleError(null)
    setNotice(null)
    try {
      await setEnrollStudentIdRule(systemId, ownerToken, { pattern: validated.value, hint })
      setNotice({ kind: 'ok', text: '已保存学生标识校验规则，学生端会实时应用新规则。' })
      await refresh()
    } catch (error) {
      if (isAuthError(error)) { setLoadError(errorText(error)); setLoadErrorAuth(true) }
      else setRuleError(errorText(error))
    } finally {
      setRuleBusy(false)
    }
  }

  const handleExportExcel = async (): Promise<void> => {
    if (exportBusy || deleteBusy || !ownerToken || !state) return
    setExportBusy(true)
    setNotice(null)
    try {
      const blob = await exportEnrollExcel(systemId, ownerToken)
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

  const studentLink = `/enroll?system=${encodeURIComponent(systemId)}`

  if (!ownerToken) {
    return (
      <div className="enroll-page enroll-admin-page">
        <header className="enroll-header">
          <a className="enroll-brand" href="/"><BrandMark size={26} /><span>coLANwrite</span></a>
          <nav className="enroll-nav" aria-label="页面导航">
            <a href="/enroll/admin">管理后台列表</a>
            <a href={studentLink}>学生选课页面</a>
            <a href="/">返回大厅</a>
          </nav>
        </header>
        <main className="enroll-main">
          <section className="enroll-intro">
            <div className="enroll-intro-head">
              <div>
                <h1>选课系统管理后台</h1>
                <p>仅创建者可进入，用于管理课程、名单与选课时间。</p>
              </div>
            </div>
          </section>
          <section className="lobby-card enroll-admin-denied" role="alert">
            <h2>仅创建者可见</h2>
            <p>当前浏览器没有选课系统 {systemId} 的管理权限，无法打开管理后台或查看完整名单。</p>
            <p className="collect-muted">
              如果你要选课，请打开学生选课页面。管理权限仅在创建时保存到当前浏览器。
            </p>
            <div className="collect-state-actions">
              <a className="btn btn-primary" href={`${studentLink}`}>打开学生选课页面</a>
              <a className="btn btn-ghost" href="/enroll/admin">返回管理后台</a>
            </div>
          </section>
        </main>
        <SiteFooter />
      </div>
    )
  }

  if (loadError && !state) {
    return (
      <div className="enroll-page enroll-admin-page">
        <header className="enroll-header">
          <a className="enroll-brand" href="/"><BrandMark size={26} /><span>coLANwrite</span></a>
          <nav className="enroll-nav" aria-label="页面导航">
            <a href="/enroll/admin">管理后台列表</a>
            <a href="/">返回大厅</a>
          </nav>
        </header>
        <main className="enroll-main">
          <section className="enroll-empty" role="alert">
            <p>{loadErrorAuth ? '管理权限已失效或该系统已被删除，无法打开管理后台。' : `读取管理数据失败：${loadError}`}</p>
            <div className="collect-state-actions">
              <button type="button" className="btn-primary" onClick={() => void manualRefresh()}>重试</button>
              {loadErrorAuth && (
                <button type="button" className="btn-secondary" onClick={forgetAccess}>移除当前浏览器的管理权限并返回</button>
              )}
            </div>
          </section>
        </main>
        <SiteFooter />
      </div>
    )
  }

  if (!state) {
    return (
      <div className="enroll-page enroll-admin-page">
        <header className="enroll-header">
          <a className="enroll-brand" href="/"><BrandMark size={26} /><span>coLANwrite</span></a>
          <nav className="enroll-nav" aria-label="页面导航">
            <a href="/enroll/admin">管理后台列表</a>
            <a href="/">返回大厅</a>
          </nav>
        </header>
        <main className="enroll-main">
          <p className="enroll-empty" role="status">
            {loading ? '正在加载管理数据…' : '暂无管理数据'}
          </p>
        </main>
        <SiteFooter />
      </div>
    )
  }

  return (
    <div className="enroll-page enroll-admin-page">
      <header className="enroll-header">
        <a className="enroll-brand" href="/"><BrandMark size={26} /><span>coLANwrite</span></a>
        <nav className="enroll-nav" aria-label="页面导航">
          <a href="/enroll/admin">管理后台</a>
          <a href={studentLink} target="_blank" rel="noreferrer">学生选课页面</a>
          <a href="/">返回大厅</a>
        </nav>
      </header>

      <main className="enroll-main">
        <section className="enroll-intro">
          <div className="enroll-intro-head">
            <div>
              <h1>{state.system.title}</h1>
              <p>
                管理后台 · 短码 <strong>{systemId}</strong>。
                完整名单仅创建者可见，学生端不会看到他人信息。
              </p>
            </div>
            <div className="enroll-admin-actions">
              <button type="button" className="btn-ghost" onClick={() => void manualRefresh()} disabled={refreshing}>
                {refreshing ? '刷新中…' : '刷新管理数据'}
              </button>
              <button type="button" className="btn-ghost" onClick={() => void handleCopyStudentLink()}>
                {copiedLink ? '已复制学生链接' : '复制学生选课链接'}
              </button>
              <button type="button" className="btn-secondary" onClick={() => void handleExportExcel()} disabled={exportBusy || deleteBusy}>
                {exportBusy ? '正在导出…' : '导出 Excel'}
              </button>
              <button type="button" className="btn btn-danger" onClick={() => void handleDeleteSystem()} disabled={deleteBusy || exportBusy}>
                {deleteBusy ? '正在删除…' : '删除选课系统'}
              </button>
            </div>
          </div>
          <p className="enroll-hint">
            这是创建者专属页面，可查看完整名单并管理课程；请不要把本页链接当作学生选课链接分享。
          </p>
        </section>

        <section className="lobby-card enroll-lifecycle-card" aria-label="选课时间控制">
          <div className="enroll-lifecycle-head">
            <div>
              <h2>选课进行状态</h2>
              <p className="enroll-hint">
                {state.system.phase === 'pending'
                  ? state.system.startAt !== null
                    ? `已设置定时开始：${formatDateTime(state.system.startAt)}。开始前学生可查看可选课程，但不能选课或退课。`
                    : '尚未开始。学生可查看可选课程，但不能选课或退课；可手动立即开始或设置定时开始。'
                  : state.system.phase === 'open'
                    ? `选课进行中${state.system.startedAt !== null ? `（开始于 ${formatDateTime(state.system.startedAt)}）` : ''}，学生可以选课或退课。`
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
                  disabled={!!phaseBusy || deleteBusy}
                >
                  {phaseBusy === 'start' ? '正在开始…' : '手动开始选课'}
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => void handleCloseSystem()}
                  disabled={!!phaseBusy || deleteBusy}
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
                    onChange={(event) => { setScheduleInput(event.target.value); setPhaseError(null) }}
                    disabled={!!phaseBusy || deleteBusy}
                  />
                </label>
                <button
                  type="submit"
                  className="btn-secondary"
                  disabled={!!phaseBusy || deleteBusy || !scheduleInput.trim()}
                >
                  {phaseBusy === 'schedule' ? '正在保存…' : state.system.startAt !== null ? '更新定时开始' : '保存定时开始'}
                </button>
                {state.system.startAt !== null && (
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => void handleCancelSchedule()}
                    disabled={!!phaseBusy || deleteBusy}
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
                disabled={!!phaseBusy || deleteBusy}
              >
                {phaseBusy === 'close' ? '正在关闭…' : '关闭选课'}
              </button>
            </div>
          )}
          {phaseError && <p className="field-error" role="alert">{phaseError}</p>}
        </section>

        <section className="lobby-card enroll-rule-card" aria-label="学生标识校验规则">
          <div className="enroll-lifecycle-head">
            <div>
              <h2>学生标识校验规则（可视化配置）</h2>
              <p className="enroll-hint">
                学生验证身份时，学号 / 学生标识必须完整匹配下面的规则。
                已有名单不会因规则变更而丢失；保存后学生端会立即生效。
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
                title={`示例：${preset.example}`}
                onClick={() => {
                  setPatternInput(preset.pattern)
                  setRuleError(null)
                }}
                disabled={ruleBusy || deleteBusy}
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
                disabled={ruleBusy || deleteBusy}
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
                disabled={ruleBusy || deleteBusy}
                aria-invalid={trimmedHintInput === null ? 'true' : 'false'}
              />
            </label>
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
                disabled={ruleBusy || deleteBusy}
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
                disabled={ruleBusy || deleteBusy || !patternValidation.ok || !ruleDirty || trimmedHintInput === null}
              >
                {ruleBusy ? '正在保存…' : '保存校验规则'}
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => { setPatternInput(DEFAULT_STUDENT_ID_PATTERN); setRuleError(null) }}
                disabled={ruleBusy || deleteBusy || (trimmedPatternInput === DEFAULT_STUDENT_ID_PATTERN && state.system.studentIdPattern === DEFAULT_STUDENT_ID_PATTERN)}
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
        </section>

        {notice && (
          <p className={`enroll-notice is-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
            {notice.text}
          </p>
        )}
        {loadError && (
          <p className="enroll-notice is-error" role="status">
            刷新失败：{loadError}。当前显示最近一次成功获取的数据。
            {loadErrorAuth && (
              <button type="button" className="btn-ghost" onClick={forgetAccess}>移除当前浏览器的管理权限</button>
            )}
          </p>
        )}

        <section className="lobby-card enroll-admin-add-card">
          <h2>添加课程</h2>
          <form className="enroll-admin-add-form" onSubmit={(event) => void handleAddCourse(event)} noValidate>
            <label htmlFor="admin-new-course-id">
              <span>课程编号</span>
              <input id="admin-new-course-id" className="input" value={newId}
                onChange={(event) => { setNewId(event.target.value); setAddError(null) }}
                placeholder="例如 cs101" maxLength={32} autoComplete="off" spellCheck={false} disabled={addBusy} />
            </label>
            <label htmlFor="admin-new-course-title">
              <span>标题</span>
              <input id="admin-new-course-title" className="input" value={newTitle}
                onChange={(event) => { setNewTitle(event.target.value); setAddError(null) }}
                placeholder="例如 分布式系统" maxLength={MAX_ENROLL_TITLE_LENGTH} disabled={addBusy} />
            </label>
            <label htmlFor="admin-new-course-capacity">
              <span>容量</span>
              <input id="admin-new-course-capacity" className="input" type="number" min={1}
                max={MAX_COURSE_CAPACITY} value={newCapacity}
                onChange={(event) => { setNewCapacity(event.target.value); setAddError(null) }}
                disabled={addBusy} />
            </label>
            <button type="submit" className="btn-primary" disabled={addBusy}>
              {addBusy ? '正在添加…' : '添加课程'}
            </button>
          </form>
          {addError && <p className="field-error" role="alert">{addError}</p>}
        </section>

        <section className="enroll-admin-courses" aria-label="管理课程与完整名单">
          {state.courses.length === 0 ? (
            <p className="enroll-empty">还没有课程，请在上方添加第一门课程。</p>
          ) : (
            state.courses.map((course) => {
              const editing = editingId === course.id
              const busy = courseBusy === course.id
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
                    <h3>完整公示名单（仅创建者后台可见）</h3>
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

                  {editing && (
                    <form className="enroll-admin-edit-form" onSubmit={(event) => void handleSaveEdit(event, course)} noValidate>
                      <label htmlFor={`admin-edit-title-${course.id}`}>
                        <span>课程标题</span>
                        <input id={`admin-edit-title-${course.id}`} className="input" value={editTitle}
                          onChange={(event) => { setEditTitle(event.target.value); setCourseError(null) }}
                          maxLength={MAX_ENROLL_TITLE_LENGTH} disabled={busy} />
                      </label>
                      <label htmlFor={`admin-edit-capacity-${course.id}`}>
                        <span>容量</span>
                        <input id={`admin-edit-capacity-${course.id}`} className="input" type="number"
                          min={Math.max(1, course.used)} max={MAX_COURSE_CAPACITY} value={editCapacity}
                          onChange={(event) => { setEditCapacity(event.target.value); setCourseError(null) }}
                          disabled={busy} />
                      </label>
                      <button type="submit" className="btn-primary" disabled={busy}>
                        {busy ? '保存中…' : '保存修改'}
                      </button>
                      <button type="button" className="btn-ghost" onClick={() => { setEditingId(null); setCourseError(null) }}
                        disabled={busy}>
                        取消
                      </button>
                    </form>
                  )}
                  {editing && courseError && <p className="field-error" role="alert">{courseError}</p>}

                  <footer className="enroll-card-actions">
                    <button type="button" className="btn-secondary" onClick={() => startEdit(course)} disabled={busy}>
                      编辑标题/容量
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => void handleRemove(course)}
                      disabled={busy || course.roster.length > 0}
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
      </main>
      <SiteFooter />
    </div>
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
