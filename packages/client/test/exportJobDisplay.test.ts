import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ExportJobView } from '@colanwrite/shared/exportJobs'
import {
  exportJobFormatLabel, exportJobStatusLabel, formatExportJobBytes, formatExportJobTime,
  hasActiveExportJob, selectVisibleExportJobs,
} from '../src/ui/export/exportJobDisplay.ts'

const JOB_ID_A = 'a'.repeat(32)
const JOB_ID_B = 'b'.repeat(32)
const JOB_ID_C = 'c'.repeat(32)

function makeJob(overrides: Partial<ExportJobView> = {}): ExportJobView {
  return {
    id: JOB_ID_A,
    kind: 'enroll',
    resourceId: 'ABC234',
    format: 'xlsx',
    status: 'succeeded',
    filename: '选课结果-ABC234.xlsx',
    createdAt: 1_000,
    startedAt: 1_000,
    finishedAt: 2_000,
    expiresAt: 3_000,
    bytes: 4_096,
    error: null,
    ...overrides,
  }
}

test('后台导出任务显示辅助：格式/状态、可见项与字节/时间格式', () => {
  assert.equal(exportJobFormatLabel('xlsx'), 'Excel 工作簿')
  assert.equal(exportJobFormatLabel('csv'), 'CSV 名单')
  assert.equal(exportJobStatusLabel(makeJob({ status: 'queued' })), '排队中')
  assert.equal(exportJobStatusLabel(makeJob({ status: 'running' })), '正在生成')
  assert.equal(exportJobStatusLabel(makeJob({ status: 'succeeded' })), '已完成')
  assert.equal(exportJobStatusLabel(makeJob({ status: 'failed' })), '失败')

  assert.equal(hasActiveExportJob([]), false)
  assert.equal(hasActiveExportJob([makeJob({ status: 'queued' })]), true)
  assert.equal(hasActiveExportJob([makeJob({ status: 'running' })]), true)
  assert.equal(hasActiveExportJob([makeJob({ status: 'succeeded' }), makeJob({ status: 'failed' })]), false)

  const queued = makeJob({ id: JOB_ID_A, status: 'queued' })
  const running = makeJob({ id: JOB_ID_B, status: 'running' })
  const done = makeJob({ id: JOB_ID_C, status: 'succeeded' })
  const failed = makeJob({ id: 'd'.repeat(32), status: 'failed', error: 'boom' })
  const visible = selectVisibleExportJobs([done, running, queued, failed], 1)
  assert.deepEqual(visible.map((job) => job.id), [JOB_ID_B, JOB_ID_A, JOB_ID_C])
  assert.deepEqual(selectVisibleExportJobs([done], 0), [])

  assert.equal(formatExportJobBytes(512), '512 B')
  assert.equal(formatExportJobBytes(4_096), '4.0 KB')
  assert.equal(formatExportJobBytes(5 * 1024 * 1024), '5.00 MB')
  assert.equal(formatExportJobBytes(null), '—')

  assert.equal(formatExportJobTime(null), '—')
  assert.equal(formatExportJobTime(0), '—')
  const local = new Date(2026, 4, 3, 9, 5).getTime()
  assert.equal(formatExportJobTime(local), '05-03 09:05')
})
