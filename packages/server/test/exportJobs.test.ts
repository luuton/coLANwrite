import assert from 'node:assert/strict'
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { StreamingExportWorkbook } from '../src/excel-export.ts'
import {
  ExportJobBusyError, ExportJobLimitError, ExportJobPersistenceError, ExportJobService,
  type ExportJobGenerator,
} from '../src/export-jobs.ts'
import { createFeatureGuards } from '../src/rateLimit.ts'

function makeDir(t: { after: (fn: () => void | Promise<void>) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-export-jobs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeGuards() {
  return createFeatureGuards({ disabled: true, env: {} })
}

function chunksPayload(filename: string, chunks: Uint8Array[]): StreamingExportWorkbook {
  return {
    filename,
    asciiFilename: filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_'),
    chunks: (async function* () {
      for (const chunk of chunks) yield chunk
    })(),
  } as unknown as StreamingExportWorkbook
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.fail('condition not reached before timeout')
}

test('后台导出任务服务：队列、互斥、流式写盘、下载与过期清理', { timeout: 10_000 }, async (t) => {
  const dir = makeDir(t)
  const guards = makeGuards()
  let now = 1_000_000
  const generated: Array<{ kind: string; resourceId: string; format: string }> = []
  const generator: ExportJobGenerator = (input) => {
    generated.push(input)
    return chunksPayload(
      `${input.kind === 'enroll' ? '选课结果' : '收集表'}-${input.resourceId}.${input.format}`,
      [Uint8Array.from([1, 2]), Uint8Array.from([3, 4, 5])],
    )
  }
  const service = new ExportJobService({
    dir,
    guards,
    generator,
    now: () => now,
    ttlMs: 5_000,
    maxJobs: 5,
    autoStart: false,
  })

  const enrollJob = service.create('enroll', 'ABC234', 'xlsx')
  assert.equal(enrollJob.status, 'queued')
  assert.equal(enrollJob.expiresAt, null)
  assert.equal(enrollJob.filename, null)
  assert.equal(service.stats().queued, 1)
  assert.throws(() => service.create('enroll', 'ABC234', 'csv'), ExportJobBusyError)
  assert.equal(guards.exportGate.isBusy('enroll|ABC234'), true)

  const collectJob = service.create('collect', 'DEF234', 'csv')
  assert.equal(collectJob.kind, 'collect')
  assert.equal(guards.exportGate.isBusy('collect|DEF234'), true)
  assert.equal(service.stats().jobs, 2)

  service.start()
  await waitFor(() => service.stats().queued === 0 && service.stats().running === 0)
  assert.deepEqual(generated, [
    { kind: 'enroll', resourceId: 'ABC234', format: 'xlsx' },
    { kind: 'collect', resourceId: 'DEF234', format: 'csv' },
  ])

  const done = service.get('enroll', 'ABC234', enrollJob.id)
  assert.ok(done)
  assert.equal(done.status, 'succeeded')
  assert.equal(done.filename, '选课结果-ABC234.xlsx')
  assert.equal(done.bytes, 5)
  assert.equal(done.error, null)
  assert.equal(done.startedAt, now)
  assert.equal(done.finishedAt, now)
  assert.equal(done.expiresAt, now + 5_000)
  assert.equal(isReady(service, 'enroll', 'ABC234', enrollJob.id), true)
  assert.equal(service.list('enroll', 'ABC234').length, 1)
  assert.equal(service.list('collect', 'ABC234').length, 0)
  assert.equal(service.get('collect', 'ABC234', enrollJob.id), null, '任务与资源绑定')

  const info = service.getDownloadInfo('enroll', 'ABC234', enrollJob.id)
  assert.ok(info && info.state === 'ready')
  assert.equal(info.bytes, 5)
  assert.deepEqual([...readFileSync(info.filePath)], [1, 2, 3, 4, 5])
  assert.equal(guards.exportGate.isBusy('enroll|ABC234'), false, '成功后释放导出互斥')
  const release = guards.exportGate.tryAcquire('enroll|ABC234')
  assert.ok(release)
  release()

  now += 6_000
  assert.deepEqual(service.list('enroll', 'ABC234'), [])
  assert.equal(service.get('enroll', 'ABC234', enrollJob.id), null)
  assert.equal(existsSync(info.filePath), false, '过期任务文件被清理')
  assert.equal(guards.exportGate.isBusy('enroll|ABC234'), false)
  await service.close()
})

function isReady(service: ExportJobService, kind: 'enroll' | 'collect', resourceId: string, jobId: string): boolean {
  const info = service.getDownloadInfo(kind, resourceId, jobId)
  return info?.state === 'ready'
}

test('后台导出任务重启恢复：未完成任务重新排队，成功文件可持久下载，失败任务释放互斥', { timeout: 10_000 }, async (t) => {
  const dir = makeDir(t)
  const guards = makeGuards()
  let fail = false
  let calls = 0
  const generator: ExportJobGenerator = (input) => {
    calls += 1
    if (fail) throw new Error('模拟导出失败 boom')
    return chunksPayload(`collect-${input.resourceId}.${input.format}`, [Uint8Array.from([9, 8, 7])])
  }

  const first = new ExportJobService({ dir, guards, generator, ttlMs: 60_000, autoStart: false })
  const created = first.create('collect', 'ABC234', 'xlsx')
  assert.equal(created.status, 'queued')
  await first.close()
  assert.equal(guards.exportGate.isBusy('collect|ABC234'), false, '关停释放导出互斥')

  const second = new ExportJobService({ dir, guards, generator, ttlMs: 60_000, autoStart: false })
  const restored = second.list('collect', 'ABC234')
  assert.equal(restored.length, 1)
  assert.equal(restored[0]?.id, created.id)
  assert.equal(restored[0]?.status, 'queued')
  second.start()
  await waitFor(() => second.get('collect', 'ABC234', created.id)?.status === 'succeeded')
  assert.equal(calls, 1)
  const info = second.getDownloadInfo('collect', 'ABC234', created.id)
  assert.ok(info && info.state === 'ready')
  assert.equal(info.bytes, 3)
  const payloadPath = info.filePath
  await second.close()

  const third = new ExportJobService({ dir, guards, generator, ttlMs: 60_000, autoStart: false })
  const persisted = third.get('collect', 'ABC234', created.id)
  assert.equal(persisted?.status, 'succeeded')
  const persistedInfo = third.getDownloadInfo('collect', 'ABC234', created.id)
  assert.ok(persistedInfo && persistedInfo.state === 'ready')
  assert.equal(persistedInfo.filePath, payloadPath)
  assert.deepEqual([...readFileSync(payloadPath)], [9, 8, 7])
  third.start()

  fail = true
  const failing = third.create('collect', 'ABC234', 'csv')
  await waitFor(() => third.get('collect', 'ABC234', failing.id)?.status === 'failed')
  const failed = third.get('collect', 'ABC234', failing.id)
  assert.match(failed?.error ?? '', /模拟导出失败 boom/)
  assert.equal(failed?.bytes, null)
  assert.equal(failed?.expiresAt, failed!.finishedAt! + 60_000)
  const failedInfo = third.getDownloadInfo('collect', 'ABC234', failing.id)
  assert.ok(failedInfo && failedInfo.state === 'failed')
  assert.equal(guards.exportGate.isBusy('collect|ABC234'), false, '失败后释放导出互斥')
  const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(leftovers, [])
  await third.close()
})

test('后台导出任务关停中断：进行中任务回到队列，重启后重新生成完整文件', { timeout: 10_000 }, async (t) => {
  const dir = makeDir(t)
  const guards = makeGuards()
  let releaseChunk: (() => void) | null = null
  let firstRun = true
  const generator: ExportJobGenerator = () => ({
    filename: 'partial.xlsx',
    asciiFilename: 'partial.xlsx',
    chunks: (async function* () {
      yield Uint8Array.from([1])
      if (firstRun) {
        firstRun = false
        await new Promise<void>((resolve) => { releaseChunk = resolve })
      }
      yield Uint8Array.from([2, 3])
    })(),
  } as unknown as StreamingExportWorkbook)

  const service = new ExportJobService({ dir, guards, generator, ttlMs: 60_000 })
  const created = service.create('enroll', 'ABC234', 'xlsx')
  await waitFor(() => service.get('enroll', 'ABC234', created.id)?.status === 'running')
  await waitFor(() => releaseChunk !== null)
  const closing = service.close()
  releaseChunk!()
  await closing
  const paused = service.get('enroll', 'ABC234', created.id)
  assert.equal(paused?.status, 'queued', '关停不把任务标成失败')
  assert.equal(paused?.startedAt, null)
  assert.equal(paused?.bytes, null)
  assert.equal(guards.exportGate.isBusy('enroll|ABC234'), false)
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.bin.tmp')), [])

  const restarted = new ExportJobService({ dir, guards, generator, ttlMs: 60_000, autoStart: false })
  restarted.start()
  await waitFor(() => restarted.get('enroll', 'ABC234', created.id)?.status === 'succeeded')
  const info = restarted.getDownloadInfo('enroll', 'ABC234', created.id)
  assert.ok(info && info.state === 'ready')
  assert.deepEqual([...readFileSync(info.filePath)], [1, 2, 3])
  await restarted.close()
})

test('后台导出任务数量上限与文件丢失标记', { timeout: 10_000 }, async (t) => {
  const dir = makeDir(t)
  const guards = makeGuards()
  const generator: ExportJobGenerator = () =>
    chunksPayload('limit.xlsx', [Uint8Array.from([42, 43])])
  const service = new ExportJobService({ dir, guards, generator, maxJobs: 1, ttlMs: 60_000, autoStart: false })
  const job = service.create('enroll', 'ABC234', 'xlsx')
  assert.throws(() => service.create('collect', 'DEF234', 'xlsx'), ExportJobLimitError)
  service.start()
  await waitFor(() => service.get('enroll', 'ABC234', job.id)?.status === 'succeeded')
  const info = service.getDownloadInfo('enroll', 'ABC234', job.id)
  assert.ok(info && info.state === 'ready')
  rmSync(info.filePath)
  const missing = service.getDownloadInfo('enroll', 'ABC234', job.id)
  assert.ok(missing && missing.state === 'missing')
  assert.match(missing.job.error ?? '', /导出文件已丢失/)
  assert.equal(service.get('enroll', 'ABC234', job.id)?.status, 'failed')
  await service.close()
})

test('后台导出任务定期 TTL 清理：不依赖列表查询并清理结果文件与元数据', { timeout: 5_000 }, async (t) => {
  const dir = makeDir(t)
  const guards = makeGuards()
  let now = 10_000
  const service = new ExportJobService({
    dir,
    guards,
    now: () => now,
    ttlMs: 30,
    cleanupIntervalMs: 10,
    autoStart: false,
    generator: () => chunksPayload('ttl.xlsx', [Uint8Array.from([7, 8])]),
  })
  const job = service.create('enroll', 'ABC234', 'xlsx')
  service.start()
  await waitFor(() => service.get('enroll', 'ABC234', job.id)?.status === 'succeeded')
  const payload = join(dir, `${job.id}.bin`)
  assert.equal(existsSync(payload), true)

  now += 1_000
  await waitFor(() => service.stats().jobs === 0)
  assert.equal(existsSync(payload), false, '定期清理删除过期结果文件')
  const disk = JSON.parse(readFileSync(join(dir, 'jobs.json'), 'utf8')) as { jobs: unknown[] }
  assert.deepEqual(disk.jobs, [])
  await service.close()
})

test('jobs.json 原子持久化：fsync 失败回滚且保留原文件、清理独占临时文件', { timeout: 5_000 }, async (t) => {
  const dir = makeDir(t)
  const guards = makeGuards()
  const service = new ExportJobService({
    dir,
    guards,
    autoStart: false,
    generator: () => chunksPayload('atomic.xlsx', [Uint8Array.from([1])]),
  })
  const first = service.create('enroll', 'ABC234', 'xlsx')
  const metaPath = join(dir, 'jobs.json')
  const before = readFileSync(metaPath)

  const originalFsync = fs.fsyncSync
  fs.fsyncSync = (() => {
    throw Object.assign(new Error('模拟 fsync 失败'), { code: 'EIO', syscall: 'fsync' })
  }) as typeof fs.fsyncSync
  syncBuiltinESMExports()
  try {
    assert.throws(() => service.create('collect', 'DEF234', 'csv'), ExportJobPersistenceError)
  } finally {
    fs.fsyncSync = originalFsync
    syncBuiltinESMExports()
  }

  assert.deepEqual(readFileSync(metaPath), before, '持久化失败不覆盖原 jobs.json')
  assert.deepEqual(service.list('enroll', 'ABC234').map((item) => item.id), [first.id])
  assert.deepEqual(service.list('collect', 'DEF234'), [])
  assert.equal(guards.exportGate.isBusy('collect|DEF234'), false, '持久化失败回滚任务互斥')
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith('.tmp')), [], '临时文件已清理')
  await service.close()
})

