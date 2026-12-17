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
  const file = env['COLANWRITE_OWNER_TOKENS_FILE']?.trim()
  if (file) {
    const fromFile = readJson(readFileSync(file, 'utf8'), 'COLANWRITE_OWNER_TOKENS_FILE')
    for (const [key, value] of Object.entries(fromFile)) {
      if (typeof value === 'string' && value.length > 0) merged[key] = value
    }
  }
  const inline = env['COLANWRITE_OWNER_TOKENS']?.trim()
  if (inline) {
    const fromInline = readJson(inline, 'COLANWRITE_OWNER_TOKENS')
    for (const [key, value] of Object.entries(fromInline)) {
      if (typeof value === 'string' && value.length > 0) merged[key] = value
    }
  }
  return merged
}

function parseBool(raw: string | undefined): boolean {
  return raw === '1' || raw === 'true' || raw === 'TRUE' || raw === 'yes' || raw === 'on'
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const rawBase = (env['COLANWRITE_URL'] ?? 'https://127.0.0.1:8443').trim().replace(/\/+$/, '')
  let parsed: URL
  try { parsed = new URL(rawBase) } catch { throw new Error('COLANWRITE_URL 不是合法 URL') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('COLANWRITE_URL 只支持 http:// 或 https://')
  }
  const timeoutRaw = Number(env['COLANWRITE_TIMEOUT_MS'] ?? '20000')
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw >= 1000 ? Math.min(timeoutRaw, 120000) : 20000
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
