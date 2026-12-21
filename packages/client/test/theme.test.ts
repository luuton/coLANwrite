import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  THEME_KEY, applyTheme, getTheme, initTheme, resolveInitialTheme,
  setTheme, subscribeTheme, toggleTheme,
} from '../src/ui/theme.ts'

function withEnv(patch: { storage?: Record<string, string>; systemDark?: boolean }, run: () => void): void {
  const store = { ...patch.storage }
  const storage = {
    getItem: (key: string) => (key in store ? store[key]! : null),
    setItem: (key: string, value: string) => { store[key] = String(value) },
  }
  const listeners: Array<(event: { key: string | null }) => void> = []
  const mediaListeners: Array<() => void> = []
  let dark = patch.systemDark ?? false
  const media = {
    get matches() { return dark },
    addEventListener: (_type: string, listener: () => void) => { mediaListeners.push(listener) },
  }
  const win = {
    matchMedia: () => media,
    addEventListener: (_type: string, listener: (event: { key: string | null }) => void) => {
      listeners.push(listener)
    },
  }
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true })
  try {
    run()
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage)
    else delete (globalThis as { localStorage?: unknown }).localStorage
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
    else delete (globalThis as { window?: unknown }).window
  }
}

test('未存储偏好时跟随系统，显式存储优先且非法值忽略', () => {
  withEnv({ systemDark: true }, () => {
    assert.equal(resolveInitialTheme(), 'dark')
  })
  withEnv({ systemDark: true, storage: { [THEME_KEY]: 'light' } }, () => {
    assert.equal(resolveInitialTheme(), 'light')
  })
  withEnv({ systemDark: true, storage: { [THEME_KEY]: 'blue' } }, () => {
    assert.equal(resolveInitialTheme(), 'dark')
  })
  withEnv({ systemDark: false }, () => {
    assert.equal(resolveInitialTheme(), 'light')
  })
})

test('applyTheme 更新当前主题，setTheme 通知订阅者', () => {
  withEnv({}, () => {
    const seen: string[] = []
    const unsubscribe = subscribeTheme(() => seen.push(getTheme()))
    applyTheme('dark')
    assert.equal(getTheme(), 'dark')
    assert.deepEqual(seen, [])
    setTheme('light')
    assert.equal(getTheme(), 'light')
    assert.deepEqual(seen, ['light'])
    unsubscribe()
    setTheme('dark')
    assert.deepEqual(seen, ['light'])
    applyTheme('light')
  })
})

test('setTheme 持久化并 toggleTheme 切换方向', () => {
  withEnv({}, () => {
    setTheme('dark')
    const storage = globalThis.localStorage as unknown as { getItem: (k: string) => string | null }
    assert.equal(storage.getItem(THEME_KEY), 'dark')
    assert.equal(getTheme(), 'dark')
    toggleTheme()
    assert.equal(getTheme(), 'light')
    assert.equal(storage.getItem(THEME_KEY), 'light')
  })
})

test('initTheme 监听系统配色与跨标签页存储变化', () => {
  const fakeStorage = {
    data: {} as Record<string, string>,
    getItem(key: string) { return key in this.data ? this.data[key]! : null },
    setItem(key: string, value: string) { this.data[key] = value },
  }
  let dark = false
  const handlers: {
    system?: () => void
    storage?: (event: { key: string | null }) => void
  } = {}
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const root = { dataset: {} as Record<string, string>, style: {} as Record<string, string> }
  const meta = { content: '' }
  // 仅提供主题所需的最小 DOM 桩
  const doc = {
    documentElement: root,
    querySelector: (selector: string) => (selector === 'meta[name="theme-color"]' ? meta : null),
  }
  const win = {
    matchMedia: () => ({
      get matches() { return dark },
      addEventListener: (_type: string, listener: () => void) => { handlers.system = listener },
    }),
    addEventListener: (_type: string, listener: (event: { key: string | null }) => void) => {
      handlers.storage = listener
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { value: fakeStorage, configurable: true })
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true })
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true })
  try {
    initTheme()
    assert.equal(root.dataset.theme, 'light')
    assert.equal(root.style.colorScheme, 'light')
    assert.equal(meta.content, '#6256e9')

    dark = true
    handlers.system?.()
    assert.equal(root.dataset.theme, 'dark')
    assert.equal(meta.content, '#141623')

    // 显式选择后不再跟随系统变化
    setTheme('light')
    dark = false
    dark = true
    handlers.system?.()
    assert.equal(root.dataset.theme, 'light')

    fakeStorage.data[THEME_KEY] = 'dark'
    handlers.storage?.({ key: THEME_KEY })
    assert.equal(root.dataset.theme, 'dark')
    assert.equal(root.style.colorScheme, 'dark')

    // 其他 key 的变化不触发切换
    fakeStorage.data[THEME_KEY] = 'light'
    handlers.storage?.({ key: 'other' })
    assert.equal(root.dataset.theme, 'dark')
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage)
    else delete (globalThis as { localStorage?: unknown }).localStorage
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
    else delete (globalThis as { window?: unknown }).window
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument)
    else delete (globalThis as { document?: unknown }).document
  }
})
