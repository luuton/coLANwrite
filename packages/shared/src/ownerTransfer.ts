/**
 * 管理权限一次性转移码（浏览器与 Node 共用，不依赖任何平台加密库）。
 *
 * 背景：收集表/选课系统的管理凭证只保存在创建者浏览器里，没有账号体系，
 * 也不存在任何后门或远程找回。原设备仍持有管理凭证时，可以由持有者主动
 * 生成一个短时有效的一次性转移码交给新设备；新设备兑换后服务端会轮换
 * 管理凭证摘要，旧设备保存的旧凭证随即失效。
 *
 * 码格式：Crockford 风格的无歧义大写字母表（去掉 I/L/O/U），共 12 位、
 * 约 60 bit 熵，展示为 XXXX-XXXX-XXXX。输入时允许小写、空格/短横线，
 * 并按 Crockford 约定把 O 视作 0、I/L 视作 1；其他字符一律拒绝。
 */

export type OwnerTransferKind = 'collect' | 'enroll'

/** 转移码有效期：10 分钟 */
export const OWNER_TRANSFER_TTL_MS = 10 * 60 * 1000
/** 转移码规范化后的长度（展示时按 4 位分组） */
export const OWNER_TRANSFER_CODE_LENGTH = 12
/** 单进程内同时活跃的未使用转移码上限 */
export const OWNER_TRANSFER_MAX_ACTIVE = 1000
/** 无歧义大写字母表：32 个字符（恰好 2^5，便于均匀随机映射） */
export const OWNER_TRANSFER_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** POST 生成转移码的响应体 */
export interface OwnerTransferCreateResponse {
  code: string
  expiresAt: number
}

/** POST 兑换转移码的请求体 */
export interface OwnerTransferRedeemRequest {
  code: string
}

/** POST 兑换转移码的响应体（成功兑换后返回轮换后的新管理凭证） */
export interface OwnerTransferRedeemResponse {
  kind: OwnerTransferKind
  id: string
  title: string
  ownerToken: string
  createdAt: number
}

/**
 * 规范化用户输入的转移码。
 * 去掉空白与短横线、转大写，并把 O→0、I/L→1；校验字符集与长度。
 * 合法时返回 12 位规范码，否则返回 null（不做模糊猜测以外的宽容）。
 */
export function normalizeOwnerTransferCode(input: string): string | null {
  if (typeof input !== 'string' || input.length > 128) return null
  let compact = ''
  for (const raw of input) {
    if (raw === '-' || /\s/.test(raw)) continue
    let ch = raw.toUpperCase()
    if (ch === 'O') ch = '0'
    else if (ch === 'I' || ch === 'L') ch = '1'
    if (!OWNER_TRANSFER_ALPHABET.includes(ch)) return null
    compact += ch
    if (compact.length > OWNER_TRANSFER_CODE_LENGTH) return null
  }
  return compact.length === OWNER_TRANSFER_CODE_LENGTH ? compact : null
}

/** 输入是否是合法的转移码（允许小写、空格/短横线和 O/I/L 歧义映射） */
export function isValidOwnerTransferCode(input: string): boolean {
  return normalizeOwnerTransferCode(input) !== null
}

/** 将转移码格式化为 WXYZ-WXYZ-WXYZ；无法规范化时原样返回 */
export function formatOwnerTransferCode(code: string): string {
  const normalized = normalizeOwnerTransferCode(code)
  if (normalized === null) return code
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}`
}

/** 客户端/服务端错误对象的最小公共形状 */
export interface OwnerTransferErrorInfo {
  status?: number
  message?: string
  retryAfterSeconds?: number | null
}

/** 把转移相关错误统一翻译为用户可理解的提示 */
export function ownerTransferErrorText(error: unknown): string {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') {
    return '请求超时，请稍后重试'
  }
  const info = error && typeof error === 'object' ? error as OwnerTransferErrorInfo : null
  const status = typeof info?.status === 'number' ? info.status : 0
  const message = typeof info?.message === 'string' && info.message.trim() ? info.message : null
  const retryAfter = typeof info?.retryAfterSeconds === 'number' && info.retryAfterSeconds > 0
    ? Math.ceil(info.retryAfterSeconds)
    : null
  if (status === 429) {
    if (message) return message
    return retryAfter !== null ? `操作过于频繁，请在约 ${retryAfter} 秒后重试` : '操作过于频繁，请稍后重试'
  }
  if (status === 503) {
    return message ?? '转移服务繁忙或转移码数量已达上限，请稍后重试'
  }
  if (message) return message
  if (status === 400) return '转移码格式不正确'
  if (status === 401 || status === 403) return '管理权限已失效或无权执行该操作'
  if (status === 404) return '转移码无效、已过期或已被使用'
  if (status === 409) return '转移码已被使用'
  if (error instanceof Error && error.message) return error.message
  return '转移失败，请稍后重试'
}
