import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CollabMode } from '@colanwrite/shared'
import { isValidShortCode, resolveBackend } from '@colanwrite/shared'
import { rememberRoomProtection, wasRoomProtected } from '../api/rooms.ts'
import { useUserName } from '../hooks/useUserName.ts'
import { useCollab } from '../collab/useCollab.ts'
import { snapshotJsonAt } from '../collab/historyRestore.ts'
import { getTemplate, isEmptyDoc, type TemplateId } from './templates.ts'
import { useCollaborativeEditor } from '../editor/useCollaborativeEditor.ts'
import { Lobby } from './Lobby.tsx'
import { EditorPane } from './EditorPane.tsx'
import { StatusBadge } from './StatusBadge.tsx'
import { PresencePanel } from './PresencePanel.tsx'
import { OutlinePanel } from './OutlinePanel.tsx'
import { TrafficPanel } from './TrafficPanel.tsx'
import { ModeSwitch } from './ModeSwitch.tsx'
import { RoomBar } from './RoomBar.tsx'
import { PwaPanel } from './PwaPanel.tsx'
import { HistoryPanel } from './HistoryPanel.tsx'
import { ExportPanel } from './ExportPanel.tsx'
import { BackupPanel } from './BackupPanel.tsx'
import { BackendPanel } from './BackendPanel.tsx'
import { AdminPanel } from './AdminPanel.tsx'
import { BrandMark } from './BrandMark.tsx'
import { REPO_URL } from './SiteFooter.tsx'
import { Guide } from './Guide.tsx'
import { clientLog } from '../log.ts'
import { StatusPage } from './StatusPage.tsx'
import { EnrollPage } from './Enroll/EnrollPage.tsx'
import { EnrollAdminPage } from './Enroll/EnrollAdminPage.tsx'
import { CollectPage } from './Collect/CollectPage.tsx'
import { useBackendCapabilities, collabEnabled } from '../hooks/useBackendCapabilities.ts'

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

// 链接里的房间要先经过大厅的入房检查，未确认之前不要连接协同服务。
type RoomTarget =
  | { code: string; active: false; rejected?: boolean; requiresPassword?: boolean }
  | { code: string; active: true; password?: string }

function readInitialRoom(): RoomTarget | null {
  if (location.pathname === '/admin' || location.pathname === '/guide' || location.pathname === '/status'
    || location.pathname === '/enroll' || location.pathname === '/enroll/admin' || location.pathname === '/collect') return null
  const params = new URLSearchParams(location.search)
  const fromUrl = params.get('room')
  const fromPath = /^\/r\/([A-Za-z0-9]+)$/.exec(location.pathname)?.[1]
  const raw = (fromUrl ?? fromPath ?? '').toUpperCase()
  if (!raw) return null

  // URL 里的短码必须先校验：非法短码（含 0/1/O/I/L）会让服务端无法注册房间，
  // 表现为「能进入但房间不出现在列表、人数也不更新」。
  // 这里直接拒绝，让用户回到首页重新输入，而不是进入一个半残状态。
  if (!isValidShortCode(raw)) {
    clientLog.warn('invalid-short-code', raw)
    return null
  }
  return { code: raw, active: false, requiresPassword: params.get('protected') === '1' }
}

