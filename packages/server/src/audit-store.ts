/**
 * 持久化操作审计：捕获 app.audit 日志事件，在本实例内存保留最近 N 条，
 * 并以 NDJSON（每行一条 JSON）追加到数据目录 `audit.jsonl`。
 *
 * 设计约束：
 * - 单实例部署；写入失败只告警一次，绝不向业务抛错。
 * - 启动时容忍损坏行 / 不完整尾部；发现损坏或超限时原子压实（临时文件 + 替换）。
 * - 记录字段再次做隐私过滤：不保存学号/名单/口令/令牌/身份凭证/请求或响应正文。
 * - 查询按 seq 倒序（最新在前），支持按 kind/目标短码/事件/级别/游标过滤。
 */
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { normalizeShortCode } from '@colanwrite/shared/protocol'
import {
  logger,
  normalizeFields,
  subscribeAuditLog,
  type AuditLogEvent,
  type LogFields,
} from './logger.ts'
import { isRecord, replaceFileSync } from './enroll-store.ts'
import { DATA_DIR } from './data-dir.ts'

const log = logger.child('audit-store')

export const AUDIT_KINDS = ['room', 'collect', 'enroll', 'system'] as const
export type AuditKind = (typeof AUDIT_KINDS)[number]
export const AUDIT_LEVELS = ['info', 'warn', 'error'] as const
export type AuditEntryLevel = (typeof AUDIT_LEVELS)[number]

export interface AuditEntry {
  seq: number
  ts: string
  level: AuditEntryLevel
  event: string
  kind: AuditKind
  fields: Record<string, unknown>
}

export const DEFAULT_AUDIT_MAX_ENTRIES = 2000
export const HARD_MAX_AUDIT_ENTRIES = 10000
export const DEFAULT_AUDIT_MAX_FILE_BYTES = 2 * 1024 * 1024
export const AUDIT_DEFAULT_QUERY_LIMIT = 100
export const AUDIT_MAX_QUERY_LIMIT = 200

export interface AuditStoreOptions {
  /** 持久化文件路径；传 null 仅内存（测试用）；省略使用 DATA_DIR/audit.jsonl */
  file?: string | null
  /** 内存保留最近条数，默认 2000，硬上限 10000 */
  maxEntries?: number
  /** 文件压实阈值，默认 2 MiB */
  maxFileBytes?: number
  /** 追加达到该条数后触发压实，默认 maxEntries * 2 */
  compactAfterEntries?: number
  now?: () => Date
}

export interface AuditQuery {
  kind?: AuditKind
  system?: string
  form?: string
  room?: string
  event?: string
  level?: AuditEntryLevel
  beforeSeq?: number
  cursor?: number
  limit?: number
}

export interface AuditQueryResult {
  /** 最新在前 */
  entries: AuditEntry[]
  /** 还有更早记录时，将其传给下次请求的 beforeSeq/cursor；否则为 null */
  nextBeforeSeq: number | null
  /** 满足过滤条件的总条数（忽略游标与 limit） */
  total: number
}

export type AuditQueryParseResult =
  | { ok: true; query: AuditQuery }
  | { ok: false; error: string }

const SENSITIVE_KEY = /(password|passwd|pwd|token|secret|authorization|cookie|密码|口令|令牌)/i
const PRIVATE_KEY = /(student|roster|allowlist|credential|identity|body|payload|answer|学号|姓名|名单|身份|正文)/i
const EVENT_NAME_RE = /^[A-Za-z0-9._:-]{1,128}$/
const MAX_FIELD_KEY_LENGTH = 100
const MAX_FIELD_STRING_LENGTH = 500
const MAX_FIELD_DEPTH = 4
const MAX_ARRAY_ITEMS = 50
const MAX_OBJECT_KEYS = 50
const MAX_TOP_LEVEL_FIELDS = 100

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function sanitizeEventName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const event = raw.trim()
  if (!event || event.length > 128 || !EVENT_NAME_RE.test(event)) return null
  return event
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null) return null
  if (typeof value === 'string') {
    return value.length > MAX_FIELD_STRING_LENGTH
      ? value.slice(0, MAX_FIELD_STRING_LENGTH) + '…'
      : value
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return String(value)
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value !== 'object') return undefined
  if (depth >= MAX_FIELD_DEPTH) return '[truncated]'
  if (Array.isArray(value)) {
    return value.slice(0, MAX_ARRAY_ITEMS).map((item) => {
      const safe = sanitizeValue(item, depth + 1)
      return safe === undefined ? null : safe
    })
  }
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_OBJECT_KEYS) break
    const safe = sanitizeFieldEntry(key, item, depth + 1)
    if (safe === undefined) continue
    out[key] = safe
    count += 1
  }
  return out
}

