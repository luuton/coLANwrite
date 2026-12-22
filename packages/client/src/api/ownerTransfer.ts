import { isValidOwnerToken } from '@colanwrite/shared/roomOwner'
import {
  OWNER_TRANSFER_CODE_LENGTH, formatOwnerTransferCode, normalizeOwnerTransferCode,
  ownerTransferErrorText,
  type OwnerTransferCreateResponse, type OwnerTransferKind,
  type OwnerTransferRedeemResponse,
} from '@colanwrite/shared/ownerTransfer'
import { resolveApiOrigin } from './origin.ts'

/** 与房间/收集表 API 一致：静态站托管时接口地址跟随 resolveBackend() */
function apiBase(origin?: string): string {
  return resolveApiOrigin(origin)
}

export class OwnerTransferApiError extends Error {
  readonly status: number
  readonly retryAfterSeconds: number | null
  constructor(status: number, message: string, retryAfterSeconds: number | null = null) {
    super(message)
    this.name = 'OwnerTransferApiError'
    this.status = status
    this.retryAfterSeconds = retryAfterSeconds
  }
}

const REQUEST_TIMEOUT_MS = 8_000

/** 解析 Retry-After 头：支持秒数或 HTTP 日期，返回非负整数秒或 null */
export function parseOwnerTransferRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : null
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isFinite(dateMs)) return null
  const diff = Math.ceil((dateMs - now) / 1000)
  return diff > 0 ? diff : null
}

async function parseError(res: Response): Promise<{ message: string; retryAfterSeconds: number | null }> {
  const retryAfterSeconds = parseOwnerTransferRetryAfter(res.headers.get('retry-after'))
  let message = ''
  try {
    const body = await res.json() as { error?: unknown; message?: unknown }
    if (typeof body.error === 'string' && body.error.trim()) message = body.error
    else if (typeof body.message === 'string' && body.message.trim()) message = body.message
  } catch { /* 非 JSON 错误体，按状态码生成默认文案 */ }
  if (!message) {
    message = ownerTransferErrorText(new OwnerTransferApiError(res.status, '', retryAfterSeconds))
  }
  return { message, retryAfterSeconds }
}

async function requestJson<T>(
  path: string,
  init: RequestInit = {},
  externalSignal?: AbortSignal,
  origin?: string,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const abort = () => controller.abort()
  if (externalSignal?.aborted) controller.abort()
  else externalSignal?.addEventListener('abort', abort)
  try {
    const res = await fetch(`${apiBase(origin)}${path}`, {
      ...init,
      signal: controller.signal,
      cache: 'no-store',
      headers: {
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(init.headers ?? {}),
      },
    })
    if (!res.ok) {
      const info = await parseError(res)
      throw new OwnerTransferApiError(res.status, info.message, info.retryAfterSeconds)
    }
    let body: unknown
    try {
      body = await res.json()
    } catch {
      throw new OwnerTransferApiError(res.status, '服务返回异常，请稍后重试')
    }
    return body as T
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', abort)
  }
}

function isCreateResponse(value: unknown): value is OwnerTransferCreateResponse {
  if (!value || typeof value !== 'object') return false
  const data = value as Partial<OwnerTransferCreateResponse>
  return typeof data.code === 'string' && normalizeOwnerTransferCode(data.code) !== null &&
    typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt)
}

function isRedeemResponse(value: unknown): value is OwnerTransferRedeemResponse {
  if (!value || typeof value !== 'object') return false
  const data = value as Partial<OwnerTransferRedeemResponse>
  return (data.kind === 'collect' || data.kind === 'enroll') &&
    typeof data.id === 'string' && data.id.length > 0 &&
    typeof data.title === 'string' &&
    typeof data.ownerToken === 'string' && isValidOwnerToken(data.ownerToken) &&
    typeof data.createdAt === 'number' && Number.isFinite(data.createdAt)
}

/**
 * 由当前持有管理凭证的设备生成一次性转移码。
 * 收集表：POST /api/forms/:id/owner-transfer
 * 选课系统：POST /api/enroll/systems/:id/owner-transfer
 * 服务端校验 Authorization: Bearer <ownerToken>，返回 { code, expiresAt }。
 */
export async function createOwnerTransfer(
  kind: OwnerTransferKind,
  id: string,
  ownerToken: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<OwnerTransferCreateResponse> {
  const path = kind === 'collect'
    ? `/api/forms/${encodeURIComponent(id)}/owner-transfer`
    : `/api/enroll/systems/${encodeURIComponent(id)}/owner-transfer`
  const data = await requestJson<unknown>(path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${ownerToken}` },
  }, signal, origin)
  if (!isCreateResponse(data)) {
    throw new OwnerTransferApiError(200, '服务返回的转移码格式异常，请稍后重试')
  }
  return { code: formatOwnerTransferCode(data.code), expiresAt: data.expiresAt }
}

/**
 * 兑换一次性转移码并轮换管理凭证。
 * POST /api/owner-transfer/redeem { code }
 * 成功返回 { kind, id, title, ownerToken, createdAt }；旧设备凭证随即失效。
 * 注意：该请求不做自动重试，避免响应丢失后对已消费的转移码重复请求。
 */
export async function redeemOwnerTransfer(
  code: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<OwnerTransferRedeemResponse> {
  const normalized = normalizeOwnerTransferCode(code)
  if (normalized === null) {
    throw new OwnerTransferApiError(
      400,
      `请输入有效的 ${OWNER_TRANSFER_CODE_LENGTH} 位转移码（字母与数字，可含空格或短横线）`,
    )
  }
  const data = await requestJson<unknown>('/api/owner-transfer/redeem', {
    method: 'POST',
    body: JSON.stringify({ code: normalized }),
  }, signal, origin)
  if (!isRedeemResponse(data)) {
    throw new OwnerTransferApiError(200, '服务返回的管理权限信息异常，请稍后重试')
  }
  return {
    kind: data.kind,
    id: data.id,
    title: data.title,
    ownerToken: data.ownerToken,
    createdAt: data.createdAt,
  }
}
