import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { normalizeShortCode, resolveCredentialOrigin } from '@colanwrite/shared'
import {
  DEFAULT_STUDENT_ID_PATTERN, MAX_ENROLL_STUDENT_ID_LENGTH,
  createEnrollNonce, enrollPhaseText, enrollReasonText,
  normalizeStudentIdForPattern, studentIdRuleErrorText,
  type EnrollIdentityInfo, type EnrollPublicState,
} from '@colanwrite/shared/enroll'
import { getOwnedFeatureToken } from '@colanwrite/shared/ownedFeatures'
import { getEnrollAdminToken } from './adminTokenStore.ts'
import {
  cancelWaitlist, dropCourse, EnrollApiError, enrollCourse, fetchPublicEnrollState, identifyEnrollStudent, joinWaitlist,
} from '../../api/enroll.ts'
import { ManagementNav } from '../ManagementPageHeader.tsx'
import { AppIcon, Icon } from '../LobbyIcons.tsx'
import { SiteFooter } from '../SiteFooter.tsx'
import { useDialog } from '../Dialog.tsx'
import { withBackendQuery } from '../navigation.ts'
import {
  applyEnrollSuccess, applyPendingEnroll, mergeEnrollState,
  type PendingEnrollAction, type PendingEnrollKind,
} from './enrollOptimistic.ts'
import {
  detectEnrollSeatAlerts, mergeEnrollSeatAlerts, pruneEnrollSeatAlerts, type EnrollSeatAlert,
} from './enrollSeatAlerts.ts'
import { useEnrollEvents, type EnrollLiveStatus } from './useEnrollEvents.ts'

const IDENTITY_PREFIX = 'colanwrite:enrollIdentity:'
const STUDENT_PREFIX = 'colanwrite:enrollStudentId:'

const adjudicate = { enroll: enrollCourse, drop: dropCourse, join: joinWaitlist, cancel: cancelWaitlist }
const pendingLabels = { enroll: '选课中…', drop: '退课中…', join: '正在加入…', cancel: '正在退出…' }

interface StoredIdentity {
  token: string
  info: EnrollIdentityInfo
}

function storageScope(origin: string | null): string {
  return origin ?? '__invalid_origin__'
}
function identityStorageKey(systemId: string, origin: string | null): string {
  return `${IDENTITY_PREFIX}${storageScope(origin)}:${systemId}`
}
function studentStorageKey(systemId: string, origin: string | null): string {
  return `${STUDENT_PREFIX}${storageScope(origin)}:${systemId}`
}

function loadStoredIdentity(systemId: string, origin: string | null): StoredIdentity | null {
  try {
    const key = identityStorageKey(systemId, origin)
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredIdentity>
    if (typeof parsed.token !== 'string' || !parsed.token || !parsed.info ||
        typeof parsed.info !== 'object' || typeof parsed.info.studentId !== 'string') return null
    if (typeof parsed.info.expiresAt === 'number' && parsed.info.expiresAt <= Date.now()) {
      sessionStorage.removeItem(key)
      return null
    }
    return parsed as StoredIdentity
  } catch {
    return null
  }
}

function saveStoredIdentity(systemId: string, value: StoredIdentity, origin: string | null): void {
  try { sessionStorage.setItem(identityStorageKey(systemId, origin), JSON.stringify(value)) } catch { /* 忽略 */ }
}
function clearStoredIdentity(systemId: string, origin: string | null): void {
  try { sessionStorage.removeItem(identityStorageKey(systemId, origin)) } catch { /* 忽略 */ }
}
function loadStudentId(systemId: string, origin: string | null): string {
  try { return localStorage.getItem(studentStorageKey(systemId, origin)) ?? '' } catch { return '' }
}
function saveStudentId(systemId: string, value: string, origin: string | null): void {
  try {
    const trimmed = value.trim()
    const key = studentStorageKey(systemId, origin)
    if (trimmed) localStorage.setItem(key, trimmed.slice(0, MAX_ENROLL_STUDENT_ID_LENGTH))
    else localStorage.removeItem(key)
  } catch { /* 忽略 */ }
}

const LIVE_TEXT: Record<EnrollLiveStatus, string> = {
  disabled: '未连接',
  connecting: '正在连接…',
  open: '已连接',
  reconnecting: '重新连接中…',
}

