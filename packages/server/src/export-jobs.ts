import { randomBytes } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync,
  writeFileSync, writeSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  EXPORT_JOB_LIST_LIMIT, isExportJobActive, isExportJobView,
  type ExportJobFormat, type ExportJobKind, type ExportJobStatus, type ExportJobView,
} from '@colanwrite/shared/exportJobs'
import { replaceFileSync } from './enroll-store.ts'
import type { StreamingExportWorkbook } from './excel-export.ts'
import type { FeatureGuards } from './rateLimit.ts'
import { logger } from './logger.ts'

const log = logger.child('export-jobs')
const audit = logger.child('audit')

const DEFAULT_MAX_JOBS = 100
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const GATE_RETRY_MS = 500
const MAX_ERROR_LENGTH = 240
const JOB_ID_RE = /^[0-9a-f]{32}$/
const PAYLOAD_FILE_RE = /^([0-9a-f]{32})\.bin(\.tmp)?$/

export class ExportJobBusyError extends Error {
  constructor(message = '该资源已有导出任务正在进行，请等待完成后再试') {
    super(message)
    this.name = 'ExportJobBusyError'
  }
}

export class ExportJobLimitError extends Error {
  constructor(message = '后台导出任务数量已达上限，请稍后重试或等待较早任务过期') {
    super(message)
    this.name = 'ExportJobLimitError'
  }
}

export class ExportJobPersistenceError extends Error {
  constructor(message = '导出任务暂时无法保存，请稍后重试') {
    super(message)
    this.name = 'ExportJobPersistenceError'
  }
}

export interface ExportJobGeneratorInput {
  kind: ExportJobKind
  resourceId: string
  format: ExportJobFormat
}

/** 生成器返回流式导出负载；资源不存在返回 null；worker 写入磁盘后标记完成/失败 */
export type ExportJobGenerator = (
  input: ExportJobGeneratorInput,
) => StreamingExportWorkbook | null | Promise<StreamingExportWorkbook | null>

export interface ExportJobServiceOptions {
  /** 持久化目录：jobs.json + 每个成功任务的 <id>.bin */
  dir: string
  guards: FeatureGuards
  generator: ExportJobGenerator
  /** 全局同时保留的任务总数上限（默认 100，含已完成/失败等待过期） */
  maxJobs?: number
  /** 成功/失败后保留时长（默认 24 小时） */
  ttlMs?: number
  now?: () => number
  /** 是否在构造后立即处理已恢复的队列；默认 true。stack 在监听成功/审计挂载后调用 start() */
  autoStart?: boolean
}

interface StoredExportJob extends ExportJobView {
  /** 仅用于 Content-Disposition ASCII 文件名；不返回给浏览器任务列表 */
  asciiFilename: string | null
}

export type ExportJobDownloadInfo =
  | {
      state: 'ready'
      job: ExportJobView
      filePath: string
      filename: string
      asciiFilename: string
      bytes: number
    }
  | { state: 'not-ready'; job: ExportJobView }
  | { state: 'failed'; job: ExportJobView }
  | { state: 'missing'; job: ExportJobView }

class ExportJobCancelledError extends Error {
  constructor() {
    super('export job cancelled during shutdown')
    this.name = 'ExportJobCancelledError'
  }
}

function toView(job: StoredExportJob): ExportJobView {
  return {
    id: job.id,
    kind: job.kind,
    resourceId: job.resourceId,
    format: job.format,
    status: job.status,
    filename: job.filename,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    expiresAt: job.expiresAt,
    bytes: job.bytes,
    error: job.error,
  }
}

function truncateMessage(error: unknown): string {
  const raw = error instanceof Error && error.message ? error.message : String(error)
  const singleLine = raw.replace(/\s+/g, ' ').trim() || '导出生成失败'
  return singleLine.length > MAX_ERROR_LENGTH ? `${singleLine.slice(0, MAX_ERROR_LENGTH)}…` : singleLine
}

