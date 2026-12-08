/**
 * 房间归属凭证。
 *
 * 项目没有账号体系，但「只能关闭自己创建的房间」需要某种归属证明。
 * 方案：创建房间时服务端生成一个随机 ownerToken 返回给创建者，
 * 客户端存 localStorage；关闭房间时附带该 token，服务端校验。
 *
 * 取舍说明：
 * - 这是「持有即拥有」模型（类似 GitHub 的 personal access token），
 *   不是身份认证。token 泄露则他人可关闭房间。
 * - 服务端只存 token 的摘要，与房间口令同样的处理方式。
 * - token 仅在创建响应里返回一次，之后任何接口都不再回传。
 */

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
}

const STORAGE_KEY = 'colanwrite:ownedRooms'

/** 读取本机创建过的房间列表 */
export function loadOwnedRooms(): OwnedRoom[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((r): r is OwnedRoom =>
      typeof r === 'object' && r !== null &&
      typeof (r as OwnedRoom).code === 'string' &&
      typeof (r as OwnedRoom).token === 'string' &&
      typeof (r as OwnedRoom).createdAt === 'number'
    )
  } catch {
    return []
  }
}

function saveOwnedRooms(list: OwnedRoom[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list))
  } catch { /* 隐私模式下忽略 */ }
}

/** 记录一个自己创建的房间 */
export function rememberOwnedRoom(code: string, token: string): void {
  const list = loadOwnedRooms().filter((r) => r.code !== code)
  list.push({ code, token, createdAt: Date.now() })
  saveOwnedRooms(list)
}

/** 取出某房间的归属凭证 */
export function getOwnerToken(code: string): string | null {
  return loadOwnedRooms().find((r) => r.code === code)?.token ?? null
}

/** 房间已关闭或不再属于自己时移除记录 */
export function forgetOwnedRoom(code: string): void {
  saveOwnedRooms(loadOwnedRooms().filter((r) => r.code !== code))
}

/**
 * 检查 token 是否像本机生成的（仅用于界面提示，不做安全判断）。
 * 真正的校验在服务端。
 */
export function looksLikeOwnerToken(token: string | null): boolean {
  return token !== null && isValidOwnerToken(token)
}
