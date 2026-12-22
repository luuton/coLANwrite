import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { resolveCredentialOrigin } from '@colanwrite/shared'
import {
  adminRooms, adminCloseRoom, adminRemoveRoom, adminRenameRoom,
  adminRemoveCollectForm, adminRemoveEnrollSystem, verifyAdminToken,
  loadAdminToken, saveAdminToken, RoomApiError,
  type AdminRoom, type AdminCollectForm, type AdminEnrollSystem, type AdminStats, type AdminRuntime,
} from '../api/rooms.ts'
import { ManagementNav } from './ManagementPageHeader.tsx'
import { Icon } from './LobbyIcons.tsx'
import { useDialog } from './Dialog.tsx'
import { AuditPanel } from './AuditPanel.tsx'
import { fetchAdminAudit } from '../api/audit.ts'
import { REPO_URL } from './SiteFooter.tsx'
import { clientLog } from '../log.ts'

/**
 * 后端管理面板（/admin）。
 *
 * 能力：查看全部文档房间（含已关闭）、强制关闭/删除房间，查看并删除收集表与选课系统，
 * 以及运行时指标。收集表/选课系统属于统一短码命名空间下的「应用房间」。
 * 鉴权：管理接口需要 ADMIN_TOKEN；令牌仅保存在 sessionStorage（当前标签页会话），关闭标签页后需重新输入。
 */
