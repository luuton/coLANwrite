import { useEffect, useState, type ComponentType } from 'react'
import type { RoomKind } from '@colanwrite/shared'

type Route = { label: string; load: () => Promise<ComponentType> }
const collect: Route = { label: '收集表', load: () => import('./Collect/CollectPage.tsx').then(m => m.CollectPage) }

// 保持页面按需加载，Workbox 在安装时另行缓存全部分片供离线使用。
export const pages = new Map<string, Route>([
  ['/admin', { label: '管理面板', load: () => import('./AdminPanel.tsx').then(m => m.AdminPanel) }],
  ['/guide', { label: '使用指南', load: () => import('./Guide.tsx').then(m => m.Guide) }],
  ['/status', { label: '服务状态', load: () => import('./StatusPage.tsx').then(m => m.StatusPage) }],
  ['/enroll/admin', { label: '管理后台', load: () => import('./Enroll/EnrollAdminPage.tsx').then(m => m.EnrollAdminPage) }],
  ['/enroll', { label: '选课系统', load: () => import('./Enroll/EnrollPage.tsx').then(m => m.EnrollPage) }],
  ['/collect', collect],
  ['/collect/new', collect],
])

type WorkspaceModule = typeof import('./DocWorkspace.tsx') | typeof import('./Sheet/SheetWorkspace.tsx')
export const workspaces: Record<RoomKind, () => Promise<WorkspaceModule>> = {
  doc: () => import('./DocWorkspace.tsx'),
  sheet: () => import('./Sheet/SheetWorkspace.tsx'),
}

type LoadResult<T> = { load: () => Promise<T> } & ({ value: T } | { error: unknown })

// 缓存命中时立即显示页面，避免 Suspense 在快速加载时仍保留占位画面。
// 中途离开或切换工作区时忽略过期结果，加载失败交给现有错误边界处理。
export function usePageModule<T>(load?: () => Promise<T>): T | undefined {
  const [result, setResult] = useState<LoadResult<T>>()
  useEffect(() => {
    if (!load || result?.load === load) return
    let active = true
    load().then(
      value => { if (active) setResult({ load, value }) },
      error => { if (active) setResult({ load, error }) },
    )
    return () => { active = false }
  }, [load, result])
  if (!result || result.load !== load) return
  if ('error' in result) throw result.error
  return result.value
}
