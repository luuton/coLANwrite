/**
 * 后台导出任务共享契约（服务端持久化队列与浏览器端任务面板共用）。
 *
 * 后台任务只保存资源类型/短码、导出格式、状态、文件名、字节数与错误摘要；
 * 不保存创建者凭证、学号名单或行数据。导出文件由服务端写入数据目录，
 * 完成后在 TTL 内可经创建者鉴权接口重新下载；重启后未完成任务会重新排队。
 */

export const EXPORT_JOB_KINDS = ['enroll', 'collect'] as const
export type ExportJobKind = (typeof EXPORT_JOB_KINDS)[number]

export const EXPORT_JOB_FORMATS = ['xlsx', 'csv'] as const
export type ExportJobFormat = (typeof EXPORT_JOB_FORMATS)[number]

export const EXPORT_JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const
export type ExportJobStatus = (typeof EXPORT_JOB_STATUSES)[number]

/** 成功或失败后保留任务与文件的时长：24 小时 */
export const EXPORT_JOB_TTL_MS = 24 * 60 * 60 * 1000

/** 列表接口最多返回的最近任务数 */
export const EXPORT_JOB_LIST_LIMIT = 20

/** 任务编号为 16 字节随机数的 32 位小写十六进制 */
export const EXPORT_JOB_ID_RE = /^[0-9a-f]{32}$/

export interface ExportJobView {
  id: string
  kind: ExportJobKind
  resourceId: string
  format: ExportJobFormat
  status: ExportJobStatus
  /** 任务完成前为 null；完成后为导出文件名 */
  filename: string | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  /** 任务完成/失败后的过期时间（毫秒时间戳）；进行中为 null */
  expiresAt: number | null
  bytes: number | null
  error: string | null
}

export function isExportJobKind(value: unknown): value is ExportJobKind {
  return typeof value === 'string' && (EXPORT_JOB_KINDS as readonly string[]).includes(value)
}

export function isExportJobFormat(value: unknown): value is ExportJobFormat {
  return typeof value === 'string' && (EXPORT_JOB_FORMATS as readonly string[]).includes(value)
}

export function isExportJobStatus(value: unknown): value is ExportJobStatus {
  return typeof value === 'string' && (EXPORT_JOB_STATUSES as readonly string[]).includes(value)
}

export function isExportJobId(value: unknown): value is string {
  return typeof value === 'string' && EXPORT_JOB_ID_RE.test(value)
}

export function isExportJobActive(status: ExportJobStatus): boolean {
  return status === 'queued' || status === 'running'
}

export function isExportJobView(value: unknown): value is ExportJobView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const job = value as Record<string, unknown>
  const nullableString = (field: unknown): boolean => field === null || typeof field === 'string'
  const nullableNumber = (field: unknown): boolean =>
    field === null || (typeof field === 'number' && Number.isFinite(field))
  return isExportJobId(job['id'])
    && isExportJobKind(job['kind'])
    && typeof job['resourceId'] === 'string'
    && isExportJobFormat(job['format'])
    && isExportJobStatus(job['status'])
    && nullableString(job['filename'])
    && typeof job['createdAt'] === 'number' && Number.isFinite(job['createdAt'])
    && nullableNumber(job['startedAt'])
    && nullableNumber(job['finishedAt'])
    && nullableNumber(job['expiresAt'])
    && nullableNumber(job['bytes'])
    && nullableString(job['error'])
}

/** 资源对应的后台导出任务集合路径 */
export function exportJobBasePath(kind: ExportJobKind, resourceId: string): string {
  const encoded = encodeURIComponent(resourceId)
  return kind === 'enroll'
    ? `/api/enroll/systems/${encoded}/export-jobs`
    : `/api/forms/${encoded}/export-jobs`
}

/** 后台导出任务详情/下载路径 */
export function exportJobPath(kind: ExportJobKind, resourceId: string, jobId: string): string {
  return `${exportJobBasePath(kind, resourceId)}/${encodeURIComponent(jobId)}`
}

export function exportJobDownloadPath(kind: ExportJobKind, resourceId: string, jobId: string): string {
  return `${exportJobPath(kind, resourceId, jobId)}/download`
}

/**
 * 从任务列表里挑选面板可见项：所有进行中的任务 + 最近 settledCount 个已完成/失败任务。
 * 输入顺序沿用服务端（新→旧）；不修改原数组。
 */
export function selectVisibleExportJobs(
  jobs: readonly ExportJobView[],
  settledCount = 1,
): ExportJobView[] {
  const active: ExportJobView[] = []
  const settled: ExportJobView[] = []
  for (const job of jobs) {
    if (isExportJobActive(job.status)) active.push(job)
    else settled.push(job)
  }
  return [...active, ...settled.slice(0, Math.max(0, settledCount))]
}

/** 文件大小显示：与设置页/导出提示一致的紧凑格式 */
export function formatExportJobBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}
