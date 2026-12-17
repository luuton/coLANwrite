import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { isValidShortCode } from '@colanwrite/shared/protocol'
import {
  COLLECT_MAX_SHARDS,
  isCollectFormStatus,
  normalizeCollectDeadlineAt,
  normalizeStoredCollectColumns,
  type CollectForm,
  type CollectFormStatus,
} from '@colanwrite/shared/collect'
import { logger } from './logger.ts'
import {
  enrollSiblingPath,
  isInt,
  isRecord,
  isTimestamp,
  replaceFileSync,
  sha256Hex,
  stableStringify,
} from './enroll-store.ts'

const log = logger.child('forms-store')

export const MAX_FORMS = 200
export const OWNER_HASH_RE = /^[0-9a-f]{64}$/
const CHECKSUM_RE = /^[0-9a-f]{64}$/
const SNAPSHOT_VERSION = 2
const WAL_VERSION = 1
const MAX_WAL_OPS = 100_000

export const DEFAULT_WAL_COMPACT_BYTES = 1024 * 1024
export const DEFAULT_WAL_COMPACT_RECORDS = 500
export const DEFAULT_WAL_IDLE_COMPACT_MS = 30_000
export const DEFAULT_WAL_COMPACT_INTERVAL_MS = 5 * 60 * 1000

/** 持久化失败时调用方必须回滚内存，接口层据此返回 503，而不是给出虚假的成功。 */
export class CollectPersistenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CollectPersistenceError'
  }
}

export interface FormRecord {
  form: CollectForm
  /** 创建者 token 的摘要；null 仅出现在旧版 v1 迁移记录中（不可管理、不可协同） */
  ownerHash: string | null
}

export interface FormStoreOptions {
  /** WAL 字节数达到该阈值后压实；默认 1 MiB */
  compactAfterBytes?: number
  /** WAL 记录数达到该阈值后压实；默认 500 条 */
  compactAfterRecords?: number
  /** 最后一次写入后空闲多久压实；默认 30 秒；<=0 关闭 */
  idleCompactMs?: number
  /** 周期压实间隔；默认 5 分钟；<=0 关闭 */
  compactIntervalMs?: number
}

export function formsWalPathFor(filePath: string): string {
  return enrollSiblingPath(filePath, '.wal')
}

function cloneForm(form: CollectForm): CollectForm {
  return {
    ...form,
    columns: form.columns.map((column) => ({
      ...column,
      ...(column.options ? { options: [...column.options] } : {}),
    })),
  }
}

function cloneRecord(record: FormRecord): FormRecord {
  return { form: cloneForm(record.form), ownerHash: record.ownerHash }
}

export function serializeFormRecord(record: FormRecord): Record<string, unknown> {
  return { ...record.form, ownerHash: record.ownerHash }
}

export function parseStoredForm(value: unknown, version: 1 | 2): FormRecord {
  if (!isRecord(value) ||
      typeof value.id !== 'string' || !isValidShortCode(value.id) || value.id !== value.id.toUpperCase() ||
      typeof value.title !== 'string' || value.title.trim().length === 0 || value.title.length > 80 ||
      !isTimestamp(value.createdAt) || !isTimestamp(value.updatedAt) ||
      typeof value.shardCount !== 'number' || !Number.isInteger(value.shardCount) ||
      value.shardCount < 1 || value.shardCount > COLLECT_MAX_SHARDS) {
    throw new Error('收集表记录格式不正确')
  }
  let ownerHash: string | null = null
  if (version === 2) {
    if (value.ownerHash === null) ownerHash = null
    else if (typeof value.ownerHash === 'string' && OWNER_HASH_RE.test(value.ownerHash)) ownerHash = value.ownerHash
    else throw new Error('收集表创建者凭证格式不正确')
  }
  const columns = normalizeStoredCollectColumns(value.columns)
  if (!columns.ok) throw new Error(columns.error)
  // 旧版 v1/v2 记录可能缺少 status / deadlineAt：安全默认为开放、无截止时间
  let status: CollectFormStatus = 'open'
  if (value.status !== undefined) {
    if (!isCollectFormStatus(value.status)) throw new Error('收集表状态格式不正确')
    status = value.status
  }
  let deadlineAt: number | null = null
  if (value.deadlineAt !== undefined) {
    const normalizedDeadline = normalizeCollectDeadlineAt(value.deadlineAt)
    if (!normalizedDeadline.ok) throw new Error(normalizedDeadline.error)
    deadlineAt = normalizedDeadline.value
  }
  return {
    form: {
      id: value.id,
      title: value.title,
      columns: columns.value,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      shardCount: value.shardCount,
      status,
      deadlineAt,
    },
    ownerHash,
  }
}

