import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode,
} from 'react'
import { resolveBackend } from '@colanwrite/shared'
import { checkServer } from '../api/rooms.ts'
import { BackendPanel } from './BackendPanel.tsx'
import { BrandMark } from './BrandMark.tsx'
import { Icon } from './LobbyIcons.tsx'
import { REPO_URL } from './SiteFooter.tsx'
import { WorkspaceIcon } from './WorkspaceIcon.tsx'
import { assignWithBackend, withBackendQuery } from './navigation.ts'

const RAIL_COLLAPSED_KEY = 'colanwrite:desk-rail-collapsed'

export type WorkbenchSection = 'workspace' | 'my' | 'collect' | 'enroll'

interface WorkbenchShellProps {
  active?: WorkbenchSection
  onCreate: () => void
  creating?: boolean
  createDisabled?: boolean
  /** 不传时由侧栏自行探测一次服务状态；工作台已有状态时直接复用。 */
  serverOk?: boolean | null
  /** 工作台在本页切换「工作台 / 我创建的」；不传则作为跨页链接。 */
  onSelectList?: (owned: boolean) => void
  className?: string
  children: ReactNode
}

interface WorkbenchMenuContextValue {
  openMenu: () => void
  closeMenu: () => void
}

const WorkbenchMenuContext = createContext<WorkbenchMenuContextValue | null>(null)

function readRailCollapsed(): boolean {
  try {
    return localStorage.getItem(RAIL_COLLAPSED_KEY) === '1'
  } catch {
    return false
  }
}

/** 移动端页内标题栏使用：打开共享的导航抽屉。 */
export function WorkbenchMenuButton() {
  const menu = useContext(WorkbenchMenuContext)
  if (!menu) return null
  return (
    <button type="button" className="desk-menu" onClick={menu.openMenu} aria-label="打开导航" title="打开导航">
      <Icon name="menu" size={22} />
    </button>
  )
}

