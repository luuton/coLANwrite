import {
  exportJobBasePath, exportJobDownloadPath, exportJobPath,
  isExportJobFormat, isExportJobId, isExportJobView,
  type ExportJobFormat, type ExportJobKind, type ExportJobView,
} from '@colanwrite/shared/exportJobs'
import { resolveApiOrigin } from './origin.ts'

function apiBase(origin?: string): string {
  return resolveApiOrigin(origin)
}

export class ExportJobApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ExportJobApiError'
    this.status = status
  }
}

const REQUEST_TIMEOUT_MS = 8_000
const DOWNLOAD_TIMEOUT_MS = 30_000

async function parseError(res: Response): Promise<string> {
  try {
    const body = await res.json() as { error?: unknown }
    if (typeof body.error === 'string' && body.error) return body.error
  } catch { /* 非 JSON 错误体，保留状态码 */ }
  return '服务暂时不可用，请稍后重试'
}

function isAuthStatus(error: unknown): boolean {
  return error instanceof ExportJobApiError && (error.status === 401 || error.status === 403)
}

export function isExportJobAuthError(error: unknown): boolean {
  return isAuthStatus(error)
}

function readJob(value: unknown): ExportJobView {
  if (!isExportJobView(value)) throw new ExportJobApiError(200, '导出任务信息异常，请稍后重试')
  return value
}

async function requestJson<T>(
  path: string,
  init: RequestInit,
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
    if (!res.ok) throw new ExportJobApiError(res.status, await parseError(res))
    const body = await res.json().catch(() => null) as unknown
    if (!body || typeof body !== 'object') {
      throw new ExportJobApiError(200, '导出任务信息异常，请稍后重试')
    }
    return body as T
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', abort)
  }
}

async function requestBlob(
  path: string,
  init: RequestInit,
  externalSignal?: AbortSignal,
  origin?: string,
): Promise<Blob> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS)
  const abort = () => controller.abort()
  if (externalSignal?.aborted) controller.abort()
  else externalSignal?.addEventListener('abort', abort)
  try {
    const res = await fetch(`${apiBase(origin)}${path}`, {
      ...init,
      signal: controller.signal,
      cache: 'no-store',
    })
    if (!res.ok) throw new ExportJobApiError(res.status, await parseError(res))
    return await res.blob()
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', abort)
  }
}

export interface ExportJobClient {
  list(signal?: AbortSignal): Promise<ExportJobView[]>
  create(format: ExportJobFormat): Promise<ExportJobView>
  get(jobId: string, signal?: AbortSignal): Promise<ExportJobView>
  download(jobId: string, signal?: AbortSignal): Promise<Blob>
}

/**
 * 创建绑定到单个选课系统/收集表的后台导出任务客户端。
 * 所有请求仍携带创建者凭证；路径遵循共享 exportJobBasePath。
 */
export function createExportJobClient(
  kind: ExportJobKind,
  resourceId: string,
  ownerToken: string,
  origin?: string,
): ExportJobClient {
  const base = exportJobBasePath(kind, resourceId)
  const auth = { Authorization: `Bearer ${ownerToken}` }
  // 客户端生命周期内固定 origin 与授权头，避免切换后端后把原凭证发往新 origin。
  const baseOrigin = resolveApiOrigin(origin)
  return {
    async list(signal) {
      const data = await requestJson<{ jobs?: unknown }>(base, { headers: auth }, signal, baseOrigin)
      if (!Array.isArray(data.jobs)) throw new ExportJobApiError(200, '导出任务信息异常，请稍后重试')
      return data.jobs.map(readJob)
    },
    async create(format) {
      if (!isExportJobFormat(format)) throw new ExportJobApiError(400, '导出格式仅支持 xlsx 或 csv')
      const data = await requestJson<{ job?: unknown }>(
        base,
        {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ format }),
        },
        undefined,
        baseOrigin,
      )
      return readJob(data.job)
    },
    async get(jobId, signal) {
      if (!isExportJobId(jobId)) throw new ExportJobApiError(404, '导出任务不存在')
      const data = await requestJson<{ job?: unknown }>(
        exportJobPath(kind, resourceId, jobId),
        { headers: auth },
        signal,
        baseOrigin,
      )
      return readJob(data.job)
    },
    async download(jobId, signal) {
      if (!isExportJobId(jobId)) throw new ExportJobApiError(404, '导出任务不存在')
      return requestBlob(
        exportJobDownloadPath(kind, resourceId, jobId),
        { headers: auth },
        signal,
        baseOrigin,
      )
    },
  }
}