const FORMS_INDEX_CHECKSUM_RE = /^[0-9a-f]{64}$/

export function formsIndexChecksum(forms: unknown): string {
  return createHash('sha256').update(JSON.stringify({ version: 2, forms })).digest('hex')
}

interface ParsedSnapshot {
  records: FormRecord[]
  version: 1 | 2
}

function parseSnapshot(data: unknown): ParsedSnapshot {
  if (!isRecord(data) || (data.version !== 1 && data.version !== 2) ||
      !Array.isArray(data.forms) || data.forms.length > MAX_FORMS) {
    throw new Error('收集表索引版本或格式不支持')
  }
  // 新写入的 v2 索引带 SHA-256 校验和；旧文件缺少 checksum 时兼容读取
  if (data.checksum !== undefined && data.version === 2) {
    if (typeof data.checksum !== 'string' || !FORMS_INDEX_CHECKSUM_RE.test(data.checksum) ||
        formsIndexChecksum(data.forms) !== data.checksum) {
      throw new Error('收集表索引校验和不匹配，文件可能已损坏或被修改')
    }
  }
  const version = data.version
  const records = data.forms.map((item) => parseStoredForm(item, version))
  if (new Set(records.map((record) => record.form.id)).size !== records.length) {
    throw new Error('收集表 ID 重复')
  }
  return { records, version }
}

type WalOp =
  | { type: 'putForm'; record: Record<string, unknown> }
  | { type: 'deleteForm'; formId: string }

interface ParsedWalRecord {
  v: 1
  seq: number
  ops: WalOp[]
  checksum: string
}

function parseWalOp(raw: unknown): WalOp {
  if (!isRecord(raw) || typeof raw.type !== 'string') throw new Error('收集表日志操作格式不正确')
  if (raw.type === 'putForm') {
    if (!isRecord(raw.record)) throw new Error('收集表日志操作格式不正确')
    return { type: 'putForm', record: raw.record }
  }
  if (raw.type === 'deleteForm') {
    if (typeof raw.formId !== 'string' || !isValidShortCode(raw.formId) ||
        raw.formId !== raw.formId.toUpperCase()) {
      throw new Error('收集表日志操作格式不正确')
    }
    return { type: 'deleteForm', formId: raw.formId }
  }
  throw new Error('收集表日志操作格式不正确')
}

function parseWalRecord(raw: unknown): ParsedWalRecord {
  if (!isRecord(raw) ||
      raw.v !== WAL_VERSION ||
      !isInt(raw.seq, 1, Number.MAX_SAFE_INTEGER) ||
      !Array.isArray(raw.ops) || raw.ops.length === 0 || raw.ops.length > MAX_WAL_OPS ||
      typeof raw.checksum !== 'string' || !CHECKSUM_RE.test(raw.checksum)) {
    throw new Error('收集表日志记录格式不正确')
  }
  const expected = sha256Hex(stableStringify({ v: raw.v, seq: raw.seq, ops: raw.ops }))
  if (expected !== raw.checksum) throw new Error('收集表日志校验和不匹配')
  const ops = raw.ops.map(parseWalOp)
  return { v: WAL_VERSION, seq: raw.seq, ops, checksum: raw.checksum }
}

function applyWalRecord(records: Map<string, FormRecord>, record: ParsedWalRecord): void {
  for (const op of record.ops) {
    switch (op.type) {
      case 'putForm': {
        const parsed = parseStoredForm(op.record, 2)
        records.set(parsed.form.id, parsed)
        break
      }
      case 'deleteForm': {
        records.delete(op.formId)
        break
      }
    }
  }
}

function detailFromCause(cause: unknown): string {
  const native = cause as NodeJS.ErrnoException | undefined
  return [native?.code, native?.syscall].filter(Boolean).join(' / ')
}

function persistenceError(action: string, cause: unknown): CollectPersistenceError {
  const detail = detailFromCause(cause)
  return new CollectPersistenceError(
    `${action}${detail ? `（${detail}）` : ''}；请检查数据目录是否可写或文件是否被占用`,
    { cause },
  )
}