function writeAll(fd: number, buffer: Buffer): void {
  let offset = 0
  while (offset < buffer.length) {
    const written = writeSync(fd, buffer, offset, buffer.length - offset)
    if (written <= 0) throw new Error('写入导出文件失败')
    offset += written
  }
}

function auditFields(job: StoredExportJob): Record<string, unknown> {
  return job.kind === 'enroll'
    ? { system: job.resourceId, actor: 'owner' }
    : { form: job.resourceId, actor: 'owner' }
}

function parseStoredJob(value: unknown): StoredExportJob | null {
  if (!isExportJobView(value)) return null
  const raw = value as unknown as Record<string, unknown>
  const asciiFilename = typeof raw['asciiFilename'] === 'string' && raw['asciiFilename'].length > 0
    ? raw['asciiFilename']
    : null
  return {
    id: value.id,
    kind: value.kind,
    resourceId: value.resourceId,
    format: value.format,
    status: value.status,
    filename: value.filename,
    asciiFilename,
    createdAt: value.createdAt,
    startedAt: value.startedAt,
    finishedAt: value.finishedAt,
    expiresAt: value.expiresAt,
    bytes: value.bytes,
    error: value.error,
  }
}

/**
 * 后台导出任务持久化队列：
 * - 同一资源通过 FeatureGuards.exportGate 互斥（与直接流式导出一致）；
 * - 单 worker 顺序处理，分块写入临时文件 + fsync + 原子替换为 <id>.bin；
 * - 元数据原子写入 jobs.json；重启后 queued/running 任务重新排队，已成功文件可继续下载；
 * - 成功/失败后保留 ttlMs（默认 24 小时）并自动清理，关停时未完成任务回到 queued。
 */
export class ExportJobService {
  private readonly dir: string
  private readonly metaPath: string
  private readonly guards: FeatureGuards
  private readonly generator: ExportJobGenerator
  private readonly maxJobs: number
  private readonly ttlMs: number
  private readonly now: () => number
  private readonly jobs = new Map<string, StoredExportJob>()
  private readonly queue: string[] = []
  private readonly gates = new Map<string, () => void>()
  private started: boolean
  private closed = false
  private pumping = false
  private activePromise: Promise<void> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  private closePromise: Promise<void> | undefined

  constructor(options: ExportJobServiceOptions) {
    this.dir = options.dir
    this.metaPath = join(this.dir, 'jobs.json')
    this.guards = options.guards
    this.generator = options.generator
    this.maxJobs = Number.isFinite(options.maxJobs) && (options.maxJobs ?? 0) > 0
      ? Math.floor(options.maxJobs!)
      : DEFAULT_MAX_JOBS
    this.ttlMs = Number.isFinite(options.ttlMs) && (options.ttlMs ?? 0) > 0
      ? Math.floor(options.ttlMs!)
      : DEFAULT_TTL_MS
    this.now = options.now ?? Date.now
    this.started = options.autoStart !== false
    this.load()
    if (this.started) this.start()
  }

  private payloadPath(id: string, suffix: 'bin' | 'bin.tmp' = 'bin'): string {
    return join(this.dir, `${id}.${suffix}`)
  }

  private ensureDir(): void {
    mkdirSync(this.dir, { recursive: true })
  }

