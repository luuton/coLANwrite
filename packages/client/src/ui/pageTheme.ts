/**
 * 页面底色（本机阅读偏好）。
 *
 * 只影响自己看到的编辑器纸张，不写入协同文档 —— 别人打开同一份文档仍是自己的底色。
 * 这样不需要动 CRDT 结构、历史回放、恢复与备份，也不会因为换设备/换协作者而"丢设置"。
 * 需要「随文档同步」时再改（那时要新增文档级存储位并在回放/导出里处理）。
 */

export type PageThemeId = 'white' | 'warm' | 'green' | 'gray'

export interface PageTheme {
  id: PageThemeId
  name: string
  /** 纸张底色；全部是浅色，保证现有文字色/高亮/深色代码块的对比度 */
  value: string
}

export const PAGE_THEMES: readonly PageTheme[] = [
  { id: 'white', name: '白色', value: '#ffffff' },
  { id: 'warm', name: '暖白', value: '#faf6ee' },
  { id: 'green', name: '护眼绿', value: '#e6f4ea' },
  { id: 'gray', name: '浅灰', value: '#f3f4f6' },
]

export const PAGE_THEME_KEY = 'colanwrite:pageTheme'

export function isPageThemeId(value: unknown): value is PageThemeId {
  return value === 'white' || value === 'warm' || value === 'green' || value === 'gray'
}

/** 读取本机保存的底色；读不到或值非法时回落到白色 */
export function loadPageTheme(): PageThemeId {
  try {
    const raw = localStorage.getItem(PAGE_THEME_KEY)
    return isPageThemeId(raw) ? raw : 'white'
  } catch {
    return 'white'
  }
}

export function savePageTheme(id: PageThemeId): void {
  try {
    localStorage.setItem(PAGE_THEME_KEY, id)
  } catch {
    /* 隐私模式等场景写入失败：仅本次会话生效，不报错 */
  }
}

export function pageThemeValue(id: PageThemeId): string {
  return PAGE_THEMES.find((theme) => theme.id === id)?.value ?? '#ffffff'
}
