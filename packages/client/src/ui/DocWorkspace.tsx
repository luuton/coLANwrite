import { Icon } from './LobbyIcons.tsx'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { CollabMode, PeerInfo } from '@colanwrite/shared'
import type { CollabSession } from '../collab/useCollab.ts'
import { snapshotJsonAt } from '../collab/historyRestore.ts'
import { resolveFollowRange } from './followView.ts'
import { scrollRangeIntoView } from './findScroll.ts'
import { getTemplate, isEmptyDoc, type TemplateId } from './templates.ts'
import { useCollaborativeEditor } from '../editor/useCollaborativeEditor.ts'
import { EditorPane } from './EditorPane.tsx'
import { PresencePanel } from './PresencePanel.tsx'
import { OutlinePanel } from './OutlinePanel.tsx'
import { TrafficPanel } from './TrafficPanel.tsx'
import { HistoryPanel } from './HistoryPanel.tsx'
import { ExportPanel } from './ExportPanel.tsx'
import { BackupPanel } from './BackupPanel.tsx'
import { BackendPanel } from './BackendPanel.tsx'
import { PwaPanel } from './PwaPanel.tsx'
import { REPO_URL } from './SiteFooter.tsx'
import { withBackendQuery } from './navigation.ts'

interface DocWorkspaceProps {
  collab: CollabSession
  room: string
  mode: CollabMode
  template?: TemplateId
  loading: boolean
  isReadOnly: boolean
  selfName: string
  selfColor: string
}

/**
 * 富文本文档房间的工作区。
 *
 * 只有 kind === 'doc' 时才挂载：编辑器、模板注入、历史回放/恢复与导入导出
 * 都只写文档结构，绝不能出现在电子表格房间的同一个 Y.Doc 上。
 * 切换房间或离开时由 App 通过 key 重新挂载，本地状态自然复位。
 */
