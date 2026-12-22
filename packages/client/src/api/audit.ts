import { resolveApiOrigin } from './origin.ts'

/** 与服务端 audit-store 保持一致的查询结果结构 */
export type AuditKind = 'room' | 'collect' | 'enroll' | 'system'
export type AuditLevel = 'info' | 'warn' | 'error'

export interface AuditEntry {
  seq: number
  ts: string
  level: AuditLevel
  event: string
  kind: AuditKind
  fields: Record<string, unknown>
}

export interface AuditQueryParams {
  kind?: AuditKind
  system?: string
  form?: string
  room?: string
  event?: string
  level?: AuditLevel
  beforeSeq?: number
  cursor?: number
  limit?: number
}

export interface AuditQueryResult {
  entries: AuditEntry[]
  nextBeforeSeq: number | null
  total: number
}

export class AuditApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'AuditApiError'
    this.status = status
  }
}

function apiBase(origin?: string): string {
  return resolveApiOrigin(origin)
}

const REQUEST_TIMEOUT_MS = 8_000
const AUDIT_KINDS: readonly AuditKind[] = ['room', 'collect', 'enroll', 'system']
const AUDIT_LEVELS: readonly AuditLevel[] = ['info', 'warn', 'error']

function isAuditEntry(value: unknown): value is AuditEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Partial<AuditEntry>
  return typeof entry.seq === 'number' && Number.isInteger(entry.seq) && entry.seq >= 1 &&
    typeof entry.ts === 'string' &&
    typeof entry.level === 'string' && (AUDIT_LEVELS as readonly string[]).includes(entry.level) &&
    typeof entry.event === 'string' &&
    typeof entry.kind === 'string' && (AUDIT_KINDS as readonly string[]).includes(entry.kind) &&
    !!entry.fields && typeof entry.fields === 'object' && !Array.isArray(entry.fields)
}

function isAuditQueryResult(value: unknown): value is AuditQueryResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const data = value as Partial<AuditQueryResult>
  return Array.isArray(data.entries) && data.entries.every(isAuditEntry) &&
    (data.nextBeforeSeq === null || data.nextBeforeSeq === undefined ||
      (typeof data.nextBeforeSeq === 'number' && Number.isInteger(data.nextBeforeSeq))) &&
    (data.total === undefined || (typeof data.total === 'number' && Number.isFinite(data.total)))
}

function appendQuery(path: string, params?: AuditQueryParams): string {
  if (!params) return path
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    query.set(key, String(value))
  }
  const suffix = query.toString()
  return suffix ? `${path}?${suffix}` : path
}

async function requestAudit(
  path: string,
  token: string,
  params?: AuditQueryParams,
  externalSignal?: AbortSignal,
  origin?: string,
): Promise<AuditQueryResult> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const abort = (): void => controller.abort()
  if (externalSignal?.aborted) controller.abort()
  else externalSignal?.addEventListener('abort', abort)
  try {
    let res: Response
    try {
      res = await fetch(`${apiBase(origin)}${appendQuery(path, params)}`, {
        method: 'GET',
        signal: controller.signal,
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}` },
      })
    } catch (error) {
      if (externalSignal?.aborted) throw error
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw new AuditApiError(0, '读取操作审计超时，请稍后重试')
      }
      throw new AuditApiError(0, '读取操作审计失败，请检查网络或稍后重试')
    }
    const body = await res.json().catch(() => null) as unknown
    if (!res.ok) {
      const message = body && typeof body === 'object' &&
        typeof (body as { error?: unknown }).error === 'string'
        ? (body as { error: string }).error
        : '服务暂时不可用，请稍后重试'
      throw new AuditApiError(res.status, message)
    }
    if (!isAuditQueryResult(body)) {
      throw new AuditApiError(res.status, '操作审计数据格式异常，请稍后重试')
    }
    const normalized: AuditEntry[] = body.entries.map((entry) => ({ ...entry }))
    return {
      entries: normalized,
      nextBeforeSeq: body.nextBeforeSeq ?? null,
      total: body.total ?? normalized.length,
    }
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', abort)
  }
}

/** 管理后台：查询全部操作审计（Bearer 管理令牌） */
export function fetchAdminAudit(
  adminToken: string,
  params?: AuditQueryParams,
  signal?: AbortSignal,
  origin?: string,
): Promise<AuditQueryResult> {
  return requestAudit('/api/admin/audit', adminToken, params, signal, origin)
}

/** 选课系统创建者：只查询当前系统的审计（Bearer ownerToken） */
export function fetchEnrollAudit(
  systemId: string,
  ownerToken: string,
  params?: AuditQueryParams,
  signal?: AbortSignal,
  origin?: string,
): Promise<AuditQueryResult> {
  return requestAudit(
    `/api/enroll/systems/${encodeURIComponent(systemId)}/audit`,
    ownerToken,
    params,
    signal,
    origin,
  )
}
