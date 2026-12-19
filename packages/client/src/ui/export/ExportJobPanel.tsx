import type { ExportJobView } from '@colanwrite/shared/exportJobs'
import {
  exportJobFormatLabel, exportJobStatusLabel, formatExportJobBytes, formatExportJobTime,
  isExportJobActive, selectVisibleExportJobs,
} from './exportJobDisplay.ts'

export interface ExportJobPanelProps {
  jobs: readonly ExportJobView[]
  downloadingId: string | null
  onDownload: (job: ExportJobView) => void
  listLoading?: boolean
  listError?: string | null
  onRefresh?: () => void
  /** 失败后如何重新导出，用于不同页面按钮位置不同的提示 */
  retryHint?: string
}

/**
 * 后台导出任务面板：显示进行中的任务（可跨页刷新的持久化队列）与最近一个已结束任务。
 * 成功任务提供手动下载；本页新建的任务完成后由 useExportJobs 自动触发下载。
 */
export function ExportJobPanel({
  jobs, downloadingId, onDownload, listLoading = false, listError = null, onRefresh, retryHint,
}: ExportJobPanelProps) {
  const visible = selectVisibleExportJobs(jobs, 1)
  const now = Date.now()
  if (visible.length === 0 && !listError && !listLoading) return null

  return (
    <section className="lobby-card export-jobs-panel" aria-label="后台导出任务" role="region">
      <div className="export-jobs-head">
        <div>
          <h2>后台导出任务</h2>
          <p className="export-jobs-hint">
            较大的导出会写入服务端数据目录并在后台按队列生成；成功文件保留 24 小时，可重新下载。
            刷新页面或重进本页后，已完成任务需手动点击下载。
          </p>
        </div>
        {onRefresh && (
          <button type="button" className="btn-ghost" onClick={onRefresh} disabled={listLoading}>
            {listLoading ? '刷新中…' : '刷新任务'}
          </button>
        )}
      </div>
      {listError && <p className="field-error" role="alert">{listError}</p>}
      {visible.length > 0 && (
        <ul className="export-jobs-list">
          {visible.map((job) => {
            const active = isExportJobActive(job.status)
            const expired = job.status === 'succeeded'
              && job.expiresAt !== null && job.expiresAt <= now
            return (
              <li key={job.id} className={`export-job is-${job.status}${expired ? ' is-expired' : ''}`}>
                <div className="export-job-info">
                  <strong>{exportJobFormatLabel(job.format)} · {expired ? '已过期' : exportJobStatusLabel(job)}</strong>
                  <span className="export-job-meta">
                    {job.status === 'queued' && '排队等待生成；已持久化，服务重启后会继续处理。'}
                    {job.status === 'running' && '正在服务端分块生成并写入磁盘；本页创建的任务完成后会自动下载，其他任务请完成后手动下载。'}
                    {job.status === 'succeeded' && (
                      <>
                        {job.filename ?? '导出文件'} · {formatExportJobBytes(job.bytes)}
                        {job.expiresAt !== null && ` · 保留至 ${formatExportJobTime(job.expiresAt)}`}
                        {expired && '（文件已过期，请重新导出）'}
                      </>
                    )}
                    {job.status === 'failed' && (
                      <>
                        {job.error ?? '生成失败'}
                        {(job.expiresAt !== null) && ` · 记录保留至 ${formatExportJobTime(job.expiresAt)}`}
                        {`（${retryHint ?? '可重新点击导出按钮重试'}）`}
                      </>
                    )}
                  </span>
                </div>
                {job.status === 'succeeded' && !expired && (
                  <button
                    type="button"
                    className="btn btn-secondary export-job-download"
                    onClick={() => onDownload(job)}
                    disabled={downloadingId === job.id}
                  >
                    {downloadingId === job.id ? '下载中…' : '下载文件'}
                  </button>
                )}
                {active && <span className="export-job-spinner" aria-hidden="true" />}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}
