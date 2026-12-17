import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface McpConfig {
  baseUrl: string
  adminToken: string | null
  ownerTokens: Record<string, string>
  exportDir: string
  tlsInsecure: boolean
  caFile: string | null
  timeoutMs: number
}

const DEFAULT_BASE_URL = 'https://127.0.0.1:8443'

/**
 * 规范化凭证映射键：`<kind>:<短码>`（kind 小写、短码大写）或裸短码大写。
 * 这样文件与内联 JSON 中仅大小写不同的同名键可以按同一优先级合并。
 */
function normalizeOwnerKey(rawKey: string): string | null {
  const trimmed = rawKey.trim()
  if (!trimmed) return null
  const colon = trimmed.indexOf(':')
  if (colon === -1) return trimmed.toUpperCase()
  const prefix = trimmed.slice(0, colon).trim().toLowerCase()
  const code = trimmed.slice(colon + 1).trim().toUpperCase()
  if (!code) return null
  return `${prefix}:${code}`
}

function readOwnerTokens(env: NodeJS.ProcessEnv): Record<string, string> {
  const merged: Record<string, string> = {}
  const readJson = (raw: string, source: string): Record<string, unknown> => {
    let parsed: unknown
    try { parsed = JSON.parse(raw) } catch {
      throw new Error(`${source} 不是合法 JSON`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${source} 必须是 JSON 对象（短码 -> 创建者凭证）`)
    }
    return parsed as Record<string, unknown>
  }
  const apply = (from: Record<string, unknown>): void => {
    for (const [key, value] of Object.entries(from)) {
      if (typeof value !== 'string') continue
      const normalizedKey = normalizeOwnerKey(key)
      const token = value.trim()
      if (!normalizedKey || token.length === 0) continue
      merged[normalizedKey] = token
    }
  }
  const file = env['COLANWRITE_OWNER_TOKENS_FILE']?.trim()
  if (file) {
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error) {
      throw new Error(
        `无法读取 COLANWRITE_OWNER_TOKENS_FILE（${file}）：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    apply(readJson(raw, 'COLANWRITE_OWNER_TOKENS_FILE'))
  }
  // 内联值后应用：同名键（规范化后）覆盖文件中的值
  const inline = env['COLANWRITE_OWNER_TOKENS']?.trim()
  if (inline) {
    apply(readJson(inline, 'COLANWRITE_OWNER_TOKENS'))
  }
  return merged
}

function parseBool(raw: string | undefined): boolean {
  if (!raw) return false
  const value = raw.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const inputUrl = (env['COLANWRITE_URL'] ?? DEFAULT_BASE_URL).trim() || DEFAULT_BASE_URL
  const rawBase = inputUrl.replace(/\/+$/, '')
  let parsed: URL
  try { parsed = new URL(rawBase) } catch { throw new Error('COLANWRITE_URL 不是合法 URL') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('COLANWRITE_URL 只支持 http:// 或 https://')
  }
  if (parsed.username || parsed.password) {
    throw new Error('COLANWRITE_URL 不能包含用户名或密码，请改用环境变量保存凭证')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('COLANWRITE_URL 不能包含查询参数或锚点')
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('COLANWRITE_URL 只能是服务根地址（不要包含路径）')
  }
  const timeoutRaw = Number(env['COLANWRITE_TIMEOUT_MS'] ?? '20000')
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 1000
    ? Math.floor(Math.min(timeoutRaw, 120000))
    : 20000
  const exportDir = env['COLANWRITE_EXPORT_DIR']?.trim() || join(tmpdir(), 'colanwrite-exports')
  return {
    baseUrl: rawBase,
    adminToken: env['COLANWRITE_ADMIN_TOKEN']?.trim() || null,
    ownerTokens: readOwnerTokens(env),
    exportDir,
    tlsInsecure: parseBool(env['COLANWRITE_TLS_INSECURE']),
    caFile: env['COLANWRITE_CA_FILE']?.trim() || null,
    timeoutMs,
  }
}

/** 收集当前配置中的敏感值（管理令牌与全部创建者凭证），按长度倒序避免部分覆盖。 */
function secretValues(config: McpConfig): string[] {
  const values = new Set<string>()
  if (config.adminToken) values.add(config.adminToken)
  for (const value of Object.values(config.ownerTokens)) {
    if (typeof value === 'string' && value.length > 0) values.add(value)
  }
  // 长度过短的值容易误伤普通文本；真实令牌均远长于此
  return [...values].filter((value) => value.length >= 3).sort((a, b) => b.length - a.length)
}

export function redactText(text: string, config: McpConfig): string {
  if (!text) return text
  let out = text
  for (const secret of secretValues(config)) {
    if (out.includes(secret)) out = out.split(secret).join('***')
  }
  return out
}

/** 递归替换工具结果中的已配置敏感值；不会改动未配置的新令牌（如创建接口返回的 ownerToken）。 */
export function redactUnknown<T>(value: T, config: McpConfig): T {
  const secrets = secretValues(config)
  if (secrets.length === 0) return value
  const walk = (input: unknown): unknown => {
    if (typeof input === 'string') {
      let out = input
      for (const secret of secrets) {
        if (out.includes(secret)) out = out.split(secret).join('***')
      }
      return out
    }
    if (Array.isArray(input)) return input.map(walk)
    if (input && typeof input === 'object') {
      const out: Record<string, unknown> = {}
      for (const [key, item] of Object.entries(input as Record<string, unknown>)) out[key] = walk(item)
      return out
    }
    return input
  }
  return walk(value) as T
}
