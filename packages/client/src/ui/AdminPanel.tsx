import { useCallback, useEffect, useState } from 'react'
import {
  adminRooms, adminCloseRoom, adminRemoveRoom, adminRenameRoom, verifyAdminToken,
  loadAdminToken, saveAdminToken,
  type AdminRoom, type AdminStats, type AdminRuntime,
} from '../api/rooms.ts'
import { useDialog } from './Dialog.tsx'
import { REPO_URL } from './SiteFooter.tsx'
import { clientLog } from '../log.ts'

/**
 * 后端管理面板（/admin）。
 *
 * 能力：查看全部房间（含已关闭）、强制关闭任意房间、删除记录、查看运行时指标。
 * 鉴权：管理接口需要 ADMIN_TOKEN；令牌存在 localStorage 仅为本机方便。
 */
export function AdminPanel() {
  const dialog = useDialog()
  const [token, setToken] = useState<string>(() => loadAdminToken())
  const [tokenInput, setTokenInput] = useState('')
  const [authed, setAuthed] = useState<boolean>(false)
  const [authError, setAuthError] = useState<string | null>(null)

  const [rooms, setRooms] = useState<AdminRoom[]>([])
  const [stats, setStats] = useState<AdminStats | null>(null)
  const [runtime, setRuntime] = useState<AdminRuntime | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [auto, setAuto] = useState(true)

  const refresh = useCallback(async (t: string) => {
    if (!t) return
    setLoading(true)
    try {
      const d = await adminRooms(t)
      setRooms(d.rooms)
      setStats(d.stats)
      setRuntime(d.runtime)
      setError(null)
      setAuthed(true)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      clientLog.warn('admin-refresh-failed', msg)
      if (msg.includes('401')) {
        setAuthed(false)
        setAuthError('令牌无效或已过期（服务重启后随机令牌会变化）')
      } else {
        setError(msg)
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void refresh(token) }, [refresh, token])

  useEffect(() => {
    if (!auto || !authed) return
    const iv = window.setInterval(() => { void refresh(token) }, 5000)
    return () => window.clearInterval(iv)
  }, [auto, authed, refresh, token])

  const login = async (): Promise<void> => {
    const t = tokenInput.trim()
    if (!t) { setAuthError('请输入管理令牌'); return }
    const ok = await verifyAdminToken(t)
    if (!ok) {
      clientLog.warn('admin-login-failed')
      setAuthError('令牌无效')
      return
    }
    setAuthError(null)
    saveAdminToken(t)
    setToken(t)
    setTokenInput('')
  }

  const logout = (): void => {
    saveAdminToken('')
    setToken('')
    setAuthed(false)
    setRooms([])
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
      await adminCloseRoom(code, token)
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
      description: '将从列表移除该房间，并同时删除服务器上的文档文件，此操作不可恢复。',
      confirmText: '删除',
      danger: true,
    })
    if (!ok) return
    setBusy(code)
    try {
      await adminRemoveRoom(code, token)
      await refresh(token)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      clientLog.warn('admin-remove-failed', msg)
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
      await adminRenameRoom(code, t, token)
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
      <div className="admin-panel">
        <header className="admin-header"><h1>后端管理</h1></header>
        <section className="lobby-card">
          <h2>管理令牌</h2>
          <p className="lobby-hint">
            服务启动时会打印令牌；也可以用 <code>ADMIN_TOKEN</code> 环境变量或启动参数 <code>--admin-token</code> 自定义。令牌至少 8 个字符。
          </p>
          <div className="lobby-row">
            <input
              className="room-input"
              type="password"
              value={tokenInput}
              onChange={(e) => { setTokenInput(e.target.value); setAuthError(null) }}
              onKeyDown={(e) => { if (e.key === 'Enter') void login() }}
              placeholder="粘贴管理令牌"
              aria-label="管理令牌"
            />
            <button type="button" className="btn-primary" onClick={() => void login()}>登录</button>
          </div>
          {authError && <p className="field-error" role="alert">{authError}</p>}
        </section>
      </div>
    )
  }

  return (
    <div className="admin-panel">
      <header className="admin-header">
        <h1>后端管理</h1>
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
            {loading ? '刷新中…' : '刷新'}
          </button>
          <button type="button" className="btn-ghost" onClick={logout}>退出</button>
        </div>
      </header>

      {error && <p className="field-error" role="alert">{error}</p>}

      {stats && (
        <dl className="admin-stats">
          <div><dt>房间总数</dt><dd>{stats.total}</dd></div>
          <div><dt>活跃</dt><dd className="is-ok">{stats.active}</dd></div>
          <div><dt>已关闭</dt><dd className="is-muted">{stats.closed}</dd></div>
          <div><dt>在线总人数</dt><dd>{stats.users}</dd></div>
          {runtime && <div><dt>运行时长</dt><dd>{fmtUptime(runtime.uptimeSec)}</dd></div>}
          {runtime && <div><dt>内存 RSS</dt><dd>{runtime.rssMB} MB</dd></div>}
          {runtime && <div><dt>磁盘占用</dt><dd>{fmtBytes(runtime.diskBytes)}</dd></div>}
        </dl>
      )}

      <div className="admin-table-wrap">
        <table className="admin-table">
          <thead>
            <tr>
              <th>短码</th><th>标题</th><th>状态</th><th>在线</th>
              <th>磁盘</th><th>口令</th><th>创建</th><th>更新</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            {rooms.length === 0 ? (
              <tr><td colSpan={9} className="admin-empty">暂无房间</td></tr>
            ) : rooms.map((r) => (
              <tr key={r.code} className={r.closed ? 'is-closed' : ''}>
                <td className="mono">{r.code}</td>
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
                    disabled={busy === r.code}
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

      <p className="admin-note">
        强制关闭会断开该房间所有在线用户；删除只移除注册记录，磁盘上的文档数据保留。
        管理接口需令牌，令牌不会泄露给普通接口。
      </p>
    </div>
  )
}
