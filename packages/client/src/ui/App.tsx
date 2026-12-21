import { Suspense, useCallback, useEffect, useState } from 'react'
import type { CollabMode, RoomKind } from '@colanwrite/shared'
import { isValidShortCode, resolveBackend } from '@colanwrite/shared'
import { rememberRoomProtection, wasRoomProtected } from '../api/rooms.ts'
import { useUserName } from '../hooks/useUserName.ts'
import { useCollab } from '../collab/useCollab.ts'
import type { TemplateId } from './templates.ts'
import { Lobby } from './Lobby.tsx'
import { StatusBadge } from './StatusBadge.tsx'
import { ModeSwitch } from './ModeSwitch.tsx'
import { ThemeToggle } from './ThemeToggle.tsx'
import { RoomBar } from './RoomBar.tsx'
import { BrandMark } from './BrandMark.tsx'
import { PeerAvatar, WorkspaceIcon } from './WorkspaceIcon.tsx'
import {
  LazyAdminPanel,
  LazyCollectPage,
  LazyDocWorkspace,
  LazyEnrollAdminPage,
  LazyEnrollPage,
  LazyGuide,
  LazySheetWorkspace,
  LazyStatusPage,
} from './lazyPages.ts'
import { clientLog } from '../log.ts'
import { useBackendCapabilities, collabEnabled } from '../hooks/useBackendCapabilities.ts'
import { useDialog } from './Dialog.tsx'
import { assignWithBackend, withBackendQuery } from './navigation.ts'

const MODE_KEY = 'colanwrite:mode'
const STANDALONE_PATHS = new Set(['/admin', '/guide', '/status', '/enroll', '/enroll/admin', '/collect', '/collect/new'])

function LazyFallback({ label }: { label: string }) {
  return (
    <div className="editor-loading" role="status" aria-live="polite">{label}</div>
  )
}

function normalizePathname(pathname: string): string {
  const normalized = pathname.replace(/\/+$/, '')
  return normalized || '/'
}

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
  | { code: string; active: false; kind: RoomKind; rejected?: boolean; requiresPassword?: boolean }
  | { code: string; active: true; kind: RoomKind; password?: string; template?: TemplateId }

function readInitialRoom(): RoomTarget | null {
  const pathname = normalizePathname(location.pathname)
  if (STANDALONE_PATHS.has(pathname)) return null
  const params = new URLSearchParams(location.search)
  const fromUrl = params.get('room')
  const fromPath = /^\/r\/([A-Za-z0-9]+)$/.exec(pathname)?.[1]
  const raw = (fromUrl ?? fromPath ?? '').toUpperCase()
  if (!raw) return null

  // URL 里的短码必须先校验：非法短码（含 0/1/O/I/L）会让服务端无法注册房间，
  // 表现为「能进入但房间不出现在列表、人数也不更新」。
  // 这里直接拒绝，让用户回到首页重新输入，而不是进入一个半残状态。
  if (!isValidShortCode(raw)) {
    clientLog.warn('invalid-short-code', raw)
    return null
  }
  const kind: RoomKind = params.get('type') === 'sheet' ? 'sheet' : 'doc'
  return { code: raw, active: false, kind, requiresPassword: params.get('protected') === '1' }
}

