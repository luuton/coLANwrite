import { useEffect, useMemo, useState } from 'react'
import type { CollabMode } from '@colanwrite/shared'
import type { CollabSession } from '../collab/useCollab.ts'
import { snapshotJsonAt } from '../collab/historyRestore.ts'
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

  return (
    <main className="app-main">
      <EditorPane editor={editor} editable={!replaying && !isReadOnly} loading={loading} />
      <aside className="app-sidebar">
        <PresencePanel peers={collab.status.peers} selfName={selfName} selfColor={selfColor} selfReadOnly={isReadOnly} />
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
        <ExportPanel editor={editor} room={room} editable={!replaying && !isReadOnly} />
        <BackupPanel doc={collab.doc} editor={editor} room={room} isReadOnly={isReadOnly} replaying={replaying} />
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
  )
}