export function AdminPanel() {
  const dialog = useDialog()
  const [initialOrigin] = useState<string | null>(() => resolveCredentialOrigin())
  const [token, setToken] = useState<string>(() => loadAdminToken(initialOrigin ?? undefined))
  const [tokenOrigin, setTokenOrigin] = useState<string | null>(initialOrigin)
  const activeTokenRef = useRef<string>(token)
  const sessionEpochRef = useRef(0)
  const [tokenInput, setTokenInput] = useState('')
  const [authed, setAuthed] = useState<boolean>(false)
  const [authError, setAuthError] = useState<string | null>(null)
  const [loginBusy, setLoginBusy] = useState(false)

  const [rooms, setRooms] = useState<AdminRoom[]>([])
  const [collectForms, setCollectForms] = useState<AdminCollectForm[]>([])
  const [enrollSystems, setEnrollSystems] = useState<AdminEnrollSystem[]>([])
  const [stats, setStats] = useState<AdminStats | null>(null)
  const [runtime, setRuntime] = useState<AdminRuntime | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [auto, setAuto] = useState(true)
  const [query, setQuery] = useState('')
  const trimmedQuery = query.trim().toLowerCase()
  const filteredRooms = useMemo(() => trimmedQuery
    ? rooms.filter((r) => r.code.toLowerCase().includes(trimmedQuery) || r.title.toLowerCase().includes(trimmedQuery))
    : rooms, [rooms, trimmedQuery])
  const filteredCollectForms = useMemo(() => trimmedQuery
    ? collectForms.filter((form) => form.id.toLowerCase().includes(trimmedQuery) || form.title.toLowerCase().includes(trimmedQuery))
    : collectForms, [collectForms, trimmedQuery])
  const filteredEnrollSystems = useMemo(() => trimmedQuery
    ? enrollSystems.filter((system) => system.id.toLowerCase().includes(trimmedQuery) || system.title.toLowerCase().includes(trimmedQuery))
    : enrollSystems, [enrollSystems, trimmedQuery])

  const refresh = useCallback(async (t: string) => {
    if (!t || t !== activeTokenRef.current) return
    const epoch = sessionEpochRef.current
    setLoading(true)
    try {
      const d = await adminRooms(t, tokenOrigin ?? undefined)
      if (epoch !== sessionEpochRef.current || t !== activeTokenRef.current) return
      setRooms(d.rooms)
      setCollectForms(d.collectForms ?? [])
      setEnrollSystems(d.enrollSystems ?? [])
      setStats(d.stats)
      setRuntime(d.runtime)
      setError(null)
      setAuthed(true)
    } catch (e) {
      if (epoch !== sessionEpochRef.current || t !== activeTokenRef.current) return
      const msg = e instanceof Error ? e.message : String(e)
      clientLog.warn('admin-refresh-failed', msg)
      if (e instanceof RoomApiError && (e.status === 401 || e.status === 403)) {
        setAuthed(false)
        setAuthError('令牌无效或已过期，请重新输入')
      } else if (e instanceof RoomApiError && e.status === 429) {
        setError('请求过于频繁，请稍后再试。')
      } else {
        setError(`无法刷新管理数据：${msg}`)
      }
    } finally {
      if (epoch === sessionEpochRef.current) setLoading(false)
    }
  }, [tokenOrigin])

  useEffect(() => { void refresh(token) }, [refresh, token])

  useEffect(() => {
    if (!auto || !authed) return
    const iv = window.setInterval(() => { void refresh(token) }, 5000)
    return () => window.clearInterval(iv)
  }, [auto, authed, refresh, token])

  const login = async (): Promise<void> => {
    if (loginBusy) return
    const t = tokenInput.trim()
    if (!t) { setAuthError('请输入管理令牌'); return }
    const loginOrigin = resolveCredentialOrigin()
    setLoginBusy(true)
    setAuthError(null)
    setError(null)
    try {
      const ok = await verifyAdminToken(t, loginOrigin ?? undefined)
      if (!ok) {
        clientLog.warn('admin-login-failed')
        setAuthError('令牌无效或已过期')
        return
      }
      sessionEpochRef.current += 1
      activeTokenRef.current = t
      setTokenOrigin(loginOrigin)
      saveAdminToken(t, loginOrigin ?? undefined)
      setToken(t)
      setTokenInput('')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      clientLog.warn('admin-login-failed', msg)
      if (e instanceof RoomApiError && e.status === 429) {
        setAuthError('登录尝试过于频繁，请稍后再试')
      } else if (e instanceof RoomApiError && e.status >= 500) {
        setAuthError(`服务暂时不可用（${e.status}），请稍后重试`)
      } else {
        setAuthError(`无法连接管理服务：${msg}`)
      }
    } finally {
      setLoginBusy(false)
    }
  }

  const logout = (): void => {
    sessionEpochRef.current += 1
    activeTokenRef.current = ''
    saveAdminToken('', tokenOrigin ?? undefined)
    setTokenOrigin(null)
    setToken('')
    setAuthed(false)
    setAuthError(null)
    setError(null)
    setRooms([])
    setCollectForms([])
    setEnrollSystems([])
    setStats(null)
    setRuntime(null)
  }

  const forceClose = async (code: string): Promise<void> => {
    const ok = await dialog.confirm({
      title: '强制关闭房间 ' + code + '？',
      description: '该房间所有在线用户将被立即断开，之后无法再加入。',
      confirmText: '强制关闭',
      danger: true,
    })
    if (!ok) return
    setBusy(code)
    try {
      await adminCloseRoom(code, token, tokenOrigin ?? undefined)
      await refresh(token)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      clientLog.warn('admin-close-failed', msg)
      setError(msg)
    } finally { setBusy(null) }
  }

  const remove = async (code: string): Promise<void> => {
    const ok = await dialog.confirm({
      title: '删除房间 ' + code + '？',
      description: '将从列表移除该房间，并同时删除对应的文档数据，此操作不可恢复。',
      confirmText: '删除',
      danger: true,
    })
    if (!ok) return
    setBusy(code)
    try {
      await adminRemoveRoom(code, token, tokenOrigin ?? undefined)
      await refresh(token)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      clientLog.warn('admin-remove-failed', msg)
      setError(msg)
    } finally { setBusy(null) }
  }

  const removeCollect = async (form: AdminCollectForm): Promise<void> => {
    const ok = await dialog.confirm({
      title: '删除收集表 ' + form.id + '？',
      description: `将删除「${form.title}」的全部填写数据，此操作不可恢复。`,
      confirmText: '删除收集表',
      danger: true,
    })
    if (!ok) return
    setBusy('collect:' + form.id)
    try {
      await adminRemoveCollectForm(form.id, token, tokenOrigin ?? undefined)
      await refresh(token)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      clientLog.warn('admin-collect-remove-failed', msg)
      setError(msg)
    } finally { setBusy(null) }
  }

  const removeEnroll = async (system: AdminEnrollSystem): Promise<void> => {
    const ok = await dialog.confirm({
      title: '删除选课系统 ' + system.id + '？',
      description: `将删除「${system.title}」的全部课程、已选名单与名额状态（${system.courseCount} 门课程、${system.enrolledCount} 条选课记录），此操作不可恢复。`,
      confirmText: '删除选课系统',
      danger: true,
    })
    if (!ok) return
    setBusy('enroll:' + system.id)
    try {
      await adminRemoveEnrollSystem(system.id, token, tokenOrigin ?? undefined)
      await refresh(token)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      clientLog.warn('admin-enroll-remove-failed', msg)
      setError(msg)
    } finally { setBusy(null) }
  }

  const fmtBytes = (n: number): string => {
    if (n <= 0) return '—'
    if (n < 1024) return n + ' B'
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'
    return (n / 1048576).toFixed(2) + ' MB'
  }

  const fmtDateTime = (ts: number): string => {
    const d = new Date(ts)
    const p2 = (n: number): string => String(n).padStart(2, '0')
    return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes())
  }

  const rename = async (code: string, current: string): Promise<void> => {
    const next = await dialog.prompt({
      title: '修改房间标题',
      defaultValue: current,
      requireNonEmpty: true,
      maxLength: 80,
    })
    if (next === null) return
    const t = next.trim()
    if (!t) { setError('标题不能为空'); return }
    setBusy(code)
    try {
      await adminRenameRoom(code, t, token, tokenOrigin ?? undefined)
      await refresh(token)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      clientLog.warn('admin-rename-failed', msg)
      setError(msg)
    } finally { setBusy(null) }
  }

  const fmtUptime = (sec: number): string => {
    const h = Math.floor(sec / 3600)
    const m = Math.floor((sec % 3600) / 60)
    return h > 0 ? h + 'h' + m + 'm' : m + 'm'
  }

  if (!authed) {
    return (
      <main className="admin-panel admin-login">
        <ManagementNav links={[{ href: '/', label: '工作台' }]} />
        <section className="lobby-card">
          <header className="admin-header">
            <div className="management-lock"><Icon name="lock" size={31} /></div>
            <h1>管理后台</h1>
          </header>
          <p className="lobby-hint">
            请输入服务启动时提供的管理令牌。令牌仅保存在当前标签页，关闭后需重新登录。
          </p>
          <div className="lobby-row">
            <label htmlFor="admin-token">管理令牌</label>
            <input
              id="admin-token"
              className="room-input"
              type="password"
              value={tokenInput}
              onChange={(e) => { setTokenInput(e.target.value); setAuthError(null); setError(null) }}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void login() }}
              placeholder="粘贴管理令牌"
              aria-label="管理令牌"
              disabled={loginBusy}
            />
            <button type="button" className="btn-primary" onClick={() => void login()} disabled={loginBusy}>
              {loginBusy ? '登录中…' : '登录'} <Icon name="arrow" size={18} />
            </button>
          </div>
          {authError && <p className="field-error" role="alert">{authError}</p>}
          {error && <p className="field-error" role="alert">{error}</p>}
        </section>
      </main>
    )
  }

  return (
    <main className="admin-panel">
      <ManagementNav links={[{ href: '/', label: '工作台' }]} />
      <header className="admin-header">
        <h1><Icon name="server" size={25} />管理后台</h1>
        <div className="admin-actions">
          <a className="header-repo" href={REPO_URL} target="_blank" rel="noreferrer noopener"
            title="GitHub 开源仓库">
            GitHub <span aria-hidden="true">↗</span>
          </a>
          <span className="admin-version">v{__APP_VERSION__}</span>
          <label className="admin-auto">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
            自动刷新
          </label>
          <button type="button" className="btn-secondary" onClick={() => void refresh(token)} disabled={loading}>
            <Icon name="refresh" size={16} />{loading ? '刷新中…' : '刷新'}
          </button>
          <button type="button" className="btn-ghost" onClick={logout}>退出</button>
        </div>
      </header>

      {error && <p className="field-error" role="alert">{error}</p>}

      <div className="admin-search">
        <label htmlFor="admin-resource-filter"><Icon name="search" size={17} />筛选资源</label>
        <input
          id="admin-resource-filter"
          className="input room-input"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="按短码或标题筛选房间、收集表、选课系统"
          aria-label="按短码或标题筛选资源"
          autoComplete="off"
          spellCheck={false}
        />
        {query.trim() && (
          <button type="button" className="btn-ghost" onClick={() => setQuery('')}>
            清除
          </button>
        )}
      </div>

      {stats && (
        <dl className="admin-stats">
          <div><dt>房间总数</dt><dd>{stats.total}</dd></div>
          <div><dt>活跃</dt><dd className="is-ok">{stats.active}</dd></div>
          <div><dt>已关闭</dt><dd className="is-muted">{stats.closed}</dd></div>
          <div><dt>在线总人数</dt><dd>{stats.users}</dd></div>
          <div><dt>收集表</dt><dd>{stats.collectForms}</dd></div>
          <div><dt>选课系统</dt><dd>{stats.enrollSystems}</dd></div>
          {runtime && <div><dt>运行时长</dt><dd>{fmtUptime(runtime.uptimeSec)}</dd></div>}
          {runtime && <div><dt>内存占用</dt><dd>{runtime.rssMB} MB</dd></div>}
          {runtime && <div><dt>磁盘占用</dt><dd>{fmtBytes(runtime.diskBytes)}</dd></div>}
        </dl>
      )}

      <div className="admin-table-wrap">
        <table className="admin-table" aria-label="房间列表">
          <thead>
            <tr>
              <th scope="col">短码</th><th scope="col">标题</th><th scope="col">状态</th><th scope="col">在线</th>
              <th scope="col">占用</th><th scope="col">口令</th><th scope="col">创建</th><th scope="col">更新</th><th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            {filteredRooms.length === 0 ? (
              <tr><td colSpan={9} className="admin-empty">{trimmedQuery ? '没有匹配的房间' : '暂无房间'}</td></tr>
            ) : filteredRooms.map((r) => (
              <tr key={r.code} className={r.closed ? 'is-closed' : ''}>
                <td className="mono">
                  {r.code}
                  {r.kind === 'sheet' && <> <span className="chip">表格</span></>}
                  {r.unlisted && <> <span className="chip">不公开</span></>}
                </td>
                <td className="admin-title" title={r.title}>
                  <button
                    type="button"
                    className="admin-title-btn"
                    disabled={r.closed}
                    onClick={() => void rename(r.code, r.title)}
                    title="点击修改标题"
                  >
                    {r.title}
                  </button>
                </td>
                <td>
                  <span className={r.closed ? 'chip chip-closed' : 'chip chip-active'}>
                    {r.closed ? '已关闭' : '活跃'}
                  </span>
                </td>
                <td className="mono">{r.users}</td>
                <td className="mono">{fmtBytes(r.diskBytes)}</td>
                <td>{r.hasPassword ? '有' : '—'}</td>
                <td className="mono">{fmtDateTime(r.createdAt)}</td>
                <td className="mono">{fmtDateTime(r.updatedAt)}</td>
                <td className="admin-ops">
                  {!r.closed && (
                    <button
                      type="button"
                      className="admin-op admin-op-danger"
                      disabled={busy === r.code}
                      onClick={() => void forceClose(r.code)}
                    >
                      {busy === r.code ? '…' : '关闭'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="admin-op"
                    disabled={busy === r.code || !r.closed}
                    title={r.closed ? undefined : '请先关闭房间，断开在线成员后再删除'}
                    onClick={() => void remove(r.code)}
                  >
                    删除
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <section className="admin-app-section" aria-label="收集表管理">
        <h2><Icon name="collect" />收集表</h2>
        <div className="admin-table-wrap">
          <table className="admin-table" aria-label="收集表列表">
            <thead>
              <tr>
                <th scope="col">短码</th><th scope="col">标题</th><th scope="col">字段</th><th scope="col">占用</th>
                <th scope="col">创建</th><th scope="col">更新</th><th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredCollectForms.length === 0 ? (
                <tr><td colSpan={7} className="admin-empty">{trimmedQuery ? '没有匹配的收集表' : '暂无收集表'}</td></tr>
              ) : filteredCollectForms.map((form) => (
                <tr key={form.id}>
                  <td className="mono">{form.id}</td>
                  <td className="admin-title" title={form.title}>{form.title}</td>
                  <td className="mono">{form.columnCount}</td>
                  <td className="mono">{fmtBytes(form.diskBytes)}</td>
                  <td className="mono">{fmtDateTime(form.createdAt)}</td>
                  <td className="mono">{fmtDateTime(form.updatedAt)}</td>
                  <td className="admin-ops">
                    <button
                      type="button"
                      className="admin-op admin-op-danger"
                      disabled={busy === 'collect:' + form.id}
                      onClick={() => void removeCollect(form)}
                    >
                      {busy === 'collect:' + form.id ? '…' : '删除'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="admin-app-section" aria-label="选课系统管理">
        <h2><Icon name="enroll" />选课系统</h2>
        <div className="admin-table-wrap">
          <table className="admin-table" aria-label="选课系统列表">
            <thead>
              <tr>
                <th scope="col">短码</th><th scope="col">标题</th><th scope="col">课程</th><th scope="col">已选人数</th>
                <th scope="col">创建</th><th scope="col">更新</th><th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {filteredEnrollSystems.length === 0 ? (
                <tr><td colSpan={7} className="admin-empty">{trimmedQuery ? '没有匹配的选课系统' : '暂无选课系统'}</td></tr>
              ) : filteredEnrollSystems.map((system) => (
                <tr key={system.id}>
                  <td className="mono">{system.id}</td>
                  <td className="admin-title" title={system.title}>{system.title}</td>
                  <td className="mono">{system.courseCount}</td>
                  <td className="mono">{system.enrolledCount}</td>
                  <td className="mono">{fmtDateTime(system.createdAt)}</td>
                  <td className="mono">{fmtDateTime(system.updatedAt)}</td>
                  <td className="admin-ops">
                    <button
                      type="button"
                      className="admin-op admin-op-danger"
                      disabled={busy === 'enroll:' + system.id}
                      onClick={() => void removeEnroll(system)}
                    >
                      {busy === 'enroll:' + system.id ? '…' : '删除'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <AuditPanel
        title="操作审计"
        description="最近 200 条房间、收集表、选课与系统管理操作，按时间倒序展示；支持按事件类型、事件名或短码筛选。"
        className="admin-app-section"
        load={(signal) => fetchAdminAudit(token, { limit: 200 }, signal, tokenOrigin ?? undefined)}
        onAuthError={() => {
          setAuthed(false)
          setAuthError('管理令牌无效或已过期，请重新输入')
        }}
      />

      <p className="admin-note">
        强制关闭会断开该房间所有在线用户；活跃房间需先关闭再删除，避免在线成员继续写入已移除房间。删除房间会移除对应文档数据，删除收集表或选课系统会清理其全部数据；这些操作均不可恢复。
        操作审计仅在手动刷新或重新进入本页时更新，不会自动轮询。管理令牌仅供管理员使用，请勿分享给普通成员。
      </p>
    </main>
  )
}
