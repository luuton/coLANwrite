import { useCallback, useEffect, useState } from 'react'
import { colorFromString } from '@colanwrite/shared'

const NAME_KEY = 'colanwrite:userName'

function randomName(): string {
  const n = Math.floor(Math.random() * 9000) + 1000
  return `访客${n}`
}

/** 用户名保存在 localStorage，刷新后保持稳定，避免光标名字乱跳 */
export function useUserName(): {
  /** 输入框里的原始值（可能是空串） */
  name: string
  /** 展示用名字：空白时兜底为「匿名」 */
  displayName: string
  color: string
  setName: (n: string) => void
} {
  const [name, setNameState] = useState<string>(() => {
    try {
      const stored = localStorage.getItem(NAME_KEY)
      return stored === null ? randomName() : stored
    } catch {
      return randomName()
    }
  })

  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key === NAME_KEY && event.newValue !== null) setNameState(event.newValue.slice(0, 16))
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  useEffect(() => {
    try { localStorage.setItem(NAME_KEY, name) } catch { /* 隐私模式下忽略 */ }
  }, [name])

  const setName = useCallback((n: string) => {
    // 允许空字符串：之前用 if (trimmed) 守卫，导致用户删空输入框后
    // 值立刻回弹，无法清空重输。
    // 空值在展示层兜底为「匿名」，但输入框保持用户输入的原样。
    setNameState(n.slice(0, 16))
  }, [])

  // 展示用名字：空白时兜底，避免光标标签为空
  const displayName = name.trim() || '匿名'
  return { name, displayName, color: colorFromString(displayName), setName }
}
