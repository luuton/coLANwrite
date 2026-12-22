/**
 * 当前浏览器保存的选课管理员凭证（由创建者签发的一次性 token）。
 *
 * 与创建者 ownerToken 分开存放：管理员凭证不在「我创建的选课系统」列表中，
 * 只能打开对应系统并使用其角色允许的操作；服务端仍按 token 摘要校验角色。
 *
 * 凭证绑定规范化后的后端 origin：同一短码在不同后端分别保存、互不可见；
 * 旧版没有 origin 的条目原样保留，但不会自动读取或发送。
 */
import { normalizeCredentialOrigin, resolveCredentialOrigin } from '@colanwrite/shared'

const STORAGE_KEY = 'colanwrite:enrollAdminTokens'

interface StoredAdminToken {
  token: string
  savedAt: number
  /** 绑定的规范化后端 origin */
  origin?: string
  /** 规范化后的选课系统短码（新格式显式保存，兼容旧式键名） */
  systemId?: string
}

type RawMap = Record<string, unknown>

function normalizeKey(systemId: string): string {
  return systemId.trim().toUpperCase()
}

function scopedKey(origin: string, systemId: string): string {
  return `${origin}\u0000${systemId}`
}

function readRawMap(): RawMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return { ...(parsed as RawMap) }
  } catch {
    return {}
  }
}

function validValue(value: unknown): value is StoredAdminToken {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const item = value as Partial<StoredAdminToken>
  return typeof item.token === 'string' && item.token.length > 0 && typeof item.savedAt === 'number'
}

function entryScope(value: unknown): string | null {
  if (!validValue(value)) return null
  return typeof value.origin === 'string' ? normalizeCredentialOrigin(value.origin) : null
}

function entrySystemId(key: string, value: StoredAdminToken): string {
  return normalizeKey(typeof value.systemId === 'string' ? value.systemId : key)
}

function matchesScopedEntry(
  key: string,
  value: unknown,
  scope: string,
  systemId: string,
): boolean {
  if (!validValue(value) || entryScope(value) !== scope) return false
  return entrySystemId(key, value) === systemId
}

function writeAll(map: RawMap): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
    return true
  } catch {
    return false
  }
}

/** 读取当前 origin 下为某选课系统保存的管理员凭证 */
export function getEnrollAdminToken(systemId: string, origin?: string): string | null {
  const key = normalizeKey(systemId)
  const scope = resolveCredentialOrigin(origin)
  if (!key || !scope) return null
  const map = readRawMap()
  for (const [entryKey, value] of Object.entries(map)) {
    if (!matchesScopedEntry(entryKey, value, scope, key)) continue
    return (value as StoredAdminToken).token
  }
  return null
}

/** 保存管理员凭证（绑定当前/显式 origin）；返回是否写入成功（隐私模式/配额不足时 false） */
export function rememberEnrollAdminToken(systemId: string, token: string, origin?: string): boolean {
  const key = normalizeKey(systemId)
  const scope = resolveCredentialOrigin(origin)
  if (!key || !scope) return false
  if (typeof token !== 'string' || token.length === 0) return false
  const map = readRawMap()
  for (const [entryKey, value] of Object.entries(map)) {
    if (matchesScopedEntry(entryKey, value, scope, key)) delete map[entryKey]
  }
  map[scopedKey(scope, key)] = {
    token,
    savedAt: Date.now(),
    origin: scope,
    systemId: key,
  } satisfies StoredAdminToken
  return writeAll(map)
}

/** 清除当前 origin 下某系统的管理员凭证（保留其他 origin 与旧无归属记录） */
export function forgetEnrollAdminToken(systemId: string, origin?: string): void {
  const key = normalizeKey(systemId)
  const scope = resolveCredentialOrigin(origin)
  if (!key || !scope) return
  const map = readRawMap()
  let changed = false
  for (const [entryKey, value] of Object.entries(map)) {
    if (!matchesScopedEntry(entryKey, value, scope, key)) continue
    delete map[entryKey]
    changed = true
  }
  if (changed) writeAll(map)
}