export function DocWorkspace({
  collab, room, mode, template, loading, isReadOnly, selfName, selfColor,
}: DocWorkspaceProps) {
  // 回放历史时切为只读，避免边看历史边改文档导致认知混乱
  const [replaying, setReplaying] = useState(false)
  // 待应用的恢复请求。回放期间编辑器只读，必须等面板退出后再写。
  const [pendingRestore, setPendingRestore] = useState<number | null>(null)
  // 新建房间时选的模板：只存在内存里，不写 URL，所以刷新、邀请链接都不会重复注入
  const [pendingTemplate, setPendingTemplate] = useState<TemplateId | null>(
    () => (template && template !== 'blank' ? template : null)
  )
  // P2P 首次进房没有对端，status.synced 可能一直为 false，用计时兜底
  const [p2pTemplateReady, setP2pTemplateReady] = useState(false)
  // 跟随视角：正在跟随的协作者 clientId；null 表示未跟随
  const [followedClientId, setFollowedClientId] = useState<number | null>(null)

  const followedPeer = useMemo(
    () => (followedClientId === null
      ? null
      : collab.status.peers.find((p) => p.clientId === followedClientId) ?? null),
    [collab.status.peers, followedClientId]
  )

  const self = useMemo(
    () => ({
      clientId: collab.doc?.clientID ?? 0,
      name: selfName,
      color: selfColor,
      readOnly: isReadOnly,
    }),
    [collab.doc, selfName, selfColor, isReadOnly]
  )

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
    const docTemplate = getTemplate(pendingTemplate)
    setPendingTemplate(null)
    if (!docTemplate?.content) return
    if (!isEmptyDoc(editor.getJSON())) return
    editor.commands.setContent(docTemplate.content)
  }, [
    pendingTemplate, editor, isReadOnly, collab.persistence,
    collab.status.synced, mode, p2pTemplateReady,
  ])

  const toggleFollow = useCallback((peer: PeerInfo): void => {
    setFollowedClientId((current) => (current === peer.clientId ? null : peer.clientId))
  }, [])

  const stopFollowing = useCallback((): void => {
    setFollowedClientId(null)
  }, [])

  // 对端离开房间（或断线掉出在线列表）后自动退出跟随，避免停留在不存在的目标上。
  useEffect(() => {
    if (followedClientId !== null && !followedPeer) setFollowedClientId(null)
  }, [followedClientId, followedPeer])

  // Esc 退出跟随；输入法组合期间不抢占按键。
  useEffect(() => {
    if (!followedPeer) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing) return
      setFollowedClientId(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [followedPeer])

  // 跟随视角：对端移动光标/选区（awareness 变化）或远端编辑导致文档变化时，
  // 把目标区间滚进本机可视区。只移动滚动位置，不改本机选区、不抢焦点。
  // 本机用户一旦点击编辑区或滚轮滚动就自动退出，避免继续被拉回对端位置。
  const followPeerId = followedPeer?.clientId ?? null
  useEffect(() => {
    if (!editor || editor.isDestroyed || followPeerId === null || !collab.provider) return
    const awareness = collab.provider.awareness
    const scroller = editor.view.dom.closest('.editor-scroll') as HTMLElement | null
    let stopped = false

    const stopOnUserScroll = (): void => {
      setFollowedClientId(null)
    }
    const stopOnLocalKey = (event: KeyboardEvent): void => {
      if (event.key === 'Shift' || event.key === 'Control' || event.key === 'Alt' || event.key === 'Meta') return
      setFollowedClientId(null)
    }
    const scrollToPeer = (): void => {
      if (stopped || editor.isDestroyed) return
      const range = resolveFollowRange(editor, awareness, followPeerId)
      if (!range) return
      // scrollRangeIntoView 按半开区间 [from, to) 取首尾坐标；折叠光标需要补 1 才非空。
      const end = Math.min(Math.max(range.to, range.from + 1), editor.state.doc.content.size)
      scrollRangeIntoView(editor, range.from, end)
    }
    // 只在对端 awareness 状态真正变化时滚动；忽略本机选区、查找装饰、本地输入等事务，
    // 避免用户用键盘/大纲/查找定位后立即被拉回对端位置。
    let lastPeerCursor = ''
    const onAwarenessChange = (): void => {
      const states = awareness.getStates() as Map<number, { cursor?: unknown; selection?: unknown }>
      const peerState = states.get(followPeerId)
      const cursorKey = JSON.stringify(peerState?.cursor ?? peerState?.selection ?? null)
      if (cursorKey === lastPeerCursor) return
      const hadPrevious = lastPeerCursor !== ''
      lastPeerCursor = cursorKey
      if (hadPrevious) scrollToPeer()
    }
    const initialPeer = (awareness.getStates() as Map<number, { cursor?: unknown; selection?: unknown }>).get(followPeerId)
    lastPeerCursor = JSON.stringify(initialPeer?.cursor ?? initialPeer?.selection ?? null)

    scrollToPeer()
    awareness.on('change', onAwarenessChange)
    scroller?.addEventListener('pointerdown', stopOnUserScroll)
    scroller?.addEventListener('wheel', stopOnUserScroll, { passive: true })
    scroller?.addEventListener('keydown', stopOnLocalKey)

    return () => {
      stopped = true
      awareness.off('change', onAwarenessChange)
      scroller?.removeEventListener('pointerdown', stopOnUserScroll)
      scroller?.removeEventListener('wheel', stopOnUserScroll)
      scroller?.removeEventListener('keydown', stopOnLocalKey)
    }
  }, [editor, followPeerId, collab.provider])

  return (
    <main className="app-main">
      <EditorPane
        editor={editor}
        doc={collab.doc}
        author={selfName}
        editable={!replaying && !isReadOnly}
        loading={loading}
        room={room}
        followName={followedPeer?.name ?? null}
        onStopFollow={stopFollowing}
      />
      <aside className="app-sidebar" id="workspace-sidebar">
        <PresencePanel
          peers={collab.status.peers}
          selfName={selfName}
          selfColor={selfColor}
          selfReadOnly={isReadOnly}
          mode={mode}
          followedClientId={followedPeer?.clientId ?? null}
          onToggleFollow={toggleFollow}
        />
        <OutlinePanel editor={editor} synced={collab.status.synced} />
        <HistoryPanel
          history={collab.history}
          historySize={collab.historySize}
          onReplayModeChange={setReplaying}
          onRestore={setPendingRestore}
          canRestore={!isReadOnly}
        />
        <ExportPanel editor={editor} room={room} editable={!replaying && !isReadOnly} />
        <BackupPanel doc={collab.doc} editor={editor} room={room} isReadOnly={isReadOnly} replaying={replaying} />
        <BackendPanel backend={collab.backend} />
        <TrafficPanel
          lastUpdateBytes={collab.lastUpdateBytes}
          totalUpdateBytes={collab.totalUpdateBytes}
          persistence={collab.persistence}
        />
        <PwaPanel />
        <section className="help-panel">
          <header className="panel-header"><h2><Icon name="guide" size={17} /> 提示</h2></header>
          <ul>
            <li>使用 P2P 直连时，请等状态显示“已同步”后再停止服务。</li>
            <li>超过 13 人建议切回服务器模式。</li>
            <li>断网后仍可继续编辑，恢复网络会自动合并。</li>
            <li>
              <a className="inline-link" href={withBackendQuery('/guide')}>使用指南</a>
              <span aria-hidden="true"> · </span>
              <a className="inline-link" href={withBackendQuery('/status')}>连接诊断</a>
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
  )
}