test('jobs.json 损坏时保留原件副本，不因关闭覆盖为空表，新任务仍可持久化', { timeout: 5_000 }, async (t) => {
  const dir = makeDir(t)
  const metaPath = join(dir, 'jobs.json')
  const corrupt = '{not-valid-json'
  writeFileSync(metaPath, corrupt)
  const guards = makeGuards()
  const generator: ExportJobGenerator = () =>
    chunksPayload('recovered.csv', [Uint8Array.from([3, 4])])

  const first = new ExportJobService({ dir, guards, generator, autoStart: false })
  assert.deepEqual(first.list('enroll', 'ABC234'), [])
  await first.close()
  assert.equal(readFileSync(metaPath, 'utf8'), corrupt, '无变更关闭不得覆盖损坏原件')
  const backup = join(dir, 'jobs.json.corrupt')
  assert.equal(readFileSync(backup, 'utf8'), corrupt, '损坏原件已保留副本')

  const second = new ExportJobService({ dir, guards, generator, autoStart: false })
  const job = second.create('collect', 'ABC234', 'csv', 'owner')
  const disk = JSON.parse(readFileSync(metaPath, 'utf8')) as { jobs: Array<{ id: string }> }
  assert.deepEqual(disk.jobs.map((item) => item.id), [job.id])
  assert.equal(readFileSync(backup, 'utf8'), corrupt, '新写入不影响损坏原件备份')
  second.start()
  await waitFor(() => second.get('collect', 'ABC234', job.id)?.status === 'succeeded')
  await second.close()
})

