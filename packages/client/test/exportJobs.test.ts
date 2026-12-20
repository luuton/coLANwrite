import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ExportJobView } from '@colanwrite/shared/exportJobs'
import { mergeExportJobLists } from '../src/ui/export/useExportJobs.ts'

function job(id: string, status: ExportJobView['status'], createdAt: number): ExportJobView {
  return {
    id,
    kind: 'collect',
    resourceId: 'ABC234',
    format: 'xlsx',
    status,
    filename: null,
    createdAt,
    startedAt: null,
    finishedAt: null,
    expiresAt: null,
    bytes: null,
    error: null,
  }
}

test('export job list merge keeps locally created jobs missing from stale server list', () => {
  const local = [job('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'queued', 200)]
  const server = [job('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'running', 100)]
  const merged = mergeExportJobLists(local, server)
  assert.deepEqual(merged.map((item) => item.id), [
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  ])
})

test('export job list merge keeps newer local settled state over older server state', () => {
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const local = [job(id, 'succeeded', 100)]
  const server = [job(id, 'running', 100)]
  const merged = mergeExportJobLists(local, server)
  assert.equal(merged.length, 1)
  assert.equal(merged[0]?.status, 'succeeded')
})

test('export job list merge prefers server settled state and sorts newest first', () => {
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const local = [job(id, 'running', 100)]
  const server = [job(id, 'failed', 100), job('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'succeeded', 300)]
  const merged = mergeExportJobLists(local, server)
  assert.deepEqual(merged.map((item) => [item.id, item.status]), [
    ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'succeeded'],
    [id, 'failed'],
  ])
})