  private load(): void {
    let raw: string
    try {
      raw = readFileSync(this.metaPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('export-jobs-load-failed', { dir: this.dir, error })
      }
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      log.warn('export-jobs-load-failed', { dir: this.dir, error })
      return
    }
    if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { jobs?: unknown }).jobs)) {
      log.warn('export-jobs-load-failed', { dir: this.dir, reason: 'invalid-shape' })
      return
    }
    let changed = false
    const now = this.now()
    const loaded: StoredExportJob[] = []
    for (const candidate of (parsed as { jobs: unknown[] }).jobs) {
      const job = parseStoredJob(candidate)
      if (!job) { changed = true; continue }
      if (job.expiresAt !== null && job.expiresAt <= now) { changed = true; continue }
      if (isExportJobActive(job.status)) {
        // 上次进程在任务进行中退出：回到队列，由 worker 重新生成
        job.status = 'queued'
        job.startedAt = null
        job.finishedAt = null
        job.expiresAt = null
        job.filename = null
        job.asciiFilename = null
        job.bytes = null
        job.error = null
        changed = true
      } else if (job.status === 'succeeded' && !existsSync(this.payloadPath(job.id))) {
        job.status = 'failed'
        job.error = '导出文件已丢失，请重新创建导出任务'
        job.asciiFilename = null
        job.finishedAt = now
        job.expiresAt = now + this.ttlMs
        job.bytes = null
        changed = true
      }
      if (this.jobs.has(job.id)) { changed = true; continue }
      this.jobs.set(job.id, job)
      loaded.push(job)
    }
    // 孤儿/临时负载清理：只保留成功任务引用且实际存在的 .bin
    try {
      for (const entry of readdirSync(this.dir)) {
        const match = PAYLOAD_FILE_RE.exec(entry)
        if (!match) continue
        const fileId = match[1]!
        const job = this.jobs.get(fileId)
        const keep = !match[2] && job?.status === 'succeeded' && existsSync(this.payloadPath(fileId))
        if (!keep) {
          try { unlinkSync(join(this.dir, entry)) } catch (error) {
            log.warn('export-job-orphan-cleanup-failed', { dir: this.dir, file: entry, error })
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('export-job-orphan-scan-failed', { dir: this.dir, error })
      }
    }
    // 恢复未完成任务：按创建时间排队并重新占用导出互斥；若互斥暂被外部占用则稍后重试
    const active = loaded.filter((job) => job.status === 'queued').sort((a, b) => a.createdAt - b.createdAt)
    for (const job of active) {
      this.queue.push(job.id)
      const release = this.guards.exportGate.tryAcquire(`${job.kind}|${job.resourceId}`)
      if (release) this.gates.set(job.id, release)
    }
    if (changed) this.persistSafely('export-jobs-load-persist-failed')
  }

  private persist(): void {
    this.ensureDir()
    const payload = JSON.stringify({
      version: 1,
      jobs: [...this.jobs.values()].map((job) => ({ ...job })),
    })
    const tempPath = `${this.metaPath}.tmp`
    writeFileSync(tempPath, payload, { encoding: 'utf8', mode: 0o600 })
    replaceFileSync(tempPath, this.metaPath)
  }

  private persistSafely(event: string): void {
    try {
      this.persist()
    } catch (error) {
      log.warn(event, { dir: this.dir, error })
    }
  }

  private releaseGate(id: string): void {
    const release = this.gates.get(id)
    if (!release) return
    this.gates.delete(id)
    release()
  }

  private removeJob(job: StoredExportJob): void {
    this.releaseGate(job.id)
    for (const suffix of ['bin', 'bin.tmp'] as const) {
      try { unlinkSync(this.payloadPath(job.id, suffix)) } catch { /* 文件不存在可忽略 */ }
    }
    this.jobs.delete(job.id)
  }

  private cleanupExpired(): void {
    const now = this.now()
    let changed = false
    for (const job of [...this.jobs.values()]) {
      if (job.expiresAt !== null && job.expiresAt <= now) {
        this.removeJob(job)
        changed = true
      }
    }
    if (changed) this.persistSafely('export-job-cleanup-persist-failed')
  }

  private scheduleRetry(): void {
    if (this.closed || this.retryTimer !== undefined) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      void this.pump()
    }, GATE_RETRY_MS)
    this.retryTimer.unref()
  }

  /** 启动 worker（幂等）。stack 在监听成功并挂载审计后调用，避免恢复任务过早启动。 */
  start(): void {
    this.started = true
    if (!this.closed) void this.pump()
  }

  /** 创建后台导出任务；调用方已完成创建者鉴权与输入校验 */
  create(kind: ExportJobKind, resourceId: string, format: ExportJobFormat): ExportJobView {
    if (this.closed) throw new ExportJobPersistenceError('服务正在关闭，暂时无法创建导出任务')
    this.cleanupExpired()
    if (this.jobs.size >= this.maxJobs) throw new ExportJobLimitError()
    const gateKey = `${kind}|${resourceId}`
    const release = this.guards.exportGate.tryAcquire(gateKey)
    if (!release) {
      log.warn('export-busy', { kind, id: resourceId, job: 'create' })
      throw new ExportJobBusyError()
    }
    const now = this.now()
    const job: StoredExportJob = {
      id: randomBytes(16).toString('hex'),
      kind,
      resourceId,
      format,
      status: 'queued',
      filename: null,
      asciiFilename: null,
      createdAt: now,
      startedAt: null,
      finishedAt: null,
      expiresAt: null,
      bytes: null,
      error: null,
    }
    this.jobs.set(job.id, job)
    this.gates.set(job.id, release)
    try {
      this.persist()
    } catch (error) {
      this.jobs.delete(job.id)
      this.releaseGate(job.id)
      log.error('export-job-create-persist-failed', { kind, id: resourceId, format, error })
      throw new ExportJobPersistenceError()
    }
    this.queue.push(job.id)
    if (this.started) void this.pump()
    return toView(job)
  }

  list(kind: ExportJobKind, resourceId: string): ExportJobView[] {
    this.cleanupExpired()
    return [...this.jobs.values()]
      .filter((job) => job.kind === kind && job.resourceId === resourceId)
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .slice(0, EXPORT_JOB_LIST_LIMIT)
      .map(toView)
  }

  get(kind: ExportJobKind, resourceId: string, jobId: string): ExportJobView | null {
    this.cleanupExpired()
    if (!JOB_ID_RE.test(jobId)) return null
    const job = this.jobs.get(jobId)
    if (!job || job.kind !== kind || job.resourceId !== resourceId) return null
    return toView(job)
  }

  getDownloadInfo(kind: ExportJobKind, resourceId: string, jobId: string): ExportJobDownloadInfo | null {
    this.cleanupExpired()
    if (!JOB_ID_RE.test(jobId)) return null
    const job = this.jobs.get(jobId)
    if (!job || job.kind !== kind || job.resourceId !== resourceId) return null
    if (isExportJobActive(job.status)) return { state: 'not-ready', job: toView(job) }
    if (job.status === 'failed') return { state: 'failed', job: toView(job) }
    const filePath = this.payloadPath(job.id)
    if (!existsSync(filePath)) {
      job.status = 'failed'
      job.error = '导出文件已丢失，请重新创建导出任务'
      job.asciiFilename = null
      job.finishedAt = this.now()
      job.expiresAt = job.finishedAt + this.ttlMs
      job.bytes = null
      this.persistSafely('export-job-missing-persist-failed')
      return { state: 'missing', job: toView(job) }
    }
    return {
      state: 'ready',
      job: toView(job),
      filePath,
      filename: job.filename ?? `export-${job.id}.${job.format}`,
      asciiFilename: job.asciiFilename ?? `export-${job.id}.${job.format}`,
      bytes: job.bytes ?? 0,
    }
  }

  /** 当前队列快照（诊断/测试） */
  stats(): { jobs: number; queued: number; running: number } {
    let queued = 0
    let running = 0
    for (const job of this.jobs.values()) {
      if (job.status === 'queued') queued += 1
      else if (job.status === 'running') running += 1
    }
    return { jobs: this.jobs.size, queued, running }
  }

  private async pump(): Promise<void> {
    if (this.pumping || this.closed) return
    this.pumping = true
    try {
      while (!this.closed) {
        const id = this.queue[0]
        if (id === undefined) break
        const job = this.jobs.get(id)
        if (!job || job.status !== 'queued') {
          this.queue.shift()
          continue
        }
        if (!this.gates.has(job.id)) {
          const release = this.guards.exportGate.tryAcquire(`${job.kind}|${job.resourceId}`)
          if (!release) {
            this.scheduleRetry()
            break
          }
          this.gates.set(job.id, release)
        }
        this.queue.shift()
        this.activePromise = this.runJob(job)
        try {
          await this.activePromise
        } finally {
          this.activePromise = null
        }
      }
    } finally {
      this.pumping = false
    }
  }

  private async runJob(job: StoredExportJob): Promise<void> {
    const startedAt = this.now()
    job.status = 'running'
    job.startedAt = startedAt
    job.finishedAt = null
    job.expiresAt = null
    job.filename = null
    job.asciiFilename = null
    job.bytes = null
    job.error = null
    this.persistSafely('export-job-start-persist-failed')

    const tempPath = this.payloadPath(job.id, 'bin.tmp')
    const finalPath = this.payloadPath(job.id)
    let renamed = false
    let fd: number | null = null
    try {
      const payload = await this.generator({ kind: job.kind, resourceId: job.resourceId, format: job.format })
      if (this.closed) throw new ExportJobCancelledError()
      if (!payload) {
        throw new Error(job.kind === 'enroll' ? '选课系统不存在或已删除' : '收集表不存在或已删除')
      }
      this.ensureDir()
      fd = openSync(tempPath, 'w', 0o600)
      let bytes = 0
      for await (const chunk of payload.chunks) {
        if (this.closed) throw new ExportJobCancelledError()
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buffer.length
        writeAll(fd, buffer)
      }
      if (this.closed) throw new ExportJobCancelledError()
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      replaceFileSync(tempPath, finalPath)
      renamed = true
      const finishedAt = this.now()
      job.status = 'succeeded'
      job.filename = payload.filename
      job.asciiFilename = payload.asciiFilename
      job.bytes = bytes
      job.finishedAt = finishedAt
      job.expiresAt = finishedAt + this.ttlMs
      job.error = null
      this.releaseGate(job.id)
      this.persistSafely('export-job-finish-persist-failed')
      audit.info(`${job.kind}-export-job-finished`, {
        ...auditFields(job),
        job: job.id,
        format: job.format,
        bytes,
        durationMs: Math.max(0, finishedAt - startedAt),
      })
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd) } catch { /* 已关闭/失效 */ }
        fd = null
      }
      if (!renamed) {
        try { unlinkSync(tempPath) } catch { /* 不存在 */ }
      }
      if (error instanceof ExportJobCancelledError || this.closed) {
        // 关停导致中断：回到 queued，下次启动重新生成；不算失败、不写失败审计
        job.status = 'queued'
        job.startedAt = null
        job.finishedAt = null
        job.expiresAt = null
        job.filename = null
        job.asciiFilename = null
        job.bytes = null
        job.error = null
        this.releaseGate(job.id)
        this.persistSafely('export-job-pause-persist-failed')
        return
      }
      const finishedAt = this.now()
      const message = truncateMessage(error)
      job.status = 'failed'
      job.filename = null
      job.asciiFilename = null
      job.bytes = null
      job.finishedAt = finishedAt
      job.expiresAt = finishedAt + this.ttlMs
      job.error = message
      this.releaseGate(job.id)
      this.persistSafely('export-job-fail-persist-failed')
      log.warn('export-job-failed', {
        kind: job.kind,
        resourceId: job.resourceId,
        job: job.id,
        format: job.format,
        error,
      })
      audit.warn(`${job.kind}-export-job-failed`, {
        ...auditFields(job),
        job: job.id,
        format: job.format,
        error: message,
      })
    }
  }

  /** 停服：停止 worker、取消进行中写盘并释放导出互斥；等待当前任务回到 queued 后返回 */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
    const active = this.activePromise
    this.closePromise = (async () => {
      if (active) await active.catch(() => {})
      for (const id of [...this.gates.keys()]) this.releaseGate(id)
      this.persistSafely('export-job-close-persist-failed')
    })()
    return this.closePromise
  }
}
