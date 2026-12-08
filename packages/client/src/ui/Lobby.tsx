import { useCallback, useEffect, useState } from 'react'
import type { RoomSummary } from '@colanwrite/shared'
import { listRooms, createRoom, checkServer, getRoom, closeRoom, renameRoom } from '../api/rooms.ts'
import { rememberOwnedRoom, getOwnerToken, forgetOwnedRoom, loadOwnedRooms } from '@colanwrite/shared'
import { normalizeShortCode } from '@colanwrite/shared'
import { PwaPanel } from './PwaPanel.tsx'
import { BackendPanel } from './BackendPanel.tsx'
import { resolveBackend } from '@colanwrite/shared'

interface LobbyProps {
  userName: string
  onNameChange: (name: string) => void
  onEnterRoom: (code: string, password?: string) => void
}

/** 首页：选择或创建房间。对应文档 §5.4 的方案 A（房间列表 + 手动短码）。 */
export function Lobby({ userName, onNameChange, onEnterRoom }: LobbyProps) {
  const [rooms, setRooms] = useState<RoomSummary[]>([])
  const [serverOk, setServerOk] = useState<boolean | null>(null)
  const [loading, setLoading] = useState(true)
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [password, setPassword] = useState('')
  const [roomNeedsPassword, setRoomNeedsPassword] = useState(false)
  const [closing, setClosing] = useState<string | null>(null)
  /** 本机创建过的房间码，用于决定是否显示关闭按钮 */
  const [ownedCodes, setOwnedCodes] = useState<string[]>([])

  const refreshOwned = useCallback(() => {
    setOwnedCodes(loadOwnedRooms().map((r) => r.code))
  }, [])

  useEffect(() => { refreshOwned() }, [refreshOwned])

  const refresh = useCallback(async () => {
    setLoading(true)
    const [ok, list] = await Promise.all([checkServer(), listRooms()])
    setServerOk(ok)
    setRooms(list)
    setLoading(false)
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const handleRename = useCallback(async (code: string, current: string) => {
    const token = getOwnerToken(code)
    if (!token) { setError('本机没有该房间的创建凭证，无法修改'); return }
    const next = window.prompt('新的房间标题', current)
    if (next === null) return
    const t = next.trim()
    if (!t) { setError('标题不能为空'); return }
    try {
      await renameRoom(code, t, token)
      await refresh()
    } catch (e) {
      setError('修改失败：' + (e instanceof Error ? e.message : String(e)))
    }
  }, [refresh])


  const handleClose = useCallback(async (code: string) => {
    const token = getOwnerToken(code)
    if (!token) {
      setError('本机没有该房间的创建凭证，无法关闭')
      return
    }
    if (!window.confirm(`确定关闭房间 ${code}？关闭后其他人将无法加入。`)) return

    setClosing(code)
    setError(null)
    try {
      await closeRoom(code, token)
      forgetOwnedRoom(code)
      refreshOwned()
      await refresh()
    } catch (e) {
      setError(`关闭失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setClosing(null)
    }
  }, [refresh, refreshOwned])

  const handleCreate = async (): Promise<void> => {
    setCreating(true)
    setError(null)
    try {
      const room = await createRoom(`${userName} 的房间`, password.trim() || undefined)
      // 记住归属凭证，之后才能关闭这个房间
      if (room.ownerToken) rememberOwnedRoom(room.code, room.ownerToken)
      onEnterRoom(room.code, password.trim() || undefined)
    } catch (e) {
      setError(`创建房间失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setCreating(false)
    }
  }

  const handleJoin = async (): Promise<void> => {
    const normalized = normalizeShortCode(code)
    if (!normalized) {
      setError('请输入 6 位短码（不含 0/O/1/I/L）')
      return
    }
    setError(null)
    // 服务端可用时先确认房间存在，避免进入一个永远空白的房间
    if (serverOk) {
      try {
        const detail = await getRoom(normalized)
        // 房间需要口令但没填
        if (detail.hasPassword && !password.trim()) {
          setRoomNeedsPassword(true)
          setError('该房间需要口令，请输入后重试')
          return
        }
      } catch {
        setError('该房间不存在，请确认短码或让创建者先打开')
        return
      }
    }
    setRoomNeedsPassword(false)
    onEnterRoom(normalized, password.trim() || undefined)
  }

  return (
    <div className="lobby">
      <header className="lobby-header">
        <h1>coLANwrite</h1>
        <p className="lobby-tagline">
          局域网内实时协作，不依赖公网，数据留在你自己的设备上
        </p>
      </header>

      <section className="lobby-card">
        <h2>你的名字</h2>
        <input
          className="name-input name-input-lg"
          value={userName}
          onChange={(e) => onNameChange(e.target.value)}
          aria-label="我的显示名"
          placeholder="显示给其他协作者的名字"
          maxLength={16}
        />
        <p className="lobby-hint">会显示在你的光标上，随时可改。</p>
      </section>

      <BackendPanel backend={resolveBackend()} />

      <section className="lobby-card">
        <h2>加入房间</h2>
        <div className="lobby-row">
          <input
            className="room-input"
            value={code}
            onChange={(e) => { setCode(e.target.value); setError(null) }}
            onKeyDown={(e) => { if (e.key === 'Enter') void handleJoin() }}
            placeholder="6 位短码"
            maxLength={8}
            aria-label="房间短码"
          />
          <button type="button" className="btn-primary" onClick={() => void handleJoin()}>
            加入
          </button>
        </div>
        <input
          className="room-input password-input"
          type="password"
          value={password}
          onChange={(e) => { setPassword(e.target.value); setError(null) }}
          onKeyDown={(e) => { if (e.key === 'Enter') void handleJoin() }}
          placeholder={roomNeedsPassword ? '此房间需要口令' : '房间口令（可留空）'}
          aria-label="房间口令"
          autoComplete="off"
        />
        {error && <p className="field-error" role="alert">{error}</p>}
        {roomNeedsPassword && (
          <p className="lobby-hint">房间设了口令，请输入后点「加入」。</p>
        )}

        <div className="lobby-divider"><span>或</span></div>

        <button
          type="button"
          className="btn-secondary btn-block"
          onClick={() => void handleCreate()}
          disabled={creating || serverOk === false}
        >
          {creating ? '正在创建…' : '新建房间'}
        </button>
        <p className="lobby-hint">
          上方口令框同时用于加入与新建：留空则创建公开房间。
        </p>
        {serverOk === false && (
          <p className="lobby-hint">
            未连接到协同服务。方案 A（P2P）下请直接输入短码加入，
            或使用 <code>npm run dev:full</code> 启动完整服务。
          </p>
        )}
      </section>

      <PwaPanel />

      <section className="lobby-card">
        <header className="panel-header">
          <h2>活跃房间</h2>
          <button type="button" className="btn-ghost" onClick={() => void refresh()}>
            刷新
          </button>
        </header>
        {loading ? (
          <p className="lobby-hint">正在加载…</p>
        ) : rooms.length === 0 ? (
          <p className="lobby-hint">
            {serverOk === false ? '服务端未就绪，无法列出房间。' : '暂无活跃房间，创建一个吧。'}
          </p>
        ) : (
          <ul className="room-list">
            {rooms.map((r) => (
              <li key={r.code} className="room-row">
                <button type="button" className="room-item" onClick={() => onEnterRoom(r.code)}>
                  <span className="room-item-code">{r.code}</span>
                  <span className="room-item-title">{r.title}</span>
                  <span className="room-item-users">
                    {r.hasPassword && <span title="需要口令">🔒 </span>}
                    {r.users} 人在线
                  </span>
                </button>
                {/* 只有本机创建的房间才显示关闭按钮 */}
                {ownedCodes.includes(r.code) && (
                  <>
                    <button
                      type="button"
                      className="room-rename"
                      title="修改标题（仅创建者可用）"
                      onClick={() => void handleRename(r.code, r.title)}
                    >
                      改名
                    </button>
                    <button
                      type="button"
                      className="room-close"
                      title="关闭房间（仅创建者可用）"
                      disabled={closing === r.code}
                      onClick={() => void handleClose(r.code)}
                    >
                      {closing === r.code ? '…' : '关闭'}
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
