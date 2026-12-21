import { useSyncExternalStore } from 'react'

export type Theme = 'light' | 'dark'

export const THEME_KEY = 'colanwrite:theme'

const listeners = new Set<() => void>()
let current: Theme = 'light'
let initialized = false
let hasExplicitPreference = false

function readStoredTheme(): Theme | null {
  try {
    const raw = localStorage.getItem(THEME_KEY)
    return raw === 'light' || raw === 'dark' ? raw : null
  } catch {
    return null
  }
}

function systemTheme(): Theme {
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

/** 读取用户显式选择；未选择时跟随系统。 */
export function resolveInitialTheme(): Theme {
  return readStoredTheme() ?? systemTheme()
}

export function getTheme(): Theme {
  return current
}

export function applyTheme(theme: Theme): void {
  current = theme
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.dataset.theme = theme
  root.style.colorScheme = theme
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (meta) meta.content = theme === 'dark' ? '#141623' : '#6256e9'
}

function emit(): void {
  for (const listener of listeners) listener()
}

export function setTheme(theme: Theme): void {
  hasExplicitPreference = true
  try {
    localStorage.setItem(THEME_KEY, theme)
  } catch {
    /* 隐私模式下忽略存储失败，本次会话仍然生效 */
  }
  applyTheme(theme)
  emit()
}

export function toggleTheme(): void {
  setTheme(current === 'dark' ? 'light' : 'dark')
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/**
 * 在首次渲染前同步文档主题，并监听系统配色与跨标签页变更。
 * 同一页面只初始化一次。
 */
export function initTheme(): void {
  if (initialized || typeof window === 'undefined') return
  initialized = true
  hasExplicitPreference = readStoredTheme() !== null
  applyTheme(resolveInitialTheme())

  const media = window.matchMedia?.('(prefers-color-scheme: dark)')
  const onSystemChange = (): void => {
    if (hasExplicitPreference) return
    applyTheme(systemTheme())
    emit()
  }
  media?.addEventListener('change', onSystemChange)

  window.addEventListener('storage', (event) => {
    if (event.key !== THEME_KEY) return
    const stored = readStoredTheme()
    hasExplicitPreference = stored !== null
    applyTheme(stored ?? systemTheme())
    emit()
  })
}

export function useTheme(): { theme: Theme; toggle: () => void } {
  const theme = useSyncExternalStore(subscribeTheme, getTheme, () => 'light' as const)
  return { theme, toggle: toggleTheme }
}