/**
 * 收集表元数据持久化：快照（forms.json）+ 追加日志（forms.wal）。
 *
 * - 快照保留 v2 结构并可选带 `checksum`（SHA-256，覆盖 {version,forms}）；
 *   旧 v1/v2 无校验和文件仍可加载。
 * - 每次元数据变更相对于上次持久化基线计算最小差异，只把变更的表单作为单条带校验和的
 *   WAL 记录追加并 fsync；失败时调用方回滚内存。
 * - 读取时先加载快照，再按顺序重放 WAL；末尾截断的半行记录会被忽略并截断（警告），
 *   非末尾损坏或校验和不匹配则抛出 CollectPersistenceError 且不改动任何文件。
 * - 压实会原子替换快照（含校验和）后删除 WAL；若压实失败保留 WAL 以便恢复。
 */
export class FileFormStore {
  readonly filePath: string
  readonly walPath: string
  private readonly compactAfterBytes: number
  private readonly compactAfterRecords: number
  private readonly idleCompactMs: number
  private readonly compactIntervalMs: number
  private baseline: FormRecord[] | null = null
  private baselineSigs = new Map<string, string>()
  private lastSeq = 0
  private walRecords = 0
  private walSize = 0
  private pendingTruncateAt: number | null = null
  private appendNeedsNewline = false
  private snapshotNeedsRewrite = false
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private intervalTimer: ReturnType<typeof setInterval> | null = null

  constructor(filePath: string, options: FormStoreOptions = {}) {
    this.filePath = resolve(filePath)
    this.walPath = formsWalPathFor(this.filePath)
    this.compactAfterBytes = options.compactAfterBytes ?? DEFAULT_WAL_COMPACT_BYTES
    this.compactAfterRecords = options.compactAfterRecords ?? DEFAULT_WAL_COMPACT_RECORDS
    this.idleCompactMs = options.idleCompactMs ?? DEFAULT_WAL_IDLE_COMPACT_MS
    this.compactIntervalMs = options.compactIntervalMs ?? DEFAULT_WAL_COMPACT_INTERVAL_MS
  }

  load(): FormRecord[] {
    try {
      const snapshot = this.readSnapshot()
      const walStat = statSync(this.walPath, { throwIfNoEntry: false })
      const walSize = walStat?.isFile() ? walStat.size : 0
      if (!snapshot && walSize > 0) {
        throw new Error('收集表日志存在但缺少状态快照')
      }
      if (!snapshot) {
        this.baseline = null
        return []
      }
      const records = new Map(snapshot.records.map((record) => [record.form.id, record]))
      this.lastSeq = 0
      this.walRecords = 0
      this.walSize = walSize
      this.pendingTruncateAt = null
      this.appendNeedsNewline = false
      if (walSize > 0) {
        const result = this.readWal()
        for (const record of result.records) {
          applyWalRecord(records, record)
        }
        this.lastSeq = result.lastSeq
        this.walRecords = result.records.length
        this.walSize = result.size
        this.pendingTruncateAt = result.pendingTruncateAt
        this.appendNeedsNewline = result.needsNewline
      }
      const loaded = [...records.values()]
      this.snapshotNeedsRewrite = snapshot.version === 1
      this.setBaseline(loaded)
      return loaded
    } catch (cause) {
      if (cause instanceof CollectPersistenceError) throw cause
      throw new CollectPersistenceError('无法读取收集表索引；请保留原文件并检查数据目录', { cause })
    }
  }

