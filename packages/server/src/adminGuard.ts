/**
 * 管理接口网络来源限制。
 *
 * 策略（默认仅内网可用）：
 * - 默认只使用 socket.remoteAddress。仅信任 COLANWRITE_TRUSTED_PROXIES
 *   指定的直接上游，并从转发链右侧跳过所有已知代理；
 * - 允许 IPv4 私有/回环/链路本地（10/8、172.16/12、192.168/16、127/8、169.254/16）
 *   与 IPv6 ::1、fc00::/7、fe80::/10，以及 IPv4-mapped 形式（::ffff:...）；
 * - 缺失或非法地址一律拒绝；
 * - 环境变量 ADMIN_ALLOW_PUBLIC=1 可显式放开（公网部署不推荐）；
 * - 环境变量 ADMIN_ALLOWED_IPS / ADMIN_ALLOWED_CIDRS 可追加白名单，
 *   均支持逗号分隔的精确地址或 CIDR（IPv4 / IPv6），非法条目忽略。
 */

import { isIP } from 'node:net'

export type AdminGuardEnv = Record<string, string | undefined>

export interface AdminGuardRequest {
  headers?: Record<string, string | string[] | undefined>
  socket?: { remoteAddress?: string | null } | null
}

interface ParsedAddress {
  family: 4 | 6
  bytes: Uint8Array
  canonical: string
}

interface CidrRule {
  family: 4 | 6
  bytes: Uint8Array
  prefix: number
}

function parseIPv4(input: string): ParsedAddress | null {
  if (isIP(input) !== 4) return null
  const parts = input.split('.')
  if (parts.length !== 4) return null
  const bytes = new Uint8Array(4)
  for (let i = 0; i < 4; i++) {
    const text = parts[i]!
    if (!/^\d{1,3}$/.test(text)) return null
    const value = Number(text)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    bytes[i] = value
  }
  const canonical = `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`
  return { family: 4, bytes, canonical }
}

function mappedIPv4(bytes: Uint8Array): ParsedAddress | null {
  // ::ffff:a.b.c.d 形式：前 10 字节为 0，第 10、11 字节为 ff
  for (let i = 0; i < 10; i++) {
    if (bytes[i] !== 0) return null
  }
  if (bytes[10] !== 0xff || bytes[11] !== 0xff) return null
  const v4 = bytes.slice(12, 16)
  const canonical = `${v4[0]}.${v4[1]}.${v4[2]}.${v4[3]}`
  return { family: 4, bytes: v4, canonical }
}

function parseIPv6(input: string): ParsedAddress | null {
  // 去掉 zone id（fe80::1%eth0）
  const percent = input.indexOf('%')
  const bare = (percent >= 0 ? input.slice(0, percent) : input).trim()
  if (!bare || isIP(bare) !== 6) return null

  let normalized = bare
  if (normalized.includes('.')) {
    // 末尾内嵌 IPv4（如 ::ffff:192.0.2.1）转成两个十六进制分组
    const lastColon = normalized.lastIndexOf(':')
    if (lastColon < 0) return null
    const v4 = parseIPv4(normalized.slice(lastColon + 1))
    if (!v4) return null
    const high = ((v4.bytes[0]! << 8) | v4.bytes[1]!).toString(16)
    const low = ((v4.bytes[2]! << 8) | v4.bytes[3]!).toString(16)
    normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`
  }

  let groups: string[]
  const halves = normalized.split('::')
  if (halves.length > 2) return null
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves[1] ? halves[1].split(':') : []
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  } else {
    groups = normalized.split(':')
    if (groups.length !== 8) return null
  }

  const bytes = new Uint8Array(16)
  for (let i = 0; i < 8; i++) {
    const group = groups[i]!
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null
    const value = Number.parseInt(group, 16)
    bytes[i * 2] = (value >> 8) & 0xff
    bytes[i * 2 + 1] = value & 0xff
  }

  // 统一同一 IPv6 的不同写法，保证限流与冷却使用相同的键。
  const canonical = new URL(`http://[${bare}]/`).hostname.slice(1, -1)
  return mappedIPv4(bytes) ?? { family: 6, bytes, canonical }
}

function parseAddress(raw: string): ParsedAddress | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  return parseIPv4(trimmed) ?? parseIPv6(trimmed)
}

function isLoopback(parsed: ParsedAddress): boolean {
  if (parsed.family === 4) return parsed.bytes[0] === 127
  for (let i = 0; i < 15; i++) {
    if (parsed.bytes[i] !== 0) return false
  }
  return parsed.bytes[15] === 1
}

