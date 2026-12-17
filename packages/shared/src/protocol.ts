/**
 * 房间短码规则。
 * 字符集去掉了易混字符 0/O/1/I/L，适合口头传达与手输。
 */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

export const SHORT_CODE_LENGTH = 6

/** 生成一个随机短码（仅用于客户端建议值，权威分配在服务端） */
export function randomShortCode(length = SHORT_CODE_LENGTH): string {
  const bytes = new Uint8Array(length)
  crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < length; i++) {
    out += ALPHABET[bytes[i]! % ALPHABET.length]
  }
  return out
}

/** 校验短码是否合法（忽略大小写） */
export function isValidShortCode(code: string): boolean {
  if (code.length !== SHORT_CODE_LENGTH) return false
  return [...code.toUpperCase()].every((c) => ALPHABET.includes(c))
}

/** 归一化用户输入的短码 */
export function normalizeShortCode(code: string): string | null {
  const upper = code.trim().toUpperCase().replace(/[\s-]/g, '')
  return isValidShortCode(upper) ? upper : null
}

/** 房间类型：普通协作文档或电子表格 */
export type RoomKind = 'doc' | 'sheet'

export function isRoomKind(value: unknown): value is RoomKind {
  return value === 'doc' || value === 'sheet'
}

/** 服务端房间 API 的返回结构。注意：绝不包含口令或摘要 */
export interface RoomSummary {
  code: string
  title: string
  /** 房间类型，创建时确定且不可更改 */
  kind: RoomKind
  users: number
  updatedAt: number
  /** 是否设置了口令；客户端据此显示锁图标并提示输入 */
  hasPassword: boolean
}

/** 证明请求唯一性的随机串，用于选课等操作的幂等去重 */
export function makeNonce(): string {
  return randomShortCode(12)
}
