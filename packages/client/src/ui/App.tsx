import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CollabMode } from '@colanwrite/shared'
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
  return fromUrl ?? fromPath ?? null
}

export function App() {
  const { name: userName, color: userColor, setName } = useUserName()
  const [room, setRoom] = useState<string | null>(readInitialRoom)
  const [mode, setMode] = useState<CollabMode>(readInitialMode)

  const collab = useCollab({
    mode,
    room: room ?? '',
    userName,
    enabled: room !== null,
  })

  const self = useMemo(
    () => ({ clientId: collab.doc?.clientID ?? 0, name: userName, color: userColor }),
    [collab.doc, userName, userColor]
  )

  const { editor } = useCollaborativeEditor({
    doc: collab.doc,
    provider: collab.provider,
    user: self,
    editable: true,
  })

  // 把模式写进 URL，刷新后保持；便于分享链接
  useEffect(() => {
    const url = new URL(location.href)
    if (room) url.searchParams.set('room', room)
    else url.searchParams.delete('room')
    url.searchParams.set('mode', mode)
    history.replaceState(null, '', url.toString())
    try { localStorage.setItem(MODE_KEY, mode) } catch { /* ignore */ }
  }, [room, mode])

  const enterRoom = useCallback((code: string) => {
    setRoom(code)
  }, [])

  const leaveRoom = useCallback(() => {
    setRoom(null)
  }, [])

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
          <RoomBar room={room} onJoin={enterRoom} onLeave={leaveRoom} />
        </div>
        <div className="app-header-right">
          <ModeSwitch mode={mode} peerCount={peerCount} onChange={setMode} />
          <input
            className="name-input"
            value={userName}
            onChange={(e) => setName(e.target.value)}
            aria-label="我的显示名"
            title="你的显示名，会出现在其他人的光标上"
          />
        </div>
      </header>

      <StatusBadge status={collab.status} mode={mode} onReconnect={collab.reconnect} />

      <main className="app-main">
        <EditorPane editor={editor} editable loading={loading} />
        <aside className="app-sidebar">
          <PresencePanel peers={collab.status.peers} selfName={userName} selfColor={userColor} />
          <TrafficPanel
            lastUpdateBytes={collab.lastUpdateBytes}
            totalUpdateBytes={collab.totalUpdateBytes}
            persistence={collab.persistence}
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
