import { resolveBackend } from '@colanwrite/shared'
import type { ExportArchiveFormat, ExportArchiveKind } from '@colanwrite/shared/exportArchive'

/** 服务端跨资源归档请求条目：每个资源使用自己的创建者凭证，不串用 */
export interface ExportArchiveItem {
  kind: ExportArchiveKind
  id: string
  token: string
}

export class ExportArchiveApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'ExportArchiveApiError'
    this.status = status
  }
}

function apiBase(): string {
  const backend = resolveBackend()
  return backend ? backend.origin : ''
}

const REQUEST_TIMEOUT_MS = 120_000

/** 请求服务端生成跨资源流式 ZIP 归档；返回浏览器 Blob，由调用方决定保存文件名 */
export async function exportArchiveZip(
  format: ExportArchiveFormat,
  items: readonly ExportArchiveItem[],
  signal?: AbortSignal,
): Promise<Blob> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const abort = (): void => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', abort)
  try {
    const res = await fetch(`${apiBase()}/api/export-archive`, {
      method: 'POST',
      signal: controller.signal,
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format,
        resources: items.map((item) => ({
          kind: item.kind,
          id: item.id,
          ownerToken: item.token,
        })),
      }),
    })
    if (!res.ok) {
      let message = '服务暂时不可用，请稍后重试'
      try {
        const body = await res.json() as { error?: unknown }
        if (typeof body.error === 'string' && body.error) message = body.error
      } catch { /* 保留通用错误文本 */ }
      throw new ExportArchiveApiError(res.status, message)
    }
    return await res.blob()
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}
