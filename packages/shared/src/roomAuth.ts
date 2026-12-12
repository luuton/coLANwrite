/**
 * 房间口令。
 *
 * 设计取舍：
 * 1. 服务端只存口令的 SHA-256 摘要，不存明文——即便内存被 dump，
 *    也拿不到用户输入的原始口令。
 * 2. 校验用恒定时间比较，避免时序侧信道（虽然在本场景里
 *    攻击者更可能直接穷举 6 位短码，但成本几乎为零，没理由不做）。
 * 3. 无口令（空）表示公开房间，任何人可进——保持局域网模式的易用性。
 *
 * 局限（必须诚实说明）：
 * 这是「房间级」的粗粒度保护，不是账号体系。
 * 口令通过 WebSocket 的 token 字段传输，依赖 TLS 保证不被窃听；
 * 服务端不会对同一房间的多次尝试做限流，弱口令仍可能被在线爆破。
 */

/**
 * 口令的最小长度。
 *
 * 从 4 提高到 8：应用层没有失败计数（依赖 Nginx 限流），
 * 4 位数字/小写字母的搜索空间只有 10^4～26^4 量级，
 * 在线爆破几分钟即可完成。8 位把成本提高到可接受范围。
 */
export const MIN_PASSWORD_LENGTH = 8
/** 口令最大长度，避免超长输入拖慢哈希 */
export const MAX_PASSWORD_LENGTH = 128

export interface RoomAuthState {
  /** 口令摘要（hex），null 表示公开房间 */
  hash: string | null
}

/** 校验口令格式；返回错误信息或 null 表示合法 */
export function validatePassword(password: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `口令至少 ${MIN_PASSWORD_LENGTH} 个字符`
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `口令不能超过 ${MAX_PASSWORD_LENGTH} 个字符`
  }
  return null
}

/** 计算口令摘要。用 Web Crypto，Node 18+ 与浏览器都可用 */
export async function hashPassword(password: string, salt = 'colanwrite'): Promise<string> {
  const data = new TextEncoder().encode(`${salt}:${password}`)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 恒定时间字符串比较。
 * 逐字符比较并累积差异，不提前返回，避免通过响应时间推测前缀。
 */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

/**
 * 校验访问口令是否匹配房间。
 *
 * @param provided  客户端传来的一级 token（可能是口令，也可能是空）
 * @param stored    房间保存的口令摘要；null 表示公开房间
 */
export async function verifyRoomPassword(
  provided: string,
  stored: string | null
): Promise<boolean> {
  // 公开房间：任何人可进，保持局域网模式的易用性
  if (stored === null) return true
  if (!provided) return false
  const h = await hashPassword(provided)
  return timingSafeEqual(h, stored)
}

/**
 * 从 Hocuspocus 的 token 里解析出访问口令。
 *
 * token 支持以下形式：
 *   "明文口令"                         —— 普通用户
 *   "ro:明文口令"                      —— 只读观察者（复用 F12 的约定）
 *   "rw:ro:..." 或 "rw:rw:..."         —— 编辑者口令本身以保留前缀开头
 *
 * 之所以用冒号前缀而不是 JSON，是因为前端只需要拼一个字符串，
 * 出错时也更容易人工排查。
 */
export interface ParsedToken {
  password: string
  readOnly: boolean
}

export function parseToken(token: string): ParsedToken {
  const t = token ?? ''
  if (t.startsWith('ro:')) {
    return { password: t.slice(3), readOnly: true }
  }
  if (t.startsWith('rw:ro:') || t.startsWith('rw:rw:')) {
    return { password: t.slice(3), readOnly: false }
  }
  return { password: t, readOnly: false }
}

/** 组装普通或只读 token，供 provider 与界面复用 */
export function buildToken(password: string | undefined, readOnly = false): string {
  const p = password ?? ''
  if (readOnly) return `ro:${p}`
  return p.startsWith('ro:') || p.startsWith('rw:') ? `rw:${p}` : p
}
