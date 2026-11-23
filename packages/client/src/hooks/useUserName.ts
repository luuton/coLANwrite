import { useCallback, useEffect, useState } from 'react'
import { colorFromString } from '@colanwrite/shared'

const NAME_KEY = 'colanwrite:userName'

function randomName(): string {
  const n = Math.floor(Math.random() * 9000) + 1000
  return `访客${n}`
}

/** 用户名保存在 localStorage，刷新后保持稳定，避免光标名字乱跳 */
export function useUserName(): {
  name: string
  color: string
  setName: (n: string) => void
} {
  const [name, setNameState] = useState<string>(() => {
    try {
      return localStorage.getItem(NAME_KEY) || randomName()
    } catch {
      return randomName()
    }
  })

  useEffect(() => {
    try { localStorage.setItem(NAME_KEY, name) } catch { /* 隐私模式下忽略 */ }
  }, [name])

  const setName = useCallback((n: string) => {
    const trimmed = n.trim().slice(0, 16)
    if (trimmed) setNameState(trimmed)
  }, [])

  return { name, color: colorFromString(name), setName }
}