function sanitizeFieldEntry(key: string, value: unknown, depth: number): unknown {
  if (value === undefined) return undefined
  if (PRIVATE_KEY.test(key)) return '[redacted]'
  // 与 logger.normalizeFields 一致：布尔只可能是元信息（如 hasPassword）
  if (SENSITIVE_KEY.test(key) && typeof value !== 'boolean') return '[redacted]'
  return sanitizeValue(value, depth)
}

/** 在 logger 脱敏基础上做递归/长度约束与更严格的隐私字段过滤。 */
export function sanitizeAuditFields(fields?: LogFields | Record<string, unknown>): Record<string, unknown> {
  const normalized = normalizeFields(fields as LogFields | undefined)
  const out: Record<string, unknown> = {}
  let count = 0
  for (const [rawKey, value] of Object.entries(normalized)) {
    if (count >= MAX_TOP_LEVEL_FIELDS) break
    const key = rawKey.slice(0, MAX_FIELD_KEY_LENGTH)
    if (!key) continue
    const safe = sanitizeFieldEntry(key, value, 0)
    if (safe === undefined) continue
    out[key] = safe
    count += 1
  }
  return out
}

/** 根据事件名与现有目标字段推导分类；保持与现有 audit 事件兼容。 */
export function deriveAuditKind(event: string, fields: Record<string, unknown>): AuditKind {
  if (typeof fields['system'] === 'string' || event.startsWith('enroll')) return 'enroll'
  if (typeof fields['form'] === 'string' || event.startsWith('collect')) return 'collect'
  if (typeof fields['room'] === 'string' || event.startsWith('room')) return 'room'
  if (fields['kind'] === 'enroll') return 'enroll'
  if (fields['kind'] === 'collect') return 'collect'
  if (fields['kind'] === 'room') return 'room'
  return 'system'
}

function cloneEntry(entry: AuditEntry): AuditEntry {
  return structuredClone(entry)
}

function parseStoredEntry(value: unknown): AuditEntry | null {
  if (!isRecord(value)) return null
  const seq = value['seq']
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1 || seq > Number.MAX_SAFE_INTEGER) {
    return null
  }
  const ts = value['ts']
  if (typeof ts !== 'string' || ts.length === 0 || ts.length > 64 || Number.isNaN(Date.parse(ts))) {
    return null
  }
  const level = value['level']
  if (typeof level !== 'string' || !(AUDIT_LEVELS as readonly string[]).includes(level)) return null
  const event = sanitizeEventName(value['event'])
  if (!event) return null
  if (!isRecord(value['fields'])) return null
  const fields = sanitizeAuditFields(value['fields'])
  return {
    seq,
    ts,
    level: level as AuditEntryLevel,
    event,
    kind: deriveAuditKind(event, fields),
    fields,
  }
}

function matchesFilters(entry: AuditEntry, query: AuditQuery): boolean {
  if (query.kind !== undefined && entry.kind !== query.kind) return false
  if (query.level !== undefined && entry.level !== query.level) return false
  if (query.event !== undefined && entry.event !== query.event) return false
  if (query.system !== undefined && entry.fields['system'] !== query.system) return false
  if (query.form !== undefined && entry.fields['form'] !== query.form) return false
  if (query.room !== undefined && entry.fields['room'] !== query.room) return false
  return true
}