  private readSnapshot(): ParsedSnapshot | null {
    let raw: string
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null
      throw cause
    }
    return parseSnapshot(JSON.parse(raw) as unknown)
  }

  /**
   * 读取 WAL 原始字节并按行解析；仅最后一行 JSON 不完整时视为写盘中途崩溃的残行并截断/忽略。
   * 校验和错误或非末尾坏行会抛错且不修改文件。
   */
  private readWal(): {
    records: ParsedWalRecord[]
    lastSeq: number
    size: number
    pendingTruncateAt: number | null
    needsNewline: boolean
  } {
    const buffer = readFileSync(this.walPath)
    const segments: Array<{ start: number; end: number; hasNewline: boolean }> = []
    let start = 0
    for (let i = 0; i < buffer.length; i++) {
      if (buffer[i] === 0x0A) {
        segments.push({ start, end: i, hasNewline: true })
        start = i + 1
      }
    }
    if (start < buffer.length) segments.push({ start, end: buffer.length, hasNewline: false })

    const records: ParsedWalRecord[] = []
    let lastSeq = 0
    let tornAt: number | null = null
    let needsNewline = false
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index]!
      let text = buffer.subarray(segment.start, segment.end).toString('utf8')
      if (text.endsWith('\r')) text = text.slice(0, -1)
      if (!text.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (cause) {
        // 只有末尾且未以换行结束的半行才视为崩溃残行；完整行损坏必须报错并保留原文件
        const isIncompleteFinal = index === segments.length - 1 && !segment.hasNewline
        if (!isIncompleteFinal) {
          throw new CollectPersistenceError('收集表日志包含损坏记录；请保留原文件并检查数据目录', { cause })
        }
        tornAt = segment.start
        log.warn('forms-wal-torn-tail', {
          file: this.walPath,
          droppedBytes: buffer.length - segment.start,
          committedRecords: records.length,
        })
        break
      }
      const record = parseWalRecord(parsed)
      if (record.seq > lastSeq) lastSeq = record.seq
      records.push(record)
      if (index === segments.length - 1 && !segment.hasNewline) needsNewline = true
    }
    let pendingTruncateAt: number | null = null
    if (tornAt !== null) {
      try {
        truncateSync(this.walPath, tornAt)
      } catch (error) {
        pendingTruncateAt = tornAt
        log.warn('forms-wal-truncate-failed', { file: this.walPath, error })
      }
    }
    return {
      records,
      lastSeq,
      size: tornAt ?? buffer.length,
      pendingTruncateAt,
      needsNewline,
    }
  }

  private setBaseline(records: readonly FormRecord[]): void {
    this.baseline = records.map(cloneRecord)
    const sigs = new Map<string, string>()
    for (const record of this.baseline) {
      sigs.set(record.form.id, stableStringify(serializeFormRecord(record)))
    }
    this.baselineSigs = sigs
  }

  private computeOps(records: readonly FormRecord[]): WalOp[] {
    if (!this.baseline) throw new Error('收集表存储缺少持久化基线')
    const ops: WalOp[] = []
    const nextIds = new Set<string>()
    for (const record of records) {
      const id = record.form.id
      nextIds.add(id)
      const signature = stableStringify(serializeFormRecord(record))
      if (this.baselineSigs.get(id) !== signature) {
        ops.push({ type: 'putForm', record: serializeFormRecord(record) })
      }
    }
    for (const id of this.baselineSigs.keys()) {
      if (!nextIds.has(id)) ops.push({ type: 'deleteForm', formId: id })
    }
    return ops
  }

  private writeSnapshotAtomic(records: readonly FormRecord[]): void {
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`
    let fd: number | undefined
    let ownsTemp = false
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      fd = openSync(tempPath, 'wx', 0o600)
      ownsTemp = true
      const forms = records.map(serializeFormRecord)
      const payload = { version: SNAPSHOT_VERSION, forms, checksum: formsIndexChecksum(forms) }
      writeFileSync(fd, JSON.stringify(payload) + '\n', 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      replaceFileSync(tempPath, this.filePath)
      ownsTemp = false
    } catch (cause) {
      const native = cause as NodeJS.ErrnoException | undefined
      // 记录错误码/系统调用便于排查 Windows 文件占用导致的替换失败
      log.warn('forms-index-save-failed', {
        code: native?.code ?? 'UNKNOWN',
        syscall: native?.syscall ?? 'unknown',
      })
      throw persistenceError('无法保存收集表索引', cause)
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* 保留原始持久化错误 */ }
      }
      if (ownsTemp) {
        try { unlinkSync(tempPath) } catch { /* 清理失败不覆盖原错误 */ }
      }
    }
  }

  private tryTruncateWal(offset: number): boolean {
    try {
      truncateSync(this.walPath, offset)
      return true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return true
      return false
    }
  }

  private appendWal(ops: WalOp[]): void {
    if (this.pendingTruncateAt !== null) {
      if (!this.tryTruncateWal(this.pendingTruncateAt)) {
        throw new CollectPersistenceError('无法修复收集表日志尾部残留；请检查数据目录')
      }
      this.pendingTruncateAt = null
    }
    const seq = this.lastSeq + 1
    const recordBase = { v: WAL_VERSION, seq, ops }
    const checksum = sha256Hex(stableStringify(recordBase))
    const prefix = this.appendNeedsNewline ? '\n' : ''
    const line = prefix + JSON.stringify({ v: WAL_VERSION, seq, ops, checksum }) + '\n'
    let fd: number | undefined
    let previousSize = 0
    let canRollback = false
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      previousSize = statSync(this.walPath, { throwIfNoEntry: false })?.size ?? 0
      fd = openSync(this.walPath, 'a', 0o600)
      canRollback = true
      writeFileSync(fd, line, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
    } catch (cause) {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* 保留原始持久化错误 */ }
      }
      if (canRollback && !this.tryTruncateWal(previousSize)) {
        this.pendingTruncateAt = previousSize
        log.warn('forms-wal-rollback-truncate-failed', { file: this.walPath })
      }
      throw persistenceError('无法保存收集表索引', cause)
    }
    this.lastSeq = seq
    this.walRecords += 1
    this.walSize = previousSize + Buffer.byteLength(line, 'utf8')
    this.appendNeedsNewline = false
  }

  private removeWal(): boolean {
    try {
      unlinkSync(this.walPath)
      return true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return true
      return false
    }
  }

  private resetWalState(): void {
    this.lastSeq = 0
    this.walRecords = 0
    this.walSize = 0
    this.pendingTruncateAt = null
    this.appendNeedsNewline = false
  }

  private hasPendingWal(): boolean {
    return this.walRecords > 0 || this.walSize > 0
  }

  /** 立即把当前已持久化状态压实为带校验和的新快照并清理 WAL；失败时保留 WAL。 */
  compact(records?: readonly FormRecord[]): void {
    const target = records ?? this.baseline
    if (!target) return
    if (!this.hasPendingWal() && !this.snapshotNeedsRewrite && records === undefined) return
    this.writeSnapshotAtomic(target)
    this.setBaseline(target)
    this.snapshotNeedsRewrite = false
    if (this.hasPendingWal()) {
      if (this.removeWal()) {
        this.resetWalState()
      } else {
        log.warn('forms-wal-unlink-failed', { file: this.walPath })
        throw new CollectPersistenceError('收集表索引已写入快照，但无法清理旧日志；请检查数据目录')
      }
    } else {
      this.resetWalState()
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private safeCompact(): void {
    if (!this.baseline) return
    if (!this.hasPendingWal() && !this.snapshotNeedsRewrite) return
    try {
      this.compact()
    } catch (error) {
      log.warn('forms-wal-compact-failed', { file: this.filePath, error })
    }
  }

  /** 尽力压实（例如删除收集表后）；失败只记录警告并保留 WAL，不会让已成功的删除报错。 */
  tryCompact(): void {
    this.safeCompact()
  }

  private ensureIntervalTimer(): void {
    if (this.intervalTimer !== null || this.compactIntervalMs <= 0) return
    this.intervalTimer = setInterval(() => this.safeCompact(), this.compactIntervalMs)
    this.intervalTimer.unref?.()
  }

  private scheduleIdleCompact(): void {
    if (this.idleCompactMs <= 0) return
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.safeCompact()
    }, this.idleCompactMs)
    this.idleTimer.unref?.()
  }

  private maybeCompactAfterAppend(): void {
    if (this.walRecords >= this.compactAfterRecords || this.walSize >= this.compactAfterBytes) {
      this.safeCompact()
      return
    }
    this.scheduleIdleCompact()
  }

  save(records: readonly FormRecord[]): void {
    if (!this.baseline || this.snapshotNeedsRewrite) {
      // 首次落盘（或从 v1 迁移）：直接原子写快照，避免无基线可重放的 WAL。
      this.writeSnapshotAtomic(records)
      this.setBaseline(records)
      this.snapshotNeedsRewrite = false
      if (this.hasPendingWal()) {
        if (this.removeWal()) this.resetWalState()
        else log.warn('forms-wal-unlink-failed', { file: this.walPath })
      } else {
        this.resetWalState()
      }
      return
    }
    const ops = this.computeOps(records)
    if (ops.length === 0) {
      this.setBaseline(records)
      return
    }
    this.appendWal(ops)
    this.setBaseline(records)
    this.ensureIntervalTimer()
    this.maybeCompactAfterAppend()
  }

  /** 关停时停止定时压实，并尽力把未压实的 WAL 合并进快照；失败只记录警告。 */
  close(records?: readonly FormRecord[]): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (!this.baseline) return
    if (this.pendingTruncateAt !== null) {
      if (this.tryTruncateWal(this.pendingTruncateAt)) {
        this.pendingTruncateAt = null
      } else {
        log.warn('forms-wal-truncate-failed', { file: this.walPath })
        return
      }
    }
    const target = records ?? this.baseline
    if (!this.hasPendingWal()) return
    try {
      this.writeSnapshotAtomic(target)
      this.setBaseline(target)
      if (!this.removeWal()) {
        log.warn('forms-wal-unlink-failed', { file: this.walPath })
        return
      }
      this.resetWalState()
    } catch (error) {
      log.warn('forms-wal-close-compact-failed', { file: this.filePath, error })
    }
  }
}