test('删除资源对应的导出任务清理元数据与 .bin 结果文件，且不影响其他资源任务', { timeout: 5_000 }, async (t) => {
  const dir = makeDir(t)
  const guards = makeGuards()
  const service = new ExportJobService({
    dir,
    guards,
    generator: (input) => chunksPayload(`${input.resourceId}.xlsx`, [Uint8Array.from([5])]),
  })
  const removedJob = service.create('collect', 'ABC234', 'xlsx')
  const keptJob = service.create('collect', 'DEF234', 'xlsx')
  await waitFor(() =>
    service.get('collect', 'ABC234', removedJob.id)?.status === 'succeeded' &&
    service.get('collect', 'DEF234', keptJob.id)?.status === 'succeeded')
  const removedFile = join(dir, `${removedJob.id}.bin`)
  const keptFile = join(dir, `${keptJob.id}.bin`)
  assert.equal(existsSync(removedFile), true)
  assert.equal(existsSync(keptFile), true)

  assert.equal(service.removeResourceJobs('collect', 'ABC234'), 1)
  assert.equal(existsSync(removedFile), false)
  assert.equal(existsSync(keptFile), true)
  assert.deepEqual(service.list('collect', 'ABC234'), [])
  assert.deepEqual(service.list('collect', 'DEF234').map((job) => job.id), [keptJob.id])
  const disk = JSON.parse(readFileSync(join(dir, 'jobs.json'), 'utf8')) as { jobs: Array<{ id: string }> }
  assert.deepEqual(disk.jobs.map((item) => item.id), [keptJob.id])
  await service.close()
})
