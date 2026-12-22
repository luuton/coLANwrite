/**
 * 当前浏览器保存的选课管理员凭证（由创建者签发的一次性 token）。
 *
 * 与创建者 ownwerToken 分开存放：管理员凭证不在「我创建的选课系统」列表中，
 * 只能打开对应系统并使用其角色允许的操作；服务端仍按 token 摘要校验角色。
 */

const STORAGE_KEY = 'colanwrite:enrollAdminTokens'

interface StoredAdminToken {
  token: string
  savedAt: number
}

type StoredMap = Record<string, StoredAdminToken>

function normalizeKey(systemId: string): string {
  return systemId.trim().toUpperCase()
}

function readAll(): StoredMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: StoredMap = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const item = value as Partial<StoredAdminToken>
      if (typeof item.token === 'string' && item.token.length > 0 && typeof item.savedAt === 'number') {
        out[key] = { token: item.token, savedAt: item.savedAt }
      }
    }
    return out
  } catch {
    return {}
  }
}

function writeAll(map: StoredMap): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
    return true
  } catch {
    return false
  }
}

/** 读取当前浏览器为某选课系统保存的管理员凭证 */
export function getEnrollAdminToken(systemId: string): string | null {
  const key = normalizeKey(systemId)
  if (!key) return null
  return readAll()[key]?.token ?? null
}

/** 保存管理员凭证；返回是否写入成功（隐私模式/配额不足时 false） */
export function rememberEnrollAdminToken(systemId: string, token: string): boolean {
  const key = normalizeKey(systemId)
  if (!key) return false
  const map = readAll()
  map[key] = { token, savedAt: Date.now() }
  return writeAll(map)
}

/** 清除某系统的管理员凭证 */
export function forgetEnrollAdminToken(systemId: string): void {
  const key = normalizeKey(systemId)
  if (!key) return
  const map = readAll()
  if (!(key in map)) return
  delete map[key]
  writeAll(map)
}
