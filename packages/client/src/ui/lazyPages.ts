import { lazy } from 'react'

// 独立路由页面与房间工作区按需加载，避免首屏主 chunk 包含编辑器/表格/管理后台等重依赖。
// 均通过 .then 包装 named export，保持调用方按原有组件名使用。
export const LazyAdminPanel = lazy(() => import('./AdminPanel.tsx').then(m => ({ default: m.AdminPanel })))
export const LazyGuide = lazy(() => import('./Guide.tsx').then(m => ({ default: m.Guide })))
export const LazyStatusPage = lazy(() => import('./StatusPage.tsx').then(m => ({ default: m.StatusPage })))
export const LazyEnrollAdminPage = lazy(() =>
  import('./Enroll/EnrollAdminPage.tsx').then(m => ({ default: m.EnrollAdminPage })))
export const LazyEnrollPage = lazy(() => import('./Enroll/EnrollPage.tsx').then(m => ({ default: m.EnrollPage })))
export const LazyCollectPage = lazy(() => import('./Collect/CollectPage.tsx').then(m => ({ default: m.CollectPage })))
export const LazyDocWorkspace = lazy(() => import('./DocWorkspace.tsx').then(m => ({ default: m.DocWorkspace })))
export const LazySheetWorkspace = lazy(() =>
  import('./Sheet/SheetWorkspace.tsx').then(m => ({ default: m.SheetWorkspace })))
