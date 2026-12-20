import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  EXPORT_JOB_ID_RE, EXPORT_JOB_LIST_LIMIT, EXPORT_JOB_TTL_MS,
  exportJobBasePath, exportJobDownloadPath, exportJobPath, formatExportJobBytes,
  isExportJobActive, isExportJobFormat, isExportJobId, isExportJobStatus, isExportJobView,
  selectVisibleExportJobs,
  type ExportJobView,
} from '../src/exportJobs.ts'

function makeJob(overrides: Partial<ExportJobView> = {}): ExportJobView {
  return {
    id: '0123456789abcdef0123456789abcdef',
    kind: 'enroll',
    resourceId: 'ABC234',
    format: 'xlsx',
    status: 'succeeded',
    filename: '选课结果-ABC234.xlsx',
    createdAt: 1_000,
    startedAt: 1_000,
    finishedAt: 1_200,
    expiresAt: 1_000 + EXPORT_JOB_TTL_MS,
    bytes: 2_048,
    error: null,
    ...overrides,
  }
}

test('后台导出任务共享契约：校验、路径与可见任务选择', () => {
  const job = makeJob()
  assert.equal(isExportJobView(job), true)
  assert.equal(isExportJobView({ ...job, kind: 'room' }), false)
  assert.equal(isExportJobView({ ...job, format: 'pdf' }), false)
  assert.equal(isExportJobView({ ...job, status: 'paused' }), false)
  assert.equal(isExportJobView({ ...job, id: 'not-a-job-id' }), false)
  assert.equal(isExportJobView({ ...job, bytes: '2048' }), false)
  assert.equal(isExportJobView(null), false)
  assert.equal(isExportJobView([]), false)
  assert.equal(isExportJobFormat('xlsx'), true)
  assert.equal(isExportJobFormat('csv'), true)
  assert.equal(isExportJobFormat('xlsx2'), false)
  assert.equal(isExportJobStatus('queued'), true)
  assert.equal(isExportJobStatus('running'), true)
  assert.equal(isExportJobStatus('done'), false)
  assert.equal(isExportJobId(job.id), true)
  assert.equal(isExportJobId('0123456789ABCDEF0123456789abcdef'), false)
  assert.equal(EXPORT_JOB_ID_RE.test(job.id), true)
  assert.equal(isExportJobActive('queued'), true)
  assert.equal(isExportJobActive('running'), true)
  assert.equal(isExportJobActive('succeeded'), false)
  assert.equal(isExportJobActive('failed'), false)

  assert.equal(EXPORT_JOB_LIST_LIMIT, 20)
  assert.equal(EXPORT_JOB_TTL_MS, 24 * 60 * 60 * 1000)
  assert.equal(exportJobBasePath('enroll', 'ABC234'), '/api/enroll/systems/ABC234/export-jobs')
  assert.equal(exportJobBasePath('collect', 'A B/C'), '/api/forms/A%20B%2FC/export-jobs')
  assert.equal(exportJobPath('collect', 'ABC234', job.id), `/api/forms/ABC234/export-jobs/${job.id}`)
  assert.equal(exportJobDownloadPath('enroll', 'ABC234', job.id), `/api/enroll/systems/ABC234/export-jobs/${job.id}/download`)

  const activeQueued = makeJob({ id: 'a'.repeat(32), status: 'queued', filename: null, bytes: null, finishedAt: null, expiresAt: null })
  const activeRunning = makeJob({ id: 'b'.repeat(32), status: 'running', filename: null, bytes: null, finishedAt: null, expiresAt: null })
  const settledNew = makeJob({ id: 'c'.repeat(32), status: 'failed', error: 'boom', bytes: null })
  const settledOld = makeJob({ id: 'd'.repeat(32), status: 'succeeded' })
  const visible = selectVisibleExportJobs([settledNew, activeRunning, settledOld, activeQueued], 1)
  assert.deepEqual(visible.map((item) => item.id), [activeRunning.id, activeQueued.id, settledNew.id])
  assert.deepEqual(selectVisibleExportJobs([settledNew], 0), [])

  assert.equal(formatExportJobBytes(0), '0 B')
  assert.equal(formatExportJobBytes(1023), '1023 B')
  assert.equal(formatExportJobBytes(2048), '2.0 KB')
  assert.equal(formatExportJobBytes(2 * 1024 * 1024), '2.00 MB')
  assert.equal(formatExportJobBytes(null), '—')
})