/** 从查询参数解析审计过滤条件；非法值返回 400 语义的错误信息。 */
export function parseAuditQueryParams(params: URLSearchParams): AuditQueryParseResult {
  const query: AuditQuery = {}

  const rawLimit = params.get('limit')
  if (rawLimit !== null && rawLimit.trim() !== '') {
    const text = rawLimit.trim()
    if (!/^\d+$/.test(text)) return { ok: false, error: 'limit 参数不合法' }
    const value = Number(text)
    if (!Number.isSafeInteger(value) || value < 1) return { ok: false, error: 'limit 参数不合法' }
    query.limit = Math.min(AUDIT_MAX_QUERY_LIMIT, value)
  } else {
    query.limit = AUDIT_DEFAULT_QUERY_LIMIT
  }

  const parseCursor = (name: 'beforeSeq' | 'cursor', raw: string): number | string => {
    const text = raw.trim()
    if (!/^\d+$/.test(text)) return `${name} 参数不合法`
    const value = Number(text)
    if (!Number.isSafeInteger(value) || value < 1) return `${name} 参数不合法`
    return value
  }
  const rawBefore = params.get('beforeSeq')
  const rawCursor = params.get('cursor')
  let beforeSeq: number | undefined
  if (rawBefore !== null) {
    const parsed = parseCursor('beforeSeq', rawBefore)
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    beforeSeq = parsed
  }
  let cursor: number | undefined
  if (rawCursor !== null) {
    const parsed = parseCursor('cursor', rawCursor)
    if (typeof parsed === 'string') return { ok: false, error: parsed }
    cursor = parsed
  }
  if (beforeSeq !== undefined) query.beforeSeq = beforeSeq
  if (cursor !== undefined) query.cursor = cursor
  if (beforeSeq === undefined && cursor !== undefined) query.beforeSeq = cursor

  const rawKind = params.get('kind')
  if (rawKind !== null && rawKind.trim() !== '') {
    const kind = rawKind.trim().toLowerCase()
    if (!(AUDIT_KINDS as readonly string[]).includes(kind)) {
      return { ok: false, error: 'kind 参数不合法' }
    }
    query.kind = kind as AuditKind
  }

  const rawLevel = params.get('level')
  if (rawLevel !== null && rawLevel.trim() !== '') {
    const level = rawLevel.trim().toLowerCase()
    if (!(AUDIT_LEVELS as readonly string[]).includes(level)) {
      return { ok: false, error: 'level 参数不合法' }
    }
    query.level = level as AuditEntryLevel
  }

  const rawEvent = params.get('event')
  if (rawEvent !== null && rawEvent.trim() !== '') {
    const event = sanitizeEventName(rawEvent)
    if (!event) return { ok: false, error: 'event 参数不合法' }
    query.event = event
  }

  for (const key of ['system', 'form', 'room'] as const) {
    const raw = params.get(key)
    if (raw === null) continue
    if (raw.trim() === '') continue
    const code = normalizeShortCode(raw)
    if (!code) return { ok: false, error: `${key} 参数不合法` }
    query[key] = code
  }

  return { ok: true, query }
}

/** 复制并移除若干敏感字段（如给创建者视图隐藏 ip）。 */
export function hideAuditFields(entries: readonly AuditEntry[], hiddenKeys: readonly string[]): AuditEntry[] {
  const hidden = new Set(hiddenKeys)
  return entries.map((entry) => {
    const fields: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(entry.fields)) {
      if (!hidden.has(key)) fields[key] = structuredClone(value)
    }
    return { ...entry, fields }
  })
}

export class AuditStore {
  private readonly file: string | null
  private readonly maxEntries: number
  private readonly maxFileBytes: number
  private readonly compactAfterEntries: number
  private readonly now: () => Date
  private entries: AuditEntry[] = []
  private nextSeq = 1
  private fileEntries = 0
  private fileBytes = 0
  private needsLeadingNewline = false
  private persistWarned = false
  private closed = false

  constructor(options: AuditStoreOptions = {}) {
    this.maxEntries = clampInt(
      options.maxEntries,
      DEFAULT_AUDIT_MAX_ENTRIES,
      1,
      HARD_MAX_AUDIT_ENTRIES,
    )
    this.maxFileBytes = clampInt(
      options.maxFileBytes,
      DEFAULT_AUDIT_MAX_FILE_BYTES,
      1,
      64 * 1024 * 1024,
    )
    this.compactAfterEntries = clampInt(
      options.compactAfterEntries,
      this.maxEntries * 2,
      1,
      100_000,
    )
    this.now = options.now ?? (() => new Date())
    this.file = options.file === undefined
      ? resolve(join(DATA_DIR, 'audit.jsonl'))
      : options.file === null
        ? null
        : resolve(options.file)
    this.load()
  }

  private warnPersistOnce(event: string, error: unknown): void {
    if (this.persistWarned) return
    this.persistWarned = true
    log.warn(event, { file: this.file, error })
  }

  private load(): void {
    if (!this.file) return
    let raw: string
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') this.warnPersistOnce('audit-load-failed', error)
      return
    }
    this.needsLeadingNewline = raw.length > 0 && !raw.endsWith('\n')
    this.fileBytes = Buffer.byteLength(raw, 'utf8')