/** 工作台、收集表管理与选课管理共用同一套左侧导航和移动端抽屉。 */
export function WorkbenchShell({
  active, onCreate, creating = false, createDisabled = false, serverOk,
  onSelectList, className, children,
}: WorkbenchShellProps) {
  const [collapsed, setCollapsed] = useState(readRailCollapsed)
  const [detectedServerOk, setDetectedServerOk] = useState<boolean | null>(null)
  const menuRef = useRef<HTMLDialogElement>(null)

  useEffect(() => {
    try {
      localStorage.setItem(RAIL_COLLAPSED_KEY, collapsed ? '1' : '0')
    } catch { /* 隐私模式下仍可在本次会话内折叠 */ }
  }, [collapsed])

  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key === RAIL_COLLAPSED_KEY) setCollapsed(event.newValue === '1')
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  useEffect(() => {
    if (serverOk !== undefined) return
    let alive = true
    checkServer().then(
      (ok) => { if (alive) setDetectedServerOk(ok) },
      () => { if (alive) setDetectedServerOk(false) },
    )
    return () => { alive = false }
  }, [serverOk])

  const closeMenu = useCallback((): void => {
    menuRef.current?.close()
  }, [])
  const openMenu = useCallback((): void => {
    menuRef.current?.showModal()
  }, [])
  const handleCreateClick = useCallback((): void => {
    closeMenu()
    onCreate()
  }, [closeMenu, onCreate])
  const menuContext = useMemo(() => ({ openMenu, closeMenu }), [openMenu, closeMenu])

  const online = serverOk !== undefined ? serverOk : detectedServerOk
  const backend = resolveBackend()
  const expandedId = 'desk-rail-body'

  const brand = (compact: boolean) => (
    <a
      className="desk-brand"
      href={withBackendQuery('/')}
      aria-label="coLANwrite 工作台"
      title={compact ? '返回工作台' : undefined}
    >
      <BrandMark size={36} />
      <span className="desk-label">coLANwrite</span>
    </a>
  )

  const createButton = (compact: boolean) => (
    <button
      type="button"
      className="btn-primary desk-create"
      onClick={handleCreateClick}
      disabled={createDisabled}
      aria-label={creating ? '正在创建…' : '新建房间'}
      title={compact ? '新建房间' : undefined}
    >
      <Icon name="add" size={20} />
      <span className="desk-label">{creating ? '正在创建…' : '新建房间'}</span>
    </button>
  )

  const navigation = (compact: boolean) => (
    <>
      <nav className="desk-nav" aria-label="工作空间">
        {onSelectList ? (
          <>
            <button
              type="button"
              aria-current={active === 'workspace' ? 'page' : undefined}
              aria-label="工作台"
              title={compact ? '工作台' : undefined}
              onClick={() => { closeMenu(); onSelectList(false) }}
            >
              <Icon name="home" />
              <span className="desk-label">工作台</span>
            </button>
            <button
              type="button"
              aria-current={active === 'my' ? 'page' : undefined}
              aria-label="我创建的"
              title={compact ? '我创建的' : undefined}
              onClick={() => { closeMenu(); onSelectList(true) }}
            >
              <Icon name="folder" />
              <span className="desk-label">我创建的</span>
            </button>
          </>
        ) : (
          <>
            <a
              href={withBackendQuery('/')}
              aria-current={active === 'workspace' ? 'page' : undefined}
              aria-label="工作台"
              title={compact ? '工作台' : undefined}
            >
              <Icon name="home" />
              <span className="desk-label">工作台</span>
            </a>
            <a
              href={withBackendQuery('/?view=mine')}
              aria-current={active === 'my' ? 'page' : undefined}
              aria-label="我创建的"
              title={compact ? '我创建的' : undefined}
            >
              <Icon name="folder" />
              <span className="desk-label">我创建的</span>
            </a>
          </>
        )}
        <h2>应用管理</h2>
        <a
          href={withBackendQuery('/collect')}
          aria-current={active === 'collect' ? 'page' : undefined}
          aria-label="收集表管理"
          title={compact ? '收集表管理' : undefined}
        >
          <Icon name="collect" />
          <span className="desk-label">收集表管理</span>
        </a>
        <a
          href={withBackendQuery('/enroll/admin')}
          aria-current={active === 'enroll' ? 'page' : undefined}
          aria-label="选课管理"
          title={compact ? '选课管理' : undefined}
        >
          <Icon name="enroll" />
          <span className="desk-label">选课管理</span>
        </a>
      </nav>
      <div className="desk-support">
        <nav className="desk-nav" aria-label="帮助与支持">
          <a
            href={withBackendQuery('/guide')}
            aria-label="使用指南"
            title={compact ? '使用指南' : undefined}
          >
            <Icon name="guide" />
            <span className="desk-label">使用指南</span>
          </a>
          <a
            href={withBackendQuery('/status')}
            aria-label="连接诊断"
            title={compact ? '连接诊断' : undefined}
          >
            <Icon name="pulse" />
            <span className="desk-label">连接诊断</span>
          </a>
          <a
            href={REPO_URL}
            target="_blank"
            rel="noreferrer"
            aria-label="GitHub 仓库（新窗口打开）"
            title={compact ? 'GitHub 仓库' : undefined}
          >
            <Icon name="github" />
            <span className="desk-label">GitHub</span>
            <Icon name="upRight" size={14} />
          </a>
        </nav>
        <BackendPanel backend={backend} compact={{ online, onOpen: closeMenu }} />
      </div>
    </>
  )

  return (
    <div
      className={className ? `workbench ${className}` : 'workbench'}
      data-rail={collapsed ? 'collapsed' : 'expanded'}
    >
      <WorkbenchMenuContext.Provider value={menuContext}>
        <aside className="desk-rail" aria-label="主导航">
          {brand(collapsed)}
          <button
            type="button"
            className="desk-rail-toggle"
            aria-expanded={!collapsed}
            aria-controls={expandedId}
            aria-label={collapsed ? '展开侧栏' : '收起侧栏'}
            title={collapsed ? '展开侧栏' : '收起侧栏'}
            onClick={() => setCollapsed((value) => !value)}
          >
            <WorkspaceIcon name="sidebar" size={18} />
            <span className="desk-label">{collapsed ? '展开侧栏' : '收起侧栏'}</span>
          </button>
          {createButton(collapsed)}
          <div className="desk-rail-body" id={expandedId}>
            {navigation(collapsed)}
          </div>
        </aside>

        <dialog
          ref={menuRef}
          className="desk-drawer"
          aria-label="导航菜单"
          onClick={(event) => { if (event.target === menuRef.current) closeMenu() }}
        >
          <div>
            <div className="drawer-heading">
              {brand(false)}
              <button type="button" onClick={closeMenu} aria-label="关闭导航">
                <Icon name="close" />
              </button>
            </div>
            {createButton(false)}
            {navigation(false)}
          </div>
        </dialog>

        <main className="desk-main">{children}</main>
      </WorkbenchMenuContext.Provider>
    </div>
  )
}

/** 收集表 / 选课管理页共用外壳；新建入口复用工作台的创建流程。 */
export function ManagementWorkbench({
  kind, className, children,
}: {
  kind: 'collect' | 'enroll'
  className?: string
  children: ReactNode
}) {
  const handleCreate = useCallback((): void => {
    assignWithBackend('/?new=1')
  }, [])
  return (
    <WorkbenchShell
      active={kind}
      onCreate={handleCreate}
      className={className ? `management-workbench ${className}` : 'management-workbench'}
    >
      {children}
    </WorkbenchShell>
  )
}