export function App() {
  const dialog = useDialog()
  const pathname = normalizePathname(location.pathname)
  const standaloneRoute = STANDALONE_PATHS.has(pathname)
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
  const [toolsVisible, setToolsVisible] = useState(true)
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

  // 电子表格的 P2P 兜底：无对端时 status.synced 可能一直为 false，1.5 秒后按本地就绪处理。
  // 与文档模板注入的就绪条件保持一致；切房、离开或口令重试时复位。
  const [p2pReady, setP2pReady] = useState(false)
  useEffect(() => {
    setP2pReady(false)
    if (!target?.active || target.kind !== 'sheet' || mode !== 'p2p') return
    const timer = window.setTimeout(() => setP2pReady(true), 1500)
    return () => window.clearTimeout(timer)
  }, [mode, target?.active, target?.code, target?.kind])

  const sheetReady = collab.persistence === 'ready'
    && (collab.status.synced || (mode === 'p2p' && p2pReady))

  // 邀请态也要保留房间类型：未入房前刷新页面时不能把电子表格邀请退化为文档。
  const routeRoomKind = target?.kind ?? null

  // 把模式写进 URL，刷新后保持；便于分享链接。
  // 只作用于房间/大厅路由，不能污染 /status、/guide、/collect 等独立页面地址。
  useEffect(() => {
    if (standaloneRoute) return
    const url = new URL(location.href)
    // 旧的 /r/短码 统一转为查询参数，离开房间再刷新时不会重新进入。
    if (url.pathname.startsWith('/r/')) url.pathname = '/'
    if (room) url.searchParams.set('room', room)
    else url.searchParams.delete('room')
    url.searchParams.set('mode', mode)
    if (routeRoomKind === 'sheet') url.searchParams.set('type', 'sheet')
    else url.searchParams.delete('type')
    if (observeOnly) url.searchParams.set('observe', '1')
    else url.searchParams.delete('observe')
    if (protectedP2p) url.searchParams.set('protected', '1')
    else url.searchParams.delete('protected')
    history.replaceState(null, '', url.toString())
    try { localStorage.setItem(MODE_KEY, mode) } catch { /* ignore */ }
  }, [room, mode, protectedP2p, observeOnly, routeRoomKind, standaloneRoute])

  const enterRoom = useCallback(
    (code: string, password?: string, readOnly = false, template?: TemplateId, kind: RoomKind = 'doc') => {
      // 口令只保留在本次会话内，不进入分享链接或浏览器存储。
      if (password) rememberRoomProtection(code, true)
      setObserveOnly(readOnly)
      setTarget({
        code, active: true, password, kind,
        // 模板只属于富文本文档房间；电子表格不使用文档模板。
        template: kind === 'doc' && template && template !== 'blank' ? template : undefined,
      })
    }, []
  )

  const leaveRoom = useCallback(() => {
    setTarget(null)
    setObserveOnly(false)
  }, [])

  // synced 记录是否曾经同步，断线后仍为 true。退出提醒与顶部的当前状态保持一致。
  const needsLeaveWarning = target?.active && collab.status.phase !== 'auth-failed'
    && (collab.status.phase !== 'connected' || !collab.status.synced)
  const requestLeave = useCallback(async (): Promise<void> => {
    if (needsLeaveWarning) {
      const ok = await dialog.confirm({
        title: '离开当前房间？',
        description: '当前协作尚未显示“已同步”，离开会断开连接；未同步到其他成员的内容可能只保留在本机缓存。',
        confirmText: '离开房间',
        danger: true,
      })
      if (!ok) return
    }
    leaveRoom()
  }, [needsLeaveWarning, dialog, leaveRoom])

  const goHome = useCallback(async (): Promise<void> => {
    if (needsLeaveWarning) {
      const ok = await dialog.confirm({
        title: '返回主页？',
        description: '当前协作尚未显示“已同步”，返回主页会离开房间并重新加载页面。',
        confirmText: '返回主页',
        danger: true,
      })
      if (!ok) return
    }
    assignWithBackend('/')
  }, [needsLeaveWarning, dialog])

  const reenterP2pPassword = (): void => {
    if (!target?.active) return
    setTarget({ code: target.code, active: false, kind: target.kind, requiresPassword: true })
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
      setTarget({ code: target.code, active: false, kind: target.kind, rejected: true })
    }
  }, [target, collab.status.phase])

  // 极简路由：/admin 显示后端管理面板，/guide 显示使用指南
  if (pathname === '/admin') {
    return (
      <div className="app-shell">
        <Suspense fallback={<LazyFallback label="正在加载管理面板…" />}>
          <LazyAdminPanel />
        </Suspense>
      </div>
    )
  }

  if (pathname === '/guide') {
    return (
      <div className="app-shell">
        <Suspense fallback={<LazyFallback label="正在加载使用指南…" />}>
          <LazyGuide />
        </Suspense>
      </div>
    )
  }

  if (pathname === '/status') {
    return (
      <div className="app-shell">
        <Suspense fallback={<LazyFallback label="正在加载服务状态…" />}>
          <LazyStatusPage />
        </Suspense>
      </div>
    )
  }

  // 管理后台与选课前端分开：/enroll/admin 独立路由，仅创建者凭证可用
  if (pathname === '/enroll/admin') {
    return (
      <div className="app-shell">
        <Suspense fallback={<LazyFallback label="正在加载管理后台…" />}>
          <LazyEnrollAdminPage />
        </Suspense>
      </div>
    )
  }

  // 收集表 / 选课系统是独立页面，不进入房间或协同编辑器流程
  if (pathname === '/enroll') {
    return (
      <div className="app-shell">
        <Suspense fallback={<LazyFallback label="正在加载选课系统…" />}>
          <LazyEnrollPage />
        </Suspense>
      </div>
    )
  }

  if (pathname === '/collect' || pathname === '/collect/new') {
    return (
      <div className="app-shell">
        <Suspense fallback={<LazyFallback label="正在加载收集表…" />}>
          <LazyCollectPage />
        </Suspense>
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
          onModeChange={changeMode}
          serverDisabled={!canUseServerMode}
          serverDisabledReason="当前服务不支持服务器模式，请使用 P2P 直连"
          invite={target}
          onCancelInvite={leaveRoom}
        />
      </div>
    )
  }

  const peerCount = collab.status.peers.length
  const loading = collab.persistence === 'loading' && !collab.status.synced

  return (
    <div className="app-shell workspace-shell" data-sidebar={toolsVisible ? 'open' : 'closed'}>
      <header className="app-header">
        <h1 className="sr-only">
          {target.kind === 'sheet' ? '电子表格' : '协作文档'} · 房间 {target.code}
        </h1>
        <div className="app-header-left">
          <a className="app-title" href={withBackendQuery('/')} title="返回主页"
            onClick={(e) => { e.preventDefault(); void goHome() }}>
            <BrandMark size={30} />
            <span>coLANwrite</span>
          </a>
          <RoomBar room={target.code} mode={mode} backend={collab.backend} readOnly={isReadOnly}
            requiresPassword={!!target.password} roomKind={target.kind}
            onJoin={enterRoom} onLeave={() => { void requestLeave() }} />
        </div>
        <div className="app-header-right">
          <ThemeToggle />
          <ModeSwitch mode={mode} peerCount={peerCount} onChange={changeMode}
            serverDisabled={!canUseServerMode} serverDisabledReason="当前服务不支持服务器模式，请使用 P2P 直连" />
          <label className="workspace-user">
            <PeerAvatar name={effectiveName} color={userColor} />
            <input
              className="name-input"
              value={userName}
              maxLength={16}
              onChange={(e) => setName(e.target.value)}
              aria-label="我的显示名"
              aria-invalid={nameEmpty ? 'true' : 'false'}
              title={nameEmpty ? '名字不能为空' : '你的显示名，会出现在其他人的光标上'}
            />
          </label>
        </div>
      </header>

      <div className="workspace-status">
        <StatusBadge status={collab.status} mode={mode} onReconnect={collab.reconnect} onLeave={() => { void requestLeave() }}
          serverOrigin={collab.backend?.origin}
          onRetryPassword={protectedP2p ? reenterP2pPassword : undefined} />
        <button type="button" className="workspace-toggle" aria-expanded={toolsVisible}
          aria-controls="workspace-sidebar"
          title={toolsVisible ? '收起侧栏' : '展开侧栏'} onClick={() => setToolsVisible(visible => !visible)}>
          <WorkspaceIcon name="sidebar" />
          <span>{toolsVisible ? '收起侧栏' : '展开侧栏'}</span>
        </button>
      </div>

      <Suspense fallback={<LazyFallback label={target.kind === 'sheet' ? '正在加载表格…' : '正在加载编辑器…'} />}>
        {target.kind === 'sheet' ? (
          <LazySheetWorkspace
            key={`sheet:${target.code}`}
            collab={collab}
            room={target.code}
            loading={loading}
            isReadOnly={isReadOnly}
            selfName={effectiveName}
            selfColor={userColor}
            ready={sheetReady}
            seedInitial={!isReadOnly}
          />
        ) : (
          <LazyDocWorkspace
            key={`doc:${target.code}:${target.template ?? 'none'}`}
            collab={collab}
            room={target.code}
            mode={mode}
            template={target.template}
            loading={loading}
            isReadOnly={isReadOnly}
            selfName={effectiveName}
            selfColor={userColor}
          />
        )}
      </Suspense>
    </div>
  )
}