    const parsed: AuditEntry[] = []
    let badLines = 0
    let renumbered = false
    let lastSeq = 0
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let value: unknown
      try {
        value = JSON.parse(trimmed)
      } catch {
        badLines += 1
        continue
      }
      const entry = parseStoredEntry(value)
      if (!entry) {
        badLines += 1
        continue
      }
      if (entry.seq <= lastSeq) {
        entry.seq = lastSeq + 1
        renumbered = true
      }
      lastSeq = entry.seq
      parsed.push(entry)
    }

    let trimmedOldest = false
    if (parsed.length > this.maxEntries) {
      parsed.splice(0, parsed.length - this.maxEntries)
      trimmedOldest = true
    }
    this.entries = parsed
    this.nextSeq = lastSeq + 1
    this.fileEntries = parsed.length
    if (badLines > 0) {
      log.warn('audit-load-repaired', { file: this.file, badLines, kept: parsed.length })
    }
    if (badLines > 0 || renumbered || trimmedOldest) this.compact()
  }

  private appendLine(entry: AuditEntry): void {
    if (!this.file) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const payload = (this.needsLeadingNewline ? '\n' : '') + JSON.stringify(entry) + '\n'
      const fd = openSync(this.file, 'a', 0o600)
      try {
        writeFileSync(fd, payload, 'utf8')
        fsyncSync(fd)
      } finally {
        try { closeSync(fd) } catch { /* 忽略关闭失败 */ }
      }
      this.needsLeadingNewline = false
      this.fileEntries += 1
      this.fileBytes += Buffer.byteLength(payload, 'utf8')
      if (this.fileEntries >= this.compactAfterEntries || this.fileBytes >= this.maxFileBytes) {
        this.compact()
      }
    } catch (error) {
      // 下次追加前补换行，避免与半截行粘成一条坏记录
      this.needsLeadingNewline = true
      this.warnPersistOnce('audit-persist-failed', error)
    }
  }

  /** 原子压实为最近 maxEntries 条；失败不抛错，只告警一次。 */
  compact(): boolean {
    if (!this.file) return true
    let temp: string | null = null
    let fd: number | null = null
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const payload = this.entries.length > 0
        ? this.entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
        : ''
      temp = `${this.file}.${process.pid}.${randomUUID()}.tmp`
      fd = openSync(temp, 'wx', 0o600)
      writeFileSync(fd, payload, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      replaceFileSync(temp, this.file)
      temp = null
      this.needsLeadingNewline = false
      this.fileEntries = this.entries.length
      this.fileBytes = Buffer.byteLength(payload, 'utf8')
      return true
    } catch (error) {
      this.warnPersistOnce('audit-compact-failed', error)
      return false
    } finally {
      if (fd !== null) { try { closeSync(fd) } catch { /* 忽略 */ } }
      if (temp !== null) { try { unlinkSync(temp) } catch { /* 忽略 */ } }
    }
  }

  /** 记录一条审计事件；任何失败都不向调用方抛错。 */
  record(input: AuditLogEvent): AuditEntry | null {
    if (this.closed) return null
    try {
      if (input.level !== 'info' && input.level !== 'warn' && input.level !== 'error') return null
      const event = sanitizeEventName(input.event)
      if (!event) return null
      let ts = typeof input.ts === 'string' ? input.ts.trim() : ''
      if (!ts || ts.length > 64 || Number.isNaN(Date.parse(ts))) ts = this.now().toISOString()
      const fields = sanitizeAuditFields(input.fields ?? {})
      const entry: AuditEntry = {
        seq: this.nextSeq,
        ts,
        level: input.level,
        event,
        kind: deriveAuditKind(event, fields),
        fields,
      }
      this.nextSeq += 1
      this.entries.push(entry)
      if (this.entries.length > this.maxEntries) {
        this.entries.splice(0, this.entries.length - this.maxEntries)
      }
      if (this.file) this.appendLine(entry)
      return cloneEntry(entry)
    } catch (error) {
      this.warnPersistOnce('audit-record-failed', error)
      return null
    }
  }

  /** 订阅全局审计日志。返回取消订阅函数。 */
  attach(): () => void {
    return subscribeAuditLog((event) => { this.record(event) })
  }

  query(query: AuditQuery = {}): AuditQueryResult {
    const limit = clampInt(query.limit, AUDIT_DEFAULT_QUERY_LIMIT, 1, AUDIT_MAX_QUERY_LIMIT)
    const cursorRaw = query.beforeSeq ?? query.cursor
    const beforeSeq = typeof cursorRaw === 'number' &&
      Number.isInteger(cursorRaw) && cursorRaw > 0
      ? cursorRaw
      : undefined
    const page: AuditEntry[] = []
    let total = 0
    let hasMore = false
    for (let index = this.entries.length - 1; index >= 0; index--) {
      const entry = this.entries[index]!
      if (!matchesFilters(entry, query)) continue
      total += 1
      if (beforeSeq !== undefined && entry.seq >= beforeSeq) continue
      if (page.length < limit) page.push(cloneEntry(entry))
      else hasMore = true
    }
    const nextBeforeSeq = hasMore && page.length > 0 ? page[page.length - 1]!.seq : null
    return { entries: page, nextBeforeSeq, total }
  }

  /** 当前内存记录条数（用于测试/健康检查）。 */
  size(): number {
    return this.entries.length
  }

  close(): void {
    // 追加已是同步 fsync；这里仅禁止后续捕获，不阻塞关闭流程。
    this.closed = true
  }
}