function formatExpiry(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatDateTime(ts: number | null): string {
  if (ts === null) return '—'
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${hours} 小时 ${pad(minutes)} 分 ${pad(seconds)} 秒` : `${minutes} 分 ${pad(seconds)} 秒`
}

function errorText(error: unknown): string {
  if (error instanceof EnrollApiError) return error.message
  if (error instanceof DOMException && error.name === 'AbortError') return '请求超时或服务不可达'
  return error instanceof Error ? error.message : String(error)
}

function EnrollLanding({ initialInvalid }: { initialInvalid?: string }) {
  const [codeInput, setCodeInput] = useState(initialInvalid ?? '')
  const [error, setError] = useState<string | null>(
    initialInvalid ? '链接中的选课系统短码格式不正确，请重新输入 6 位短码' : null,
  )
  const handleOpen = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const code = normalizeShortCode(codeInput)
    if (!code) {
      setError('请输入有效的 6 位选课系统短码')
      return
    }
    window.location.assign(withBackendQuery(`/enroll?system=${encodeURIComponent(code)}`))
  }
  return (
    <div className="enroll-page enroll-entry">
      <ManagementNav links={[{ href: '/enroll/admin', label: '管理后台' }, { href: '/', label: '工作台' }]} />
      <main className="enroll-main">
        <section className="enroll-intro">
          <div className="enroll-intro-head">
            <div>
              <AppIcon kind="enroll" size={68} />
              <h1>课程选课</h1>
              <p>
                输入老师提供的 6 位短码，查看课程名额和自己的选课状态。
              </p>
            </div>
          </div>
          <form className="enroll-identity enroll-landing-form" onSubmit={handleOpen}>
            <label htmlFor="enroll-system-code">选课系统短码</label>
            <input
              id="enroll-system-code"
              className="room-input"
              value={codeInput}
              onChange={(event) => { setCodeInput(event.target.value); setError(null) }}
              placeholder="例如 ABC234"
              maxLength={8}
              autoComplete="off"
              spellCheck={false}
              aria-invalid={error ? 'true' : 'false'}
              aria-describedby={error ? 'enroll-system-code-error' : undefined}
            />
            <button type="submit" className="btn-primary">进入选课 <Icon name="arrow" size={18} /></button>
          </form>
          {error && <p className="field-error" role="alert" id="enroll-system-code-error">{error}</p>}
          <p className="enroll-hint">
            想创建选课系统？<a href={withBackendQuery('/')}>前往工作台新建</a>
          </p>
        </section>
      </main>
      <SiteFooter />
    </div>
  )
}

function EnrollStudentPage({ systemId }: { systemId: string }) {
  const dialog = useDialog()
  const [credentialOrigin] = useState<string | null>(() => resolveCredentialOrigin())
  const [initialStored] = useState(() => loadStoredIdentity(systemId, credentialOrigin))
  const [identityToken, setIdentityToken] = useState<string | null>(initialStored?.token ?? null)
  const [identityInfo, setIdentityInfo] = useState<EnrollIdentityInfo | null>(initialStored?.info ?? null)
  const identityTokenRef = useRef<string | null>(identityToken)
  identityTokenRef.current = identityToken
  const pendingRef = useRef<Record<string, PendingEnrollAction>>({})
  const requestIdRef = useRef(0)
  const viewerTimer = useRef<number | undefined>(undefined)
  const fetchingViewer = useRef(false)
  const latestPush = useRef(0)

  const [state, setState] = useState<EnrollPublicState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [pending, setPending] = useState<Record<string, PendingEnrollAction>>({})
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null)
  const [studentIdInput, setStudentIdInput] = useState(() => loadStudentId(systemId, credentialOrigin))
  const [displayNameInput, setDisplayNameInput] = useState('')
  const [identifying, setIdentifying] = useState(false)
  const [identifyError, setIdentifyError] = useState<string | null>(null)
  const [editingIdentity, setEditingIdentity] = useState(false)
  const [clockNow, setClockNow] = useState(() => Date.now())
  const [seatAlerts, setSeatAlerts] = useState<EnrollSeatAlert[]>([])
  const previousStateRef = useRef<EnrollPublicState | null>(null)

  const applyIncoming = useCallback((incoming: EnrollPublicState) => {
    if (incoming.system.id !== systemId) return
    setState((prev) => mergeEnrollState(prev, incoming))
    setLoadError(null)
    setLoading(false)
  }, [systemId])

  const clearIdentityState = useCallback((edit: boolean): void => {
    clearStoredIdentity(systemId, credentialOrigin)
    identityTokenRef.current = null
    setIdentityToken(null)
    setIdentityInfo(null)
    setState(prev => prev ? { ...prev, viewer: null } : null)
    if (edit) setEditingIdentity(true)
  }, [systemId, credentialOrigin])

  const refresh = useCallback(async (tokenOverride?: string | null): Promise<void> => {
    const token = tokenOverride === undefined ? identityTokenRef.current : tokenOverride
    const requestId = ++requestIdRef.current
    window.clearTimeout(viewerTimer.current)
    viewerTimer.current = undefined
    fetchingViewer.current = !!token
    try {
      const next = await fetchPublicEnrollState(systemId, token, undefined, credentialOrigin ?? undefined)
      if (requestId !== requestIdRef.current) return
      applyIncoming(next)
      // 加入候补后的首次查询尚未返回时，也可能已经收到递补广播。
      // 公开广播不含个人信息，等旧请求结束后合并补查一次。
      if (token && next.version < latestPush.current) {
        viewerTimer.current = window.setTimeout(() => {
          viewerTimer.current = undefined
          if (identityTokenRef.current === token) void refresh()
        }, 200)
      }
    } catch (error) {
      if (requestId !== requestIdRef.current) return
      if (error instanceof EnrollApiError && error.status === 401 && token) {
        clearIdentityState(true)
        setNotice({ kind: 'info', text: '身份识别已失效，请重新验证身份后再选课或退课。' })
        setLoadError(null)
        try {
          const anonymous = await fetchPublicEnrollState(systemId, null, undefined, credentialOrigin ?? undefined)
          if (requestId === requestIdRef.current) applyIncoming(anonymous)
        } catch (anonError) {
          if (requestId === requestIdRef.current) setLoadError(errorText(anonError))
        }
        return
      }
      if (error instanceof EnrollApiError && error.status === 404) {
        setState(null)
        setLoadError('选课系统不存在或已失效，请检查短码')
        return
      }
      setLoadError(errorText(error))
    } finally {
      if (requestId === requestIdRef.current) {
        fetchingViewer.current = false
        setLoading(false)
      }
    }
  }, [systemId, applyIncoming, clearIdentityState, credentialOrigin])

  useEffect(() => {
    void refresh()
    return () => {
      requestIdRef.current += 1
      window.clearTimeout(viewerTimer.current)
    }
  }, [refresh])

  // 空位提醒：只比较相邻两份「权威公开 state」（WS 快照与 /public 刷新），
  // 不读取叠加了 pending 乐观动作的 displayState，避免乐观占位/回滚造成误报。
  // 初次加载 state=null（previousStateRef 为 null）不提醒；失联/404 清空后重新加载同样不提醒。
  useEffect(() => {
    const previous = previousStateRef.current
    previousStateRef.current = state
    if (!state) {
      setSeatAlerts((current) => (current.length === 0 ? current : []))
      return
    }
    if (!previous) return
    if (state.viewer && previous.viewer?.studentId === state.viewer.studentId) {
      const promoted = previous.viewer.waiting?.filter(item =>
        state.viewer?.enrolled.some(entry => entry.courseId === item.courseId))
      if (promoted?.length) {
        const titles = promoted.map(item => state.courses.find(course => course.id === item.courseId)?.title)
        setNotice({ kind: 'ok', text: `候补成功，已自动选上「${titles.join('」「')}」。` })
      } else if (previous.viewer.waiting?.some(item =>
        !state.viewer?.waiting?.some(entry => entry.courseId === item.courseId)
        && pendingRef.current[item.courseId]?.kind !== 'cancel')) {
        setNotice({ kind: 'info', text: '候补申请已移除，请查看课程状态或联系老师。' })
      }
    }
    const added = detectEnrollSeatAlerts(previous, state)
    setSeatAlerts((current) => {
      const kept = pruneEnrollSeatAlerts(current, state)
      const unchanged = added.length === 0 && kept.length === current.length &&
        kept.every((alert, index) => alert === current[index])
      return unchanged ? current : mergeEnrollSeatAlerts(kept, added)
    })
  }, [state])

  useEffect(() => {
    saveStudentId(systemId, studentIdInput, credentialOrigin)
  }, [systemId, studentIdInput, credentialOrigin])

  // 广播不带个人信息。本人排队或已选的课程发生变化后，再鉴权拉取排名与座位。
  // 同一时间窗只发一次请求，持续有人选课时也能定期更新。
  const live = useEnrollEvents(systemId, incoming => {
    if (incoming.system.id !== systemId) return
    latestPush.current = Math.max(latestPush.current, incoming.version)
    applyIncoming(incoming)
    if (!identityTokenRef.current || !state?.viewer || fetchingViewer.current || viewerTimer.current !== undefined) return
    const mine = [...state.viewer.enrolled, ...(state.viewer.waiting ?? [])]
    if (!mine.some(({ courseId }) =>
      state.courses.find(c => c.id === courseId)?.version !== incoming.courses.find(c => c.id === courseId)?.version
    ) && incoming.system.phase === state.system.phase) return
    viewerTimer.current = window.setTimeout(() => {
      viewerTimer.current = undefined
      if (identityTokenRef.current) void refresh()
    }, 200)
  }, credentialOrigin)

  const manualRefresh = useCallback(async (): Promise<void> => {
    setRefreshing(true)
    await refresh()
    setRefreshing(false)
  }, [refresh])

  const dismissSeatAlerts = useCallback((): void => {
    setSeatAlerts([])
  }, [])

  const displayState = useMemo(() => {
    if (!state) return null
    let view = state
    for (const [courseId, action] of Object.entries(pending)) {
      view = applyPendingEnroll(view, courseId, action)
    }
    return view
  }, [state, pending])

  const studentIdPattern = displayState?.system.studentIdPattern ?? DEFAULT_STUDENT_ID_PATTERN
  const studentIdHint = displayState?.system.studentIdHint ?? ''
  const normalizedStudentId = normalizeStudentIdForPattern(studentIdInput, studentIdPattern)
  const idInvalid = studentIdInput.trim().length > 0 && normalizedStudentId === null
  const defaultHintText = '字母、数字与 . _ -，长度 1-32；首尾空白会被忽略。'
  const studentIdHintText = studentIdHint ||
    (studentIdPattern === DEFAULT_STUDENT_ID_PATTERN ? defaultHintText : '请按老师要求的格式填写学号。')
  const studentIdDescribedBy = [
    'enroll-student-id-rule',
    ...(idInvalid ? ['enroll-student-id-error'] : []),
    ...(identifyError ? ['enroll-identify-error'] : []),
  ].join(' ')
  const pendingCount = Object.keys(pending).length
  const viewer = displayState?.viewer ?? null
  const hasAdminAccess = getOwnedFeatureToken('enroll', systemId, credentialOrigin ?? undefined) !== null ||
    getEnrollAdminToken(systemId, credentialOrigin ?? undefined) !== null
  const confirmDrop = displayState?.system.confirmDrop !== false
  const confirmCancelWaitlist = displayState?.system.confirmCancelWaitlist !== false

  const handleIdentify = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (identifying) return
    const studentId = normalizeStudentIdForPattern(studentIdInput, studentIdPattern)
    if (!studentId) {
      setIdentifyError(studentIdRuleErrorText(studentIdHint))
      return
    }
    setIdentifying(true)
    setIdentifyError(null)
    setNotice(null)
    try {
      const displayName = displayNameInput.trim()
      const result = await identifyEnrollStudent(systemId, {
        studentId,
        ...(displayName ? { displayName } : {}),
      }, credentialOrigin ?? undefined)
      if (!result.ok) {
        throw new Error(result.error || '身份识别未通过')
      }
      const stored: StoredIdentity = { token: result.identityToken, info: result.identity }
      saveStoredIdentity(systemId, stored, credentialOrigin)
      identityTokenRef.current = result.identityToken
      setIdentityToken(result.identityToken)
      setIdentityInfo(result.identity)
      setEditingIdentity(false)
      const phase = state?.system.phase ?? 'open'
      const successText = phase === 'pending'
        ? `身份识别成功：${result.identity.studentId}。选课尚未开始，可先查看可选课程。`
        : phase === 'closed'
          ? `身份识别成功：${result.identity.studentId}。可在下方查看个人选课结果。`
          : `身份识别成功：${result.identity.studentId}，现在可以选课或退课。`
      setNotice({ kind: 'ok', text: successText })
      await refresh(result.identityToken)
    } catch (error) {
      setIdentifyError(errorText(error))
    } finally {
      setIdentifying(false)
    }
  }

  const handleSwitchIdentity = async (): Promise<void> => {
    if (pendingCount > 0) return
    clearIdentityState(true)
    setNotice(null)
    setLoadError(null)
    await refresh(null)
  }

  const handleEnrollAction = async (kind: PendingEnrollKind, courseId: string): Promise<void> => {
    const token = identityTokenRef.current
    if (!token || !identityInfo) {
      setNotice({ kind: 'error', text: '请先完成身份识别' })
      setEditingIdentity(true)
      return
    }
    if (Object.hasOwn(pendingRef.current, courseId)) return
    const nonce = createEnrollNonce()
    const action: PendingEnrollAction = { kind, studentId: identityInfo.studentId, nonce }
    pendingRef.current = { ...pendingRef.current, [courseId]: action }
    setPending(pendingRef.current)
    setNotice(null)
    try {
      const input = { courseId, identityToken: token, nonce }
      const result = await adjudicate[kind](systemId, input, credentialOrigin ?? undefined)
      if (result.ok) {
        setState((prev) => (prev ? applyEnrollSuccess(prev, result, kind) : prev))
        setNotice({
          kind: 'ok',
          text: {
            enroll: `选课成功，座位号 ${result.seat ?? '-'}。`,
            drop: '退课成功。',
            join: '已加入候补，有空位时将按顺序自动选课。',
            cancel: '已退出候补。',
          }[kind],
        })
        await refresh()
      } else if (result.reason === 'FULL') {
        setNotice({ kind: 'info', text: '名额已满，可在课程卡片中加入候补。' })
        void refresh()
      } else if (result.reason === 'DUPLICATE') {
        setNotice({ kind: 'error', text: '你已在这门课的名单中，无需重复提交。' })
        void refresh()
      } else if (result.reason === 'NOT_ENROLLED') {
        setNotice({ kind: 'error', text: '你尚未选这门课，已刷新名额。' })
        void refresh()
      } else if (result.reason === 'NOT_STARTED' || result.reason === 'CLOSED') {
        setNotice({ kind: 'error', text: enrollReasonText(result.reason) })
        void refresh()
      } else if (result.reason === 'COURSE_NOT_FOUND' || result.reason === 'SYSTEM_NOT_FOUND') {
        setNotice({ kind: 'error', text: enrollReasonText(result.reason) })
        void refresh()
      } else {
        setNotice({ kind: 'error', text: enrollReasonText(result.reason) })
        void refresh()
      }
    } catch (error) {
      if (error instanceof EnrollApiError && error.status === 401) {
        clearIdentityState(true)
        setNotice({ kind: 'error', text: '身份识别已失效，请重新验证后再操作。' })
        void refresh(null)
      } else {
        setNotice({ kind: 'error', text: `操作未确认，已重新核对名额：${errorText(error)}` })
        void refresh()
      }
    } finally {
      if (pendingRef.current[courseId]?.nonce === nonce) {
        const next = { ...pendingRef.current }
        delete next[courseId]
        pendingRef.current = next
        setPending(next)
      }
    }
  }

  const handleDropClick = async (courseId: string, title: string): Promise<void> => {
    if (Object.hasOwn(pendingRef.current, courseId)) return
    if (confirmDrop) {
      const ok = await dialog.confirm({
        title: `退掉「${title}」？`,
        description: '退课后如有候补同学，系统会按顺序自动递补。重新选课可能需要排队。',
        confirmText: '退课',
        cancelText: '再想想',
        danger: true,
      })
      if (!ok) return
    }
    await handleEnrollAction('drop', courseId)
  }

  const handleCancelWaitlistClick = async (courseId: string): Promise<void> => {
    if (Object.hasOwn(pendingRef.current, courseId)) return
    if (confirmCancelWaitlist) {
      const ok = await dialog.confirm({
        title: '退出候补？', description: '退出后将失去当前排名，再次加入会排在队尾。',
        confirmText: '退出候补', cancelText: '保留排名', danger: true,
      })
      if (!ok) return
    }
    await handleEnrollAction('cancel', courseId)
  }

  const phase = displayState?.system.phase ?? 'open'
  const pendingStartAt = phase === 'pending' ? displayState?.system.startAt ?? null : null
  const pendingCloseAt = phase === 'pending' ? displayState?.system.closeAt ?? null : null
  const openCloseAt = phase === 'open' ? displayState?.system.closeAt ?? null : null
  const countdownTargetAt = pendingStartAt ?? openCloseAt
  const countdownRemaining = countdownTargetAt !== null ? Math.max(0, countdownTargetAt - clockNow) : null
  const countdownDue = countdownTargetAt !== null && countdownTargetAt <= clockNow

  useEffect(() => {
    if (countdownTargetAt === null) return
    setClockNow(Date.now())
    const timer = window.setInterval(() => setClockNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [countdownTargetAt])

  useEffect(() => {
    if (!countdownDue) return
    void refresh()
  }, [countdownDue, refresh])
  const showIdentityForm = !(identityToken && identityInfo && !editingIdentity)

  return (
    <div className="enroll-page">
      <ManagementNav links={[
        ...(hasAdminAccess ? [{ href: `/enroll/admin?system=${encodeURIComponent(systemId)}`, label: '管理后台' }] : []),
        { href: '/', label: '工作台' },
      ]} />

      <main className="enroll-main">
        <section className="enroll-intro">
          <div className="enroll-intro-head">
            <AppIcon kind="enroll" size={50} />
            <div>
              <h1>{displayState ? displayState.system.title : `选课系统 ${systemId}`}</h1>
              <p>选课系统短码 <strong>{systemId}</strong></p>
            </div>
            <button type="button" className="btn-ghost" onClick={() => void manualRefresh()} disabled={refreshing}>
              <Icon name="refresh" size={16} />{refreshing ? '刷新中…' : '刷新名额'}
            </button>
          </div>
        </section>

        <section className="enroll-identity-card">
          <div className="enroll-identity-head">
            <h2><Icon name="users" />身份识别</h2>
            <span className={`enroll-live is-${live.status}`}>
              <span className="status-dot" aria-hidden />
              {LIVE_TEXT[live.status]}
            </span>
          </div>
          {showIdentityForm ? (
            <form className="enroll-identify-form" onSubmit={(event) => void handleIdentify(event)} noValidate>
              <div className="enroll-identify-fields">
                <label htmlFor="enroll-student-id">学号 / 学生标识</label>
                <input
                  id="enroll-student-id"
                  className="room-input"
                  value={studentIdInput}
                  onChange={(event) => { setStudentIdInput(event.target.value); setIdentifyError(null); setNotice(null) }}
                  placeholder="例如 2026001"
                  maxLength={MAX_ENROLL_STUDENT_ID_LENGTH}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={identifying || pendingCount > 0}
                  aria-invalid={idInvalid || identifyError ? 'true' : 'false'}
                  aria-describedby={studentIdDescribedBy}
                />
                <label htmlFor="enroll-display-name">显示名（可选）</label>
                <input
                  id="enroll-display-name"
                  className="room-input"
                  value={displayNameInput}
                  onChange={(event) => setDisplayNameInput(event.target.value)}
                  placeholder="可选，方便本人核对"
                  maxLength={32}
                  autoComplete="off"
                  disabled={identifying}
                />
                <button type="submit" className="btn-primary" disabled={identifying}>
                  {identifying ? '识别中…' : '验证身份'}
                </button>
              </div>
              <p id="enroll-student-id-rule" className="enroll-hint enroll-id-rule-hint">
                {studentIdHintText}
              </p>
            </form>
          ) : (
            <div className="enroll-identity-status">
              <p>
                已验证学生：<strong>{identityInfo!.studentId}</strong>
                {identityInfo!.displayName ? `（${identityInfo!.displayName}）` : ''}
              </p>
              <p className="enroll-hint">
                本次验证有效期至 {formatExpiry(identityInfo!.expiresAt)}
              </p>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => void handleSwitchIdentity()}
                disabled={pendingCount > 0}
              >
                切换身份
              </button>
            </div>
          )}
          {showIdentityForm && idInvalid && (
            <p className="field-error" role="alert" id="enroll-student-id-error">
              {studentIdRuleErrorText(studentIdHint)}
            </p>
          )}
          {identifyError && <p className="field-error" role="alert" id="enroll-identify-error">{identifyError}</p>}
        </section>

        {displayState && seatAlerts.length > 0 && (
          <section
            className="enroll-notice is-ok enroll-seat-alert"
            role="status"
            aria-live="polite"
            aria-atomic="true"
            aria-label="空位提醒"
          >
            <div className="enroll-seat-alert-body">
              <strong>空位提醒</strong>
              <ul>
                {seatAlerts.map((alert) => (
                  <li key={alert.courseId}>{alert.message}</li>
                ))}
              </ul>
            </div>
            <button
              type="button"
              className="btn-ghost enroll-seat-alert-dismiss"
              onClick={dismissSeatAlerts}
              title="关闭空位提醒"
            >
              知道了
            </button>
          </section>
        )}

        {notice && (
          <p className={`enroll-notice is-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
            {notice.text}
          </p>
        )}

        {loadError && !displayState && (
          <section className="enroll-empty" role="alert">
            <p>读取课程名额失败：{loadError}</p>
            <button type="button" className="btn-primary" onClick={() => void manualRefresh()}>重试</button>
          </section>
        )}
        {loading && !displayState && <p className="enroll-empty" role="status">正在读取课程名额…</p>}
        {loadError && displayState && (
          <p className="enroll-notice is-error" role="status">
            刷新失败：{loadError}。当前显示最近一次成功获取的课程信息。
          </p>
        )}

        {displayState && (
          <>
            {phase !== 'open' && (
              <section className={`enroll-phase-banner is-${phase}`} aria-label="选课状态">
                <span className={`enroll-phase-badge is-${phase}`} role="status" aria-live="polite">{enrollPhaseText(phase)}</span>
                <div>
                  <h2>{phase === 'pending' ? '选课尚未开始' : '选课已结束'}</h2>
                  <p>
                    {phase === 'pending'
                      ? `可先查看下方可选课程；开始后才能进行选课或退课。${displayState.system.startAt !== null ? ` 定时开始时间：${formatDateTime(displayState.system.startAt)}` : ''}${pendingCloseAt !== null ? ` 定时结束时间：${formatDateTime(pendingCloseAt)}，到点后自动关闭。` : ''}`
                      : `选课已结束，不能再选课或退课。${displayState.system.closedAt !== null ? ` 关闭时间：${formatDateTime(displayState.system.closedAt)}` : ''}`}
                  </p>
                  {phase === 'pending' && countdownRemaining !== null && (
                    <p className="enroll-countdown" role="timer">
                      {countdownDue ? '即将开始，正在刷新状态…' : `距开始还有 ${formatCountdown(countdownRemaining)}`}
                    </p>
                  )}
                </div>
              </section>
            )}
            {phase === 'open' && (openCloseAt !== null ? (
              <section className="enroll-phase-banner is-open" aria-label="选课状态">
                <span className="enroll-phase-badge is-open" role="status" aria-live="polite">{enrollPhaseText(phase)}</span>
                <div>
                  <h2>选课进行中</h2>
                  <p>
                    {displayState.system.startedAt !== null
                      ? `开始于 ${formatDateTime(displayState.system.startedAt)}，学生可以选课或退课。`
                      : '学生可以选课或退课。'}
                    {` 定时结束时间：${formatDateTime(openCloseAt)}，到点后自动关闭选课。`}
                  </p>
                  {countdownRemaining !== null && (
                    <p className="enroll-countdown" role="timer">
                      {countdownDue ? '即将结束，正在刷新状态…' : `距结束还有 ${formatCountdown(countdownRemaining)}`}
                    </p>
                  )}
                </div>
              </section>
            ) : displayState.system.startedAt !== null && (
              <p className="enroll-hint enroll-phase-open">选课进行中 · 开始于 {formatDateTime(displayState.system.startedAt)}</p>
            ))}
            {phase === 'closed' && (
              <section className="lobby-card enroll-result-card" aria-label="个人选课结果">
                <h2>个人选课结果</h2>
                {viewer ? (
                  <>
                    <p className="enroll-hint">
                      学号 {viewer.studentId}{viewer.displayName ? `（${viewer.displayName}）` : ''} · 选课已结束，以下为你的最终选课结果。
                    </p>
                    {viewer.enrolled.length === 0 ? (
                      <p className="enroll-empty">你没有选到课程。</p>
                    ) : (
                      <ul className="enroll-result-list">
                        {viewer.enrolled.map((item) => {
                          const course = displayState.courses.find((entry) => entry.id === item.courseId)
                          return (
                            <li key={item.courseId}>
                              <span className="enroll-result-course">{course?.title ?? item.courseId}</span>
                              <span className="enroll-result-meta">座位 {item.seat}</span>
                            </li>
                          )
                        })}
                      </ul>
                    )}
                  </>
                ) : (
                  <p className="enroll-hint">完成上方身份识别后，可查看你的个人选课结果。</p>
                )}
              </section>
            )}
            <p className="enroll-hint enroll-privacy-note">
              这里只显示课程名额与你的个人选课状态，完整名单仅在管理后台可见。
            </p>
            {displayState.courses.length === 0 ? (
              <p className="enroll-empty">暂无课程，请等待管理员在管理后台添加。</p>
            ) : (
              <section className="enroll-courses" aria-label="课程列表">
                {displayState.courses.map((course) => {
                  const pendingAction = Object.hasOwn(pending, course.id) ? pending[course.id] : undefined
                  const enrollment = viewer?.enrolled.find((item) => item.courseId === course.id)
                  const enrolled = !!enrollment
                  const waiting = viewer?.waiting?.find(item => item.courseId === course.id)
                  const percent = course.capacity > 0
                    ? Math.min(100, Math.round((course.used / course.capacity) * 100))
                    : 0
                  const canAct = !!identityToken && !!identityInfo && !!viewer
                  return (
                    <article key={course.id} className={`enroll-card${pendingAction ? ' is-pending' : ''}`}>
                      <header className="enroll-card-head">
                        <div>
                          <h2>{course.title}</h2>
                        </div>
                        <div className="enroll-card-badges">
                          {waiting && !enrolled && (
                            <span className="enroll-enrolled-badge" role="status">
                              {phase === 'closed' ? '未递补' : `候补第 ${waiting.position} 位`}
                            </span>
                          )}
                          {enrolled && (
                            <span className="enroll-enrolled-badge">
                              已选 · 座位 {enrollment!.seat}
                            </span>
                          )}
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
                        {!!course.waitingCount && <span>候补 <strong>{course.waitingCount}</strong></span>}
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

                      <footer className="enroll-card-actions">
                        {pendingAction && (
                          <span className="enroll-pending" role="status">
                            提交中，请稍候…
                          </span>
                        )}
                        {pendingAction ? (
                          <button
                            type="button"
                            className={pendingAction.kind === 'drop' ? 'btn-secondary' : 'btn-primary'}
                            disabled
                          >
                            {pendingLabels[pendingAction.kind]}
                          </button>
                        ) : phase === 'pending' ? (
                          <button type="button" className="btn-primary" disabled>
                            选课尚未开始
                          </button>
                        ) : phase === 'closed' ? (
                          <span className="enroll-phase-note">
                            {enrolled ? '选课已结束，已保留选课结果' : '选课已结束'}
                          </span>
                        ) : enrolled ? (
                          <button
                            type="button"
                            className="btn-secondary"
                            disabled={!canAct}
                            onClick={() => void handleDropClick(course.id, course.title)}
                          >
                            退课
                          </button>
                        ) : waiting ? (
                          <button type="button" className="btn-secondary" disabled={!canAct}
                            onClick={() => void handleCancelWaitlistClick(course.id)}>退出候补</button>
                        ) : course.remaining === 0 && canAct && course.waitingCount !== undefined ? (
                          <>
                            <button type="button" className="btn-primary"
                              onClick={() => void handleEnrollAction('join', course.id)}>加入候补</button>
                            <span className="enroll-hint">有空位时按排队顺序自动选课</span>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn-primary"
                            disabled={!canAct || course.remaining <= 0}
                            onClick={() => void handleEnrollAction('enroll', course.id)}
                          >
                            {course.remaining <= 0
                              ? '已满'
                              : !identityToken || !identityInfo
                                ? '请先验证身份'
                                : !viewer
                                  ? '同步个人状态中…'
                                  : '选课'}
                          </button>
                        )}
                      </footer>
                    </article>
                  )
                })}
              </section>
            )}
          </>
        )}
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

/** F15 学生选课前端：不含管理后台操作与完整名单；身份由可替换的识别接口校验。 */
export function EnrollPage() {
  const rawSystem = readSystemParam()
  const systemId = rawSystem ? normalizeShortCode(rawSystem) : null
  if (!rawSystem) return <EnrollLanding />
  if (!systemId) return <EnrollLanding initialInvalid={rawSystem} />
  return <EnrollStudentPage systemId={systemId} />
}