export function App() {
  // name 是输入框原值（可为空），displayName 是实际用于协作的名字
  const { name: userName, displayName: effectiveName, color: userColor, setName } = useUserName()
  // 已经在房间里时不能强制踢出（会丢失编辑状态），只做视觉提示
  const nameEmpty = userName.trim().length === 0
  const [target, setTarget] = useState(readInitialRoom)
  const room = target?.code
  // 请求身份独立于口令和连接状态，重试、刷新和切换模式时都要保留。
  const [observeOnly, setObserveOnly] = useState(() => {
    const v = new URLSearchParams(location.search).get('observe')
    return v === '1' || v === 'true'
  })
  const [mode, setMode] = useState<CollabMode>(readInitialMode)
  const protectedP2p = mode === 'p2p' && !!(target?.active ? target.password : target?.requiresPassword)

  const collab = useCollab({
    mode,
    room: room ?? '',
    userName: effectiveName,
    password: target?.active ? target.password : undefined,
    readOnly: observeOnly,
    enabled: !!target?.active,
  })

  // 后端能力声明：仅信令后端不允许切到服务器模式
  const capabilityOrigin = collab.backend?.origin ?? resolveBackend()?.origin ?? null
  const capabilities = useBackendCapabilities(capabilityOrigin)
  const canUseServerMode = collabEnabled(capabilities.info)

  const isReadOnly = observeOnly || collab.access === 'readonly'
  const self = useMemo(
    () => ({ clientId: collab.doc?.clientID ?? 0, name: effectiveName, color: userColor, readOnly: isReadOnly }),
    [collab.doc, effectiveName, userColor, isReadOnly]
  )

  // 回放历史时切为只读，避免边看历史边改文档导致认知混乱
  const [replaying, setReplaying] = useState(false)
  // 待应用的恢复请求。回放期间编辑器只读，必须等面板退出后再写。
  const [pendingRestore, setPendingRestore] = useState<number | null>(null)
  // 新建房间时选的模板：只存在内存里，不写 URL，所以刷新、邀请链接都不会重复注入
  const [pendingTemplate, setPendingTemplate] = useState<TemplateId | null>(null)
  // P2P 首次进房没有对端，status.synced 可能一直为 false，用计时兜底
  const [p2pTemplateReady, setP2pTemplateReady] = useState(false)

  const { editor } = useCollaborativeEditor({
    doc: collab.doc,
    provider: collab.provider,
    user: self,
    editable: !replaying && !isReadOnly,
  })

  // 恢复到某版本：等回放面板退出、编辑器重新可写之后再写入。
  // 直接在回放态下写会被只读拦掉，所以这里靠 replaying 变化来触发。
  useEffect(() => {
    if (pendingRestore === null || replaying) return
    if (!editor || editor.isDestroyed) return
    const json = collab.history ? snapshotJsonAt(collab.history, pendingRestore) : null
    setPendingRestore(null)
    if (!json) return
    editor.commands.setContent(json)
  }, [pendingRestore, replaying, editor, collab.history])

  // P2P 兜底：没有对端时 synced 不会变 true，给 1.5 秒后按「本地已就绪」处理
  useEffect(() => {
    if (mode !== 'p2p' || !pendingTemplate) return
    const timer = window.setTimeout(() => setP2pTemplateReady(true), 1500)
    return () => window.clearTimeout(timer)
  }, [mode, pendingTemplate, room])

  // 注入模板：本地缓存已加载 + 已同步（P2P 用兜底）+ 文档为空，三者同时满足才写，
  // 已有内容的房间一律跳过，避免把模板塞进写过的文档。
  useEffect(() => {
    if (!pendingTemplate) return
    if (!editor || editor.isDestroyed) return
    if (isReadOnly) {
      setPendingTemplate(null)
      return
    }
    if (collab.persistence !== 'ready') return
    const synced = collab.status.synced || (mode === 'p2p' && p2pTemplateReady)
    if (!synced) return
    const template = getTemplate(pendingTemplate)
    setPendingTemplate(null)
    if (!template?.content) return
    if (!isEmptyDoc(editor.getJSON())) return
    editor.commands.setContent(template.content)
  }, [
    pendingTemplate, editor, isReadOnly, collab.persistence,
    collab.status.synced, mode, p2pTemplateReady,
  ])

  // 把模式写进 URL，刷新后保持；便于分享链接
  useEffect(() => {
    const url = new URL(location.href)
    // 旧的 /r/短码 统一转为查询参数，离开房间再刷新时不会重新进入。
    if (url.pathname.startsWith('/r/')) url.pathname = '/'
    if (room) url.searchParams.set('room', room)
    else url.searchParams.delete('room')
    url.searchParams.set('mode', mode)
    if (observeOnly) url.searchParams.set('observe', '1')
    else url.searchParams.delete('observe')
    if (protectedP2p) url.searchParams.set('protected', '1')
    else url.searchParams.delete('protected')
    history.replaceState(null, '', url.toString())
    try { localStorage.setItem(MODE_KEY, mode) } catch { /* ignore */ }
  }, [room, mode, protectedP2p, observeOnly])

  const enterRoom = useCallback((code: string, password?: string, readOnly = false, template?: TemplateId) => {
    // 口令只保留在本次会话内，不进入分享链接或浏览器存储。
    if (password) rememberRoomProtection(code, true)
    setObserveOnly(readOnly)
    setTarget({ code, active: true, password })
    setPendingTemplate(template && template !== 'blank' ? template : null)
    setP2pTemplateReady(false)
  }, [])

  const leaveRoom = useCallback(() => {
    setTarget(null)
    setObserveOnly(false)
    setReplaying(false)
    setPendingRestore(null)
    setPendingTemplate(null)
    setP2pTemplateReady(false)
  }, [])

  const reenterP2pPassword = (): void => {
    if (!target?.active) return
    setTarget({ code: target.code, active: false, requiresPassword: true })
    setReplaying(false)
  }

  const changeMode = (next: CollabMode): void => {
    // 后端没有协同服务时，服务器模式不可用
    if (next === 'ws' && !canUseServerMode) return
    // 离线打开服务器模式的缓存后，不能用空口令把已有文档发布到 P2P。
    if (next === 'p2p' && target?.active && !target.password && wasRoomProtected(target.code)) {
      reenterP2pPassword()
    }
    setMode(next)
  }

  // 连接仅信令后端时，自动从服务器模式落到 P2P，避免一直停在无法协同的状态
  useEffect(() => {
    if (capabilities.info && !canUseServerMode && mode === 'ws') setMode('p2p')
  }, [capabilities.info, canUseServerMode, mode])

  // 包括离线打开文档后恢复联网、服务端要求重新提供口令的情况。
  useEffect(() => {
    if (target?.active && collab.status.phase === 'auth-failed') {
      setTarget({ code: target.code, active: false, rejected: true })
      setReplaying(false)
    }
  }, [target, collab.status.phase])

  // 极简路由：/admin 显示后端管理面板，/guide 显示使用指南
  if (location.pathname === '/admin') {
    return (
      <div className="app-shell">
        <AdminPanel />
      </div>
    )
  }

  if (location.pathname === '/guide') {
    return (
      <div className="app-shell">
        <Guide />
      </div>
    )
  }

  if (location.pathname === '/status') {
    return (
      <div className="app-shell">
        <StatusPage />
      </div>
    )
  }

  // 管理后台与选课前端分开：/enroll/admin 独立路由，仅创建者凭证可用
  if (location.pathname === '/enroll/admin') {
    return (
      <div className="app-shell">
        <EnrollAdminPage />
      </div>
    )
  }

  // 收集表 / 选课系统是独立页面，不进入房间或协同编辑器流程
  if (location.pathname === '/enroll') {
    return (
      <div className="app-shell">
        <EnrollPage />
      </div>
    )
  }

  if (location.pathname === '/collect') {
    return (
      <div className="app-shell">
        <CollectPage />
      </div>
    )
  }

  if (!target?.active) {
    return (
      <div className="app-shell">
        <Lobby
          key={room ?? 'lobby'}
          userName={userName}
          onNameChange={setName}
          onEnterRoom={enterRoom}
          initialObserveOnly={observeOnly}
          mode={mode}
          invite={target}
          onCancelInvite={leaveRoom}
        />
      </div>
    )
  }

  const peerCount = collab.status.peers.length
  const loading = collab.persistence === 'loading' && !collab.status.synced

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-header-left">
          <h1 className="app-title">
            <BrandMark size={22} />
            <span>coLANwrite</span>
          </h1>
          <RoomBar room={target.code} mode={mode} backend={collab.backend} readOnly={isReadOnly}
            requiresPassword={!!target.password} onJoin={enterRoom} onLeave={leaveRoom} />
        </div>
        <div className="app-header-right">
          <ModeSwitch mode={mode} peerCount={peerCount} onChange={changeMode}
            serverDisabled={!canUseServerMode} serverDisabledReason="当前服务不支持服务器模式，请使用 P2P 直连" />
          <input
            className="name-input"
            value={userName}
            onChange={(e) => setName(e.target.value)}
            aria-label="我的显示名"
            aria-invalid={nameEmpty ? 'true' : 'false'}
            title={nameEmpty ? '名字不能为空' : '你的显示名，会出现在其他人的光标上'}
          />
          <a className="header-repo" href={REPO_URL} target="_blank" rel="noreferrer noopener"
            title="GitHub 开源仓库">
            GitHub <span aria-hidden="true">↗</span>
          </a>
        </div>
      </header>

      <StatusBadge status={collab.status} mode={mode} onReconnect={collab.reconnect} onLeave={leaveRoom}
        serverOrigin={collab.backend?.origin}
        onRetryPassword={protectedP2p ? reenterP2pPassword : undefined} />

      <main className="app-main">
        <EditorPane editor={editor} editable={!replaying && !isReadOnly} loading={loading} />
        <aside className="app-sidebar">
          <PresencePanel peers={collab.status.peers} selfName={effectiveName} selfColor={userColor} selfReadOnly={isReadOnly} />
          <OutlinePanel editor={editor} synced={collab.status.synced} />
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
            onRestore={setPendingRestore}
            canRestore={!isReadOnly}
          />
          <ExportPanel editor={editor} room={target.code} editable={!replaying && !isReadOnly} />
          <BackupPanel doc={collab.doc} editor={editor} room={target.code} isReadOnly={isReadOnly} replaying={replaying} />
          <PwaPanel />
          <section className="help-panel">
            <header className="panel-header"><h2>提示</h2></header>
            <ul>
              <li>使用 P2P 直连时，请等状态显示“已同步”后再停止服务。</li>
              <li>超过 13 人建议切回服务器模式。</li>
              <li>断网后仍可继续编辑，恢复网络会自动合并。</li>
              <li>
                <a className="inline-link" href="/guide">使用指南</a>
                <span aria-hidden="true"> · </span>
                <a className="inline-link" href="/status">连接诊断</a>
                <span aria-hidden="true"> · </span>
                <a className="inline-link" href={REPO_URL} target="_blank" rel="noreferrer noopener">
                  GitHub
                </a>
                <span className="help-version">v{__APP_VERSION__}</span>
              </li>
            </ul>
          </section>
        </aside>
      </main>
    </div>
  )
}
