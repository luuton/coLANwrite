import type {
  CollectColumnDraft, CollectColumnType, CollectForm, CollectFormStatus, CollectPublicForm,
  CollectRowData, CollectShardList, CollectSubmitRequest, CollectSubmitResult, CollectSummary,
} from '@colanwrite/shared/collect'
import { resolveApiOrigin } from './origin.ts'

function apiBase(origin?: string): string {
  return resolveApiOrigin(origin)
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

export async function createForm(input: CollectFormCreateInput, origin?: string): Promise<CollectFormCreateResult> {
  const data = await requestJson<CollectFormCreateResult>('/api/forms', {
    method: 'POST',
    body: JSON.stringify(input),
  }, undefined, origin)
  return { form: data.form, ownerToken: data.ownerToken }
}

/** 创建者管理视图：需要携带创建时返回的 ownerToken */
export async function getForm(
  id: string,
  ownerToken: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<CollectForm> {
  const data = await requestJson<{ form: CollectForm }>(
    `/api/forms/${encodeURIComponent(id)}`,
    { headers: ownerHeaders(ownerToken) },
    signal,
    origin,
  )
  return data.form
}

export interface CollectFormDeleteResult {
  ok: boolean
  id: string
  shardCount: number
  filesRemoved: number
}

/** 创建者删除收集表：凭证由创建时一次性返回的 ownerToken 提供；删除后数据与填写链接不可恢复 */
export async function deleteForm(
  id: string,
  ownerToken: string,
  origin?: string,
): Promise<CollectFormDeleteResult> {
  return requestJson<CollectFormDeleteResult>(
    `/api/forms/${encodeURIComponent(id)}`,
    { method: 'DELETE', headers: ownerHeaders(ownerToken) },
    undefined,
    origin,
  )
}

/** 填写者公开定义：只返回标题与列结构，不含任何行内容/汇总/分片数 */
export async function getPublicForm(
  id: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<CollectPublicForm> {
  const data = await requestJson<{ form: CollectPublicForm }>(
    `/api/forms/${encodeURIComponent(id)}/public`, {}, signal, origin,
  )
  return data.form
}

export async function getFormShards(
  id: string,
  ownerToken: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<CollectShardList> {
  return requestJson<CollectShardList>(
    `/api/forms/${encodeURIComponent(id)}/shards`,
    { headers: ownerHeaders(ownerToken) },
    signal,
    origin,
  )
}

export async function allocateNextShard(
  id: string,
  afterIndex: number,
  ownerToken: string,
  origin?: string,
): Promise<{ index: number; shardCount: number; created: boolean }> {
  return requestJson<{ index: number; shardCount: number; created: boolean }>(
    `/api/forms/${encodeURIComponent(id)}/shards/next`,
    { method: 'POST', headers: ownerHeaders(ownerToken), body: JSON.stringify({ afterIndex }) },
    undefined,
    origin,
  )
}

export async function getFormSummary(
  id: string,
  ownerToken: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<CollectSummary> {
  const data = await requestJson<{ summary: CollectSummary }>(
    `/api/forms/${encodeURIComponent(id)}/summary`,
    { headers: ownerHeaders(ownerToken) },
    signal,
    origin,
  )
  return data.summary
}

/** 创建者导出收集表全部行（.xlsx，跨分片聚合） */
export async function exportFormExcel(
  id: string,
  ownerToken: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<Blob> {
  return exportFormFile(id, ownerToken, 'xlsx', signal, origin)
}

/** 创建者导出收集表有效行（单表扁平 .csv，非 xlsx；不含统计汇总工作表） */
export async function exportFormCsv(
  id: string,
  ownerToken: string,
  signal?: AbortSignal,
  origin?: string,
): Promise<Blob> {
  return exportFormFile(id, ownerToken, 'csv', signal, origin)
}

async function exportFormFile(
  id: string,
  ownerToken: string,
  extension: 'xlsx' | 'csv',
  signal?: AbortSignal,
  origin?: string,
): Promise<Blob> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const abort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', abort)
  try {
    const res = await fetch(`${apiBase(origin)}/api/forms/${encodeURIComponent(id)}/export.${extension}`, {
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
  origin?: string,
): Promise<CollectSubmitResult> {
  return requestJson<CollectSubmitResult>(
    `/api/forms/${encodeURIComponent(id)}/responses`,
    { method: 'POST', body: JSON.stringify(input) },
    undefined,
    origin,
  )
}

function createSubmitToken(): string {
  try {
    const cryptoObj = globalThis.crypto
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID()
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
      const bytes = new Uint8Array(16)
      cryptoObj.getRandomValues(bytes)
      return 't-' + [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
    }
  } catch { /* 回退到非加密随机令牌 */ }
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/** 每个填写页面仅保留上一次未确认的提交。服务端按令牌重放，修改答案后必须换令牌。 */
export function createFormSubmitter(defaultOrigin?: string) {
  let pending: { key: string; clientToken: string } | null = null
  return async (
    id: string,
    answers: Record<string, string>,
    rawAuthor: string,
    origin?: string,
  ): Promise<CollectSubmitResult> => {
    const author = rawAuthor.trim()
    const fields = Object.keys(answers).sort().map((key) => [key, answers[key]])
    const key = JSON.stringify([id, author, fields])
    if (pending?.key !== key) pending = { key, clientToken: createSubmitToken() }
    const attempt = pending
    const result = await submitFormResponse(
      id,
      { answers, author, clientToken: attempt.clientToken },
      origin ?? defaultOrigin,
    )
    if (pending === attempt) pending = null
    return result
  }
}

export interface CollectFormSettingsInput {
  title?: string
  status?: CollectFormStatus
  deadlineAt?: number | null
}

function extractForm(data: { form?: CollectForm } | CollectForm): CollectForm {
  return (data as { form?: CollectForm }).form ?? (data as CollectForm)
}

/** 创建者更新标题/状态/截止时间 */
export async function updateFormSettings(
  id: string,
  ownerToken: string,
  input: CollectFormSettingsInput,
  origin?: string,
): Promise<CollectForm> {
  const data = await requestJson<{ form?: CollectForm } | CollectForm>(
    `/api/forms/${encodeURIComponent(id)}/settings`,
    { method: 'POST', headers: ownerHeaders(ownerToken), body: JSON.stringify(input) },
    undefined,
    origin,
  )
  return extractForm(data)
}

export interface CollectColumnUpdateInput {
  /** 已有列必须携带原列 ID；追加新列省略 ID，由服务端分配后续 cN */
  id?: string
  label?: string
  type?: CollectColumnType
  options?: string[]
  required?: boolean
}

export interface CollectFormColumnsInput {
  columns: CollectColumnUpdateInput[]
}

/** 创建者受控修改列：已有列保持 ID/类型，追加新列或补充选项 */
export async function updateFormColumns(
  id: string,
  ownerToken: string,
  input: CollectFormColumnsInput,
  origin?: string,
): Promise<CollectForm> {
  const data = await requestJson<{ form?: CollectForm } | CollectForm>(
    `/api/forms/${encodeURIComponent(id)}/columns`,
    { method: 'POST', headers: ownerHeaders(ownerToken), body: JSON.stringify(input) },
    undefined,
    origin,
  )
  return extractForm(data)
}

export interface CollectResponseUpdateInput {
  /** 只需提供要修改的列；未提供的列保持不变 */
  answers: Record<string, string>
}

export interface CollectResponseUpdateResult {
  ok: true
  id: string
  shardIndex: number
  row: CollectRowData
}

/** 创建者修改单条填写记录 */
export async function updateCollectResponse(
  id: string,
  rowId: string,
  ownerToken: string,
  input: CollectResponseUpdateInput,
  origin?: string,
): Promise<CollectResponseUpdateResult> {
  return requestJson<CollectResponseUpdateResult>(
    `/api/forms/${encodeURIComponent(id)}/rows/${encodeURIComponent(rowId)}/update`,
    { method: 'POST', headers: ownerHeaders(ownerToken), body: JSON.stringify(input) },
    undefined,
    origin,
  )
}

export interface CollectResponseDeleteResult {
  ok: true
  id: string
  shardIndex: number
}

/** 创建者删除单条填写记录 */
export async function deleteCollectResponse(
  id: string,
  rowId: string,
  ownerToken: string,
  origin?: string,
): Promise<CollectResponseDeleteResult> {
  return requestJson<CollectResponseDeleteResult>(
    `/api/forms/${encodeURIComponent(id)}/rows/${encodeURIComponent(rowId)}/delete`,
    { method: 'POST', headers: ownerHeaders(ownerToken) },
    undefined,
    origin,
  )
}
