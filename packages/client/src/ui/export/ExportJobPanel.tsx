import type { ExportJobView } from '@colanwrite/shared/exportJobs'
import {
  exportJobFormatLabel, exportJobStatusLabel, formatExportJobBytes, formatExportJobTime,
  isExportJobActive, selectVisibleExportJobs,
} from './exportJobDisplay.ts'

export interface ExportJobPanelProps {
  jobs: readonly ExportJobView[]
  downloadingId: string | null
  onDownload: (job: ExportJobView) => void
}

/**
 * 后台导出任务面板：显示进行中的任务（可跨页刷新的持久化队列）与最近一个已结束任务。
 * 成功任务提供手动下载；本页新建的任务完成后由 useExportJobs 自动触发下载。
 */
export function ExportJobPanel({ jobs, downloadingId, onDownload }: ExportJobPanelProps) {
  const visible = selectVisibleExportJobs(jobs, 1)
  if (visible.length === 0) return null

  return (
    <section className="lobby-card export-jobs-panel" aria-label="后台导出任务" role="region">
      <div className="export-jobs-head">
        <div>
          <h2>后台导出任务</h2>
          <p className="export-jobs-hint">
            较大的导出会写入服务端数据目录并在后台按队列生成，完成前请保持本页打开；成功文件保留 24 小时，可重新下载。
          </p>
        </div>
      </div>
      <ul className="export-jobs-list">
        {visible.map((job) => {
          const active = isExportJobActive(job.status)
          return (
            <li key={job.id} className={`export-job is-${job.status}`}>
              <div className="export-job-info">
                <strong>{exportJobFormatLabel(job.format)} · {exportJobStatusLabel(job)}</strong>
                <span className="export-job-meta">
                  {job.status === 'queued' && '排队等待生成；已持久化，服务重启后会继续处理。'}
                  {job.status === 'running' && '正在服务端分块生成并写入磁盘，完成后会自动下载。'}
                  {job.status === 'succeeded' && (
                    <>
                      {job.filename ?? '导出文件'} · {formatExportJobBytes(job.bytes)}
                      {job.expiresAt !== null && ` · 保留至 ${formatExportJobTime(job.expiresAt)}`}
                    </>
                  )}
                  {job.status === 'failed' && (
                    <>
                      {job.error ?? '生成失败'}
                      {(job.expiresAt !== null) && ` · 记录保留至 ${formatExportJobTime(job.expiresAt)}`}
                      （可重新点击上方导出按钮）
                    </>
                  )}
                </span>
              </div>
              {job.status === 'succeeded' && (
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
    </section>
  )
}