function isPrivateOrLoopback(parsed: ParsedAddress): boolean {
  const b = parsed.bytes
  if (isLoopback(parsed)) return true // 127.0.0.0/8 或 ::1
  if (parsed.family === 4) {
    const first = b[0]!
    const second = b[1]!
    if (first === 10) return true // 10.0.0.0/8
    if (first === 172 && second >= 16 && second <= 31) return true // 172.16.0.0/12
    if (first === 192 && second === 168) return true // 192.168.0.0/16
    if (first === 169 && second === 254) return true // 169.254.0.0/16
    return false
  }
  if ((b[0]! & 0xfe) === 0xfc) return true // fc00::/7
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return true // fe80::/10
  return false
}

function parseOverride(entry: string): CidrRule | null {
  const slash = entry.indexOf('/')
  if (slash < 0) {
    const parsed = parseAddress(entry)
    if (!parsed) return null
    return {
      family: parsed.family,
      bytes: parsed.bytes,
      prefix: parsed.family === 4 ? 32 : 128,
    }
  }
  const parsed = parseAddress(entry.slice(0, slash))
  if (!parsed) return null
  const prefixText = entry.slice(slash + 1)
  if (!/^\d{1,3}$/.test(prefixText)) return null
  const prefix = Number(prefixText)
  const maxPrefix = parsed.family === 4 ? 32 : 128
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) return null
  return { family: parsed.family, bytes: parsed.bytes, prefix }
}

function cidrContains(rule: CidrRule, address: ParsedAddress): boolean {
  if (rule.family !== address.family) return false
  const fullBytes = Math.floor(rule.prefix / 8)
  for (let i = 0; i < fullBytes; i++) {
    if (rule.bytes[i] !== address.bytes[i]) return false
  }
  const remainingBits = rule.prefix % 8
  if (remainingBits > 0) {
    const mask = (0xff << (8 - remainingBits)) & 0xff
    if ((rule.bytes[fullBytes]! & mask) !== (address.bytes[fullBytes]! & mask)) return false
  }
  return true
}

function envList(env: AdminGuardEnv, name: string): string[] {
  const raw = env[name]
  if (!raw) return []
  return raw.split(',').map((part) => part.trim()).filter((part) => part.length > 0)
}

function matchesAllowedList(address: ParsedAddress, env: AdminGuardEnv): boolean {
  const entries = [
    ...envList(env, 'ADMIN_ALLOWED_IPS'),
    ...envList(env, 'ADMIN_ALLOWED_CIDRS'),
  ]
  for (const entry of entries) {
    const rule = parseOverride(entry)
    if (rule && cidrContains(rule, address)) return true
  }
  return false
}

/**
 * 返回用于管理接口策略判断的客户端地址（规范化后的字符串），无法确定时返回 null。
 * 直接上游必须在可信列表内。代理转发链缺失、无效或没有可确认的客户端时拒绝回退到代理地址。
 */
export function clientAddressForPolicy(
  req: AdminGuardRequest,
  env: AdminGuardEnv = process.env,
): string | null {
  const remoteAddress = req.socket?.remoteAddress
  const peer = typeof remoteAddress === 'string' ? parseAddress(remoteAddress) : null
  if (!peer) return null
  const proxies = envList(env, 'COLANWRITE_TRUSTED_PROXIES')
    .map(parseOverride).filter(rule => rule !== null)
  const trusted = (addr: ParsedAddress) => proxies.some(rule => cidrContains(rule, addr))
  if (!trusted(peer)) return peer.canonical
  const forwarded = req.headers?.['x-forwarded-for']
  const raw = Array.isArray(forwarded) ? forwarded.join(',') : forwarded
  if (!raw) return null
  const hops = raw.split(',')
  for (let i = hops.length - 1; i >= 0; i--) {
    const value = hops[i]!
    const hop = value.includes('%') ? null : parseAddress(value)
    if (!hop) return null
    // 这个地址左侧的链由客户端提供，不参与来源判断。
    if (!trusted(hop)) return hop.canonical
  }
  return null
}

/** 管理接口网络来源是否允许（见文件头策略说明） */
export function isAdminNetworkAllowed(
  req: AdminGuardRequest,
  env: AdminGuardEnv = process.env
): boolean {
  if (env['ADMIN_ALLOW_PUBLIC'] === '1') return true
  const address = clientAddressForPolicy(req, env)
  if (!address) return false
  const parsed = parseAddress(address)
  if (!parsed) return false
  if (isPrivateOrLoopback(parsed)) return true
  return matchesAllowedList(parsed, env)
}
