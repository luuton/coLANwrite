import {
  formatExportJobBytes, isExportJobActive, selectVisibleExportJobs,
  type ExportJobFormat, type ExportJobView,
} from '@colanwrite/shared/exportJobs'

export { formatExportJobBytes, selectVisibleExportJobs, isExportJobActive }

export function exportJobFormatLabel(format: ExportJobFormat): string {
  return format === 'xlsx' ? 'Excel 工作簿' : 'CSV 名单'
}

export function exportJobStatusLabel(job: ExportJobView): string {
  switch (job.status) {
    case 'queued': return '排队中'
    case 'running': return '正在生成'
    case 'succeeded': return '已完成'
    case 'failed': return '失败'
  }
}

export function hasActiveExportJob(jobs: readonly ExportJobView[]): boolean {
  return jobs.some((job) => isExportJobActive(job.status))
}

/** 本地时间 MM-DD HH:mm；无效/空值返回 — */
export function formatExportJobTime(ts: number | null): string {
  if (ts === null || !Number.isFinite(ts) || ts <= 0) return '—'
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}
