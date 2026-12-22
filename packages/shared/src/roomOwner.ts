/**
 * 房间归属凭证。
 *
 * 项目没有账号体系，但「只能关闭自己创建的房间」需要某种归属证明。
 * 方案：创建房间时服务端生成一个随机 ownerToken 返回给创建者，
 * 客户端存 localStorage；关闭房间时附带该 token，服务端校验。
 *
 * 作用域：
 * - 凭证在写入时绑定规范化后的后端 origin，读取/列表/清理也只作用于当前 origin；
 * - 同一短码在不同后端互不覆盖、互不可见；
 * - 旧版本没有 origin 的记录原样保留在存储中，但不会被自动读取或发送。
 *
 * 取舍说明：
 * - 这是「持有即拥有」模型（类似 GitHub 的 personal access token），
 *   不是身份认证。token 泄露则他人可关闭房间。
 * - 服务端只存 token 的摘要，与房间口令同样的处理方式。
 * - token 仅在创建响应里返回一次，之后任何接口都不再回传。
 */
import { normalizeCredentialOrigin, resolveCredentialOrigin } from './credentialScope.ts'

/** 归属凭证长度（32 字节随机数的 hex） */
const OWNER_TOKEN_BYTES = 32

/** 生成随机归属凭证 */
export function generateOwnerToken(): string {
  const bytes = new Uint8Array(OWNER_TOKEN_BYTES)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** 校验 token 格式（防止明显伪造的短串） */
export function isValidOwnerToken(token: string): boolean {
  return /^[0-9a-f]{64}$/.test(token)
}

/** 客户端本地保存的「我创建的房间」记录 */
export interface OwnedRoom {
  code: string
  token: string
  createdAt: number
  /** 绑定的规范化后端 origin */
  origin?: string
}

const STORAGE_KEY = 'colanwrite:ownedRooms'

function readRawEntries(): unknown[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function isRoomRecord(value: unknown): value is Omit<OwnedRoom, 'origin'> & { origin?: unknown } {
  return typeof value === 'object' && value !== null &&
    typeof (value as OwnedRoom).code === 'string' &&
    typeof (value as OwnedRoom).token === 'string' &&
    typeof (value as OwnedRoom).createdAt === 'number'
}

function recordOrigin(value: unknown): string | null {
  if (!isRoomRecord(value)) return null
  return typeof value.origin === 'string' ? normalizeCredentialOrigin(value.origin) : null
}

function isScopedRoom(value: unknown, scope: string, code: string): boolean {
  return isRoomRecord(value) && value.code === code && recordOrigin(value) === scope
}

function saveRawEntries(list: unknown[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list))
  } catch { /* 隐私模式下忽略 */ }
}

/** 读取当前 origin 下创建过的房间列表（旧无 origin 记录不返回）。 */
export function loadOwnedRooms(origin?: string): OwnedRoom[] {
  const scope = resolveCredentialOrigin(origin)
  if (!scope) return []
  return readRawEntries().flatMap((entry): OwnedRoom[] => {
    if (!isRoomRecord(entry) || recordOrigin(entry) !== scope) return []
    return [{ code: entry.code, token: entry.token, createdAt: entry.createdAt, origin: scope }]
  })
}

/** 记录一个自己创建的房间（绑定当前/显式 origin，保留其他 origin 与旧记录）。 */
export function rememberOwnedRoom(code: string, token: string, origin?: string): void {
  const scope = resolveCredentialOrigin(origin)
  if (!scope) return
  const list = readRawEntries().filter((entry) => !isScopedRoom(entry, scope, code))
  list.push({ code, token, createdAt: Date.now(), origin: scope })
  saveRawEntries(list)
}

/** 取出当前 origin 下某房间的归属凭证 */
export function getOwnerToken(code: string, origin?: string): string | null {
  return loadOwnedRooms(origin).find((r) => r.code === code)?.token ?? null
}

/** 房间已关闭或不再属于自己时移除当前 origin 的记录（不触碰其他 origin 与旧记录）。 */
export function forgetOwnedRoom(code: string, origin?: string): void {
  const scope = resolveCredentialOrigin(origin)
  if (!scope) return
  const current = readRawEntries()
  const next = current.filter((entry) => !isScopedRoom(entry, scope, code))
  if (next.length === current.length) return
  saveRawEntries(next)
}

/**
 * 检查 token 是否像本机生成的（仅用于界面提示，不做安全判断）。
 * 真正的校验在服务端。
 */
export function looksLikeOwnerToken(token: string | null): boolean {
  return token !== null && isValidOwnerToken(token)
}
