import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CollabMode } from '@colanwrite/shared'
import { isValidShortCode } from '@colanwrite/shared'
import { useUserName } from '../hooks/useUserName.ts'
import { useCollab } from '../collab/useCollab.ts'
import { useCollaborativeEditor } from '../editor/useCollaborativeEditor.ts'
import { Lobby } from './Lobby.tsx'
import { EditorPane } from './EditorPane.tsx'
import { StatusBadge } from './StatusBadge.tsx'
import { PresencePanel } from './PresencePanel.tsx'
import { TrafficPanel } from './TrafficPanel.tsx'
import { ModeSwitch } from './ModeSwitch.tsx'
import { RoomBar } from './RoomBar.tsx'
import { PwaPanel } from './PwaPanel.tsx'
import { HistoryPanel } from './HistoryPanel.tsx'
import { BackendPanel } from './BackendPanel.tsx'
import { AdminPanel } from './AdminPanel.tsx'

const MODE_KEY = 'colanwrite:mode'

function readInitialMode(): CollabMode {
  // 支持 ?mode=p2p 直接指定，便于演示时快速切换
  const fromUrl = new URLSearchParams(location.search).get('mode')
  if (fromUrl === 'p2p' || fromUrl === 'ws') return fromUrl
  try {
    const saved = localStorage.getItem(MODE_KEY)
    if (saved === 'p2p' || saved === 'ws') return saved
  } catch { /* ignore */ }
  return 'ws'
}

function readInitialRoom(): string | null {
  const fromUrl = new URLSearchParams(location.search).get('room')
  const fromPath = /^\/r\/([A-Za-z0-9]+)$/.exec(location.pathname)?.[1]
  const raw = (fromUrl ?? fromPath ?? '').toUpperCase()
  if (!raw) return null

  // URL 里的短码必须先校验：非法短码（含 0/1/O/I/L）会让服务端无法注册房间，
  // 表现为「能进入但房间不出现在列表、人数也不更新」。
  // 这里直接拒绝，让用户回到首页重新输入，而不是进入一个半残状态。
  if (!isValidShortCode(raw)) {
    console.warn('[room] URL 中的短码不合法，已忽略:', raw)
    return null
  }
  return raw
}

export function App() {
  // name 是输入框原值（可为空），displayName 是实际用于协作的名字
  const { name: userName, displayName: effectiveName, color: userColor, setName } = useUserName()
  // 已经在房间里时不能强制踢出（会丢失编辑状态），只做视觉提示
  const nameEmpty = userName.trim().length === 0
  const [room, setRoom] = useState<string | null>(readInitialRoom)
  // 房间口令只存在内存里，不写 localStorage——避免明文落盘
  const [roomPassword, setRoomPassword] = useState<string | undefined>(undefined)
  const [observeOnly, setObserveOnly] = useState<boolean>(() => {
    const v = new URLSearchParams(location.search).get('observe')
    return v === '1' || v === 'true'
  })
  const [mode, setMode] = useState<CollabMode>(readInitialMode)

  const collab = useCollab({
    mode,
    room: room ?? '',
    userName: effectiveName,
    password: roomPassword,
    readOnly: observeOnly,
    enabled: room !== null,
  })

  const self = useMemo(
    () => ({ clientId: collab.doc?.clientID ?? 0, name: effectiveName, color: userColor, readOnly: collab.access === 'readonly' }),
    [collab.doc, effectiveName, userColor, collab.access]
  )

  // 回放历史时切为只读，避免边看历史边改文档导致认知混乱
  const [replaying, setReplaying] = useState(false)
  const isReadOnly = collab.access === 'readonly'

  const { editor } = useCollaborativeEditor({
    doc: collab.doc,
    provider: collab.provider,
    user: self,
    editable: !replaying,
  })

  // 把模式写进 URL，刷新后保持；便于分享链接
  useEffect(() => {
    const url = new URL(location.href)
    if (room) url.searchParams.set('room', room)
    else url.searchParams.delete('room')
    url.searchParams.set('mode', mode)
    if (observeOnly) url.searchParams.set('observe', '1')
    else url.searchParams.delete('observe')
    history.replaceState(null, '', url.toString())
    try { localStorage.setItem(MODE_KEY, mode) } catch { /* ignore */ }
  }, [room, mode, observeOnly])

  const enterRoom = useCallback((code: string, password?: string, readOnly?: boolean) => {
    setRoom(code)
    setRoomPassword(password)
    setObserveOnly(readOnly === true)
  }, [])

  const leaveRoom = useCallback(() => {
    setRoom(null)
    setRoomPassword(undefined)
    setObserveOnly(false)
  }, [])

  // 极简路由：/admin 显示后端管理面板
  if (location.pathname === '/admin') {
    return (
      <div className="app-shell">
        <AdminPanel />
      </div>
    )
  }

  if (!room) {
    return (
      <div className="app-shell">
        <Lobby userName={userName} onNameChange={setName} onEnterRoom={enterRoom} />
      </div>
    )
  }

  const peerCount = collab.status.peers.length
  const loading = collab.persistence === 'loading' && !collab.status.synced

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-header-left">
          <h1 className="app-title">coLANwrite</h1>
          <RoomBar room={room} readOnly={isReadOnly} onJoin={enterRoom} onLeave={leaveRoom} />
        </div>
        <div className="app-header-right">
          <ModeSwitch mode={mode} peerCount={peerCount} onChange={setMode} />
          <input
            className="name-input"
            value={userName}
            onChange={(e) => setName(e.target.value)}
            aria-label="我的显示名"
            aria-invalid={nameEmpty ? 'true' : 'false'}
            title={nameEmpty ? '名字不能为空' : '你的显示名，会出现在其他人的光标上'}
          />
        </div>
      </header>

      <StatusBadge status={collab.status} mode={mode} onReconnect={collab.reconnect} onLeave={leaveRoom} />

      <main className="app-main">
        <EditorPane editor={editor} editable={!replaying && !isReadOnly} loading={loading} />
        <aside className="app-sidebar">
          <PresencePanel peers={collab.status.peers} selfName={effectiveName} selfColor={userColor} selfReadOnly={isReadOnly} />
          <BackendPanel backend={collab.backend} />
          <TrafficPanel
            lastUpdateBytes={collab.lastUpdateBytes}
            totalUpdateBytes={collab.totalUpdateBytes}
            persistence={collab.persistence}
          />
          <HistoryPanel
            history={collab.history}
            historySize={collab.historySize}
            onReplayModeChange={setReplaying}
          />
          <PwaPanel />
          <section className="help-panel">
            <header className="panel-header"><h2>提示</h2></header>
            <ul>
              <li>P2P 演示请等状态显示"已同步"后再关闭服务器。</li>
              <li>超过 13 人建议切回服务器模式。</li>
              <li>断网后仍可继续编辑，恢复网络会自动合并。</li>
            </ul>
          </section>
        </aside>
      </main>
    </div>
  )
}
