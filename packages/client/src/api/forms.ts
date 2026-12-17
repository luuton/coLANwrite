import { resolveBackend } from '@colanwrite/shared'
import type {
  CollectColumnDraft, CollectForm, CollectPublicForm, CollectShardList,
  CollectSubmitRequest, CollectSubmitResult, CollectSummary,
} from '@colanwrite/shared/collect'

function apiBase(): string {
  const backend = resolveBackend()
  return backend ? backend.origin : ''
}

export class FormApiError extends Error {
  readonly status: number
  readonly shardCount: number | undefined
  constructor(status: number, message: string, shardCount?: number) {
    super(message)
    this.name = 'FormApiError'
    this.status = status
    this.shardCount = shardCount
  }
}

const REQUEST_TIMEOUT_MS = 8_000

async function parseError(res: Response): Promise<{ message: string; shardCount?: number }> {
  try {
    const body = await res.json() as { error?: unknown; shardCount?: unknown }
    const message = typeof body.error === 'string' && body.error ? body.error : '服务暂时不可用，请稍后重试'
    const shardCount = typeof body.shardCount === 'number' ? body.shardCount : undefined
    return { message, shardCount }
  } catch {
    return { message: '服务暂时不可用，请稍后重试' }
  }
}

function ownerHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` }
}

async function requestJson<T>(path: string, init: RequestInit = {}, externalSignal?: AbortSignal): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const abort = () => controller.abort()
  if (externalSignal?.aborted) controller.abort()
  else externalSignal?.addEventListener('abort', abort)
  try {
    const res = await fetch(`${apiBase()}${path}`, {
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
      throw new FormApiError(res.status, info.message, info.shardCount)
    }
    return await res.json() as T
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', abort)
  }
}

export interface CollectFormCreateInput {
  title: string
  columns: CollectColumnDraft[]
}

export interface CollectFormCreateResult {
  form: CollectForm
  ownerToken: string
}

export async function createForm(input: CollectFormCreateInput): Promise<CollectFormCreateResult> {
  const data = await requestJson<CollectFormCreateResult>('/api/forms', {
    method: 'POST',
    body: JSON.stringify(input),
  })
  return { form: data.form, ownerToken: data.ownerToken }
}

/** 创建者管理视图：需要携带创建时返回的 ownerToken */
export async function getForm(id: string, ownerToken: string, signal?: AbortSignal): Promise<CollectForm> {
  const data = await requestJson<{ form: CollectForm }>(
    `/api/forms/${encodeURIComponent(id)}`,
    { headers: ownerHeaders(ownerToken) },
    signal,
  )
  return data.form
}

/** 填写者公开定义：只返回标题与列结构，不含任何行内容/汇总/分片数 */
export async function getPublicForm(id: string, signal?: AbortSignal): Promise<CollectPublicForm> {
  const data = await requestJson<{ form: CollectPublicForm }>(
    `/api/forms/${encodeURIComponent(id)}/public`, {}, signal,
  )
  return data.form
}

export async function getFormShards(
  id: string,
  ownerToken: string,
  signal?: AbortSignal,
): Promise<CollectShardList> {
  return requestJson<CollectShardList>(
    `/api/forms/${encodeURIComponent(id)}/shards`,
    { headers: ownerHeaders(ownerToken) },
    signal,
  )
}

export async function allocateNextShard(
  id: string,
  afterIndex: number,
  ownerToken: string,
): Promise<{ index: number; shardCount: number; created: boolean }> {
  return requestJson<{ index: number; shardCount: number; created: boolean }>(
    `/api/forms/${encodeURIComponent(id)}/shards/next`,
    { method: 'POST', headers: ownerHeaders(ownerToken), body: JSON.stringify({ afterIndex }) },
  )
}

export async function getFormSummary(
  id: string,
  ownerToken: string,
  signal?: AbortSignal,
): Promise<CollectSummary> {
  const data = await requestJson<{ summary: CollectSummary }>(
    `/api/forms/${encodeURIComponent(id)}/summary`,
    { headers: ownerHeaders(ownerToken) },
    signal,
  )
  return data.summary
}

/** 创建者导出收集表全部行与统计（.xlsx，跨分片聚合） */
export async function exportFormExcel(
  id: string,
  ownerToken: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const abort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', abort)
  try {
    const res = await fetch(`${apiBase()}/api/forms/${encodeURIComponent(id)}/export.xlsx`, {
      headers: ownerHeaders(ownerToken),
      signal: controller.signal,
      cache: 'no-store',
    })
    if (!res.ok) {
      const info = await parseError(res)
      throw new FormApiError(res.status, info.message, info.shardCount)
    }
    return await res.blob()
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

/** 填写者提交：无需 ownerToken，提交后由服务端校验、分配分片并写入 Y.Doc */
export async function submitFormResponse(
  id: string,
  input: CollectSubmitRequest,
): Promise<CollectSubmitResult> {
  return requestJson<CollectSubmitResult>(
    `/api/forms/${encodeURIComponent(id)}/responses`,
    { method: 'POST', body: JSON.stringify(input) },
  )
}
