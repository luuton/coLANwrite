import { randomUUID } from 'node:crypto'
import { normalizeShortCode, randomShortCode } from '@colanwrite/shared/protocol'
import { isValidOwnerToken } from '@colanwrite/shared/roomOwner'
import { hashPassword, timingSafeEqual } from '@colanwrite/shared/roomAuth'
import {
  COLLECT_DEFAULT_MAX_TOTAL_ROWS, COLLECT_MAX_COLUMNS, COLLECT_MAX_SHARDS, COLLECT_MAX_TITLE_LENGTH,
  assignCollectColumnIds, collectShardCapacity, collectShardDocName,
  isCollectFormStatus, isValidCollectClientToken, looksLikeCollectDocumentName,
  normalizeCollectColumnsDraft, normalizeCollectDeadlineAt, normalizeCollectFormInput,
  parseCollectCellInput, parseCollectShardDocName,
  sanitizeCollectCellValue, summarizeCollectValues,
  type CollectColumn, type CollectColumnSummary, type CollectForm, type CollectFormStatus,
  type CollectPublicForm, type CollectRowData, type CollectShardInfo, type CollectShardList,
  type CollectSubmitResult, type CollectSummary,
} from '@colanwrite/shared/collect'
import { logger } from './logger.ts'
import {
  CollectPersistenceError,
  FileFormStore,
  MAX_FORMS,
  OWNER_HASH_RE,
  type FormRecord,
  type FormStoreOptions,
} from './forms-store.ts'

export { CollectPersistenceError } from './forms-store.ts'

const log = logger.child('forms')
/** 旧版无 ownerHash 的表单不能通过口令校验：用非法 hex 作为不可匹配哨兵 */
const LEGACY_DENY_HASH = 'legacy-ownerless-form-is-not-connectable'

export class CollectValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CollectValidationError'
  }
}
export class CollectLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CollectLimitError'
  }
}
export class CollectNotFoundError extends Error {
  constructor(message = '收集表不存在') {
    super(message)
    this.name = 'CollectNotFoundError'
  }
}
/** 收集表已关闭、归档或超过截止时间，不再接受新的填写 */
export class CollectClosedError extends Error {
  readonly reason: 'closed' | 'archived' | 'deadline'
  constructor(message: string, reason: 'closed' | 'archived' | 'deadline' = 'closed') {
    super(message)
    this.name = 'CollectClosedError'
    this.reason = reason
  }
}

export const COLLECT_SUBMIT_TOKEN_TTL_MS = 10 * 60 * 1000
export const COLLECT_SUBMIT_TOKEN_MAX = 1000

export type CollectRowMutation =
  | { type: 'update'; cells: Record<string, string | number | null> }
  | { type: 'delete' }

export type CollectRowMutator = (
  docName: string,
  rowId: string,
  op: CollectRowMutation,
) => Promise<'ok' | 'not-found'>

export interface CollectRowMutationResult {
  ok: true
  id: string
  shardIndex: number
}

interface ShardColumnStats {
  filled: number
  numberValues: number[] | null
  selectCounts: Record<string, number> | null
  earliest: string | null
  latest: string | null
}

interface ShardStats {
  rowCount: number
  authors: string[]
  columns: ShardColumnStats[]
}

interface ShardCacheEntry {
  version: string
  rows: CollectRowData[]
  stats: ShardStats
  failed: boolean
}

interface FormCacheEntry {
  signature: string
  shards: Map<string, ShardCacheEntry>
  summary?: CollectSummary
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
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

function parseSubmission(form: CollectForm, input: unknown): {
  cells: Record<string, string | number | null>
  author: string
  clientToken?: string
} {
  if (!isRecord(input)) throw new CollectValidationError('提交内容格式不正确')
  if (!isRecord(input.answers)) throw new CollectValidationError('缺少填写内容')
  const answers = input.answers
  let authorRaw = '匿名填写者'
  if (input.author !== undefined) {
    if (typeof input.author !== 'string') throw new CollectValidationError('填写人格式不正确')
    const trimmed = input.author.trim().slice(0, 64)
    if (trimmed) authorRaw = trimmed
  }
  let clientToken: string | undefined
  if (input.clientToken !== undefined) {
    if (!isValidCollectClientToken(input.clientToken)) {
      throw new CollectValidationError('提交令牌格式不正确')
    }
    clientToken = input.clientToken
  }
  const cells: Record<string, string | number | null> = {}
  for (const column of form.columns) {
    const rawAnswer = answers[column.id]
    if (rawAnswer !== undefined && rawAnswer !== null && typeof rawAnswer !== 'string') {
      throw new CollectValidationError(`“${column.label}”的答案格式不正确`)
    }
    const parsed = parseCollectCellInput(column, typeof rawAnswer === 'string' ? rawAnswer : '')
    if (!parsed.ok) throw new CollectValidationError(`“${column.label}”：${parsed.error ?? '输入不合法'}`)
    const value = parsed.value
    const empty = value === null || (typeof value === 'string' && value.trim() === '')
    if (column.required && empty) throw new CollectValidationError(`“${column.label}”为必填项`)
    if (!empty) cells[column.id] = value
  }
  return {
    cells,
    author: authorRaw,
    ...(clientToken !== undefined ? { clientToken } : {}),
  }
}

/** 创建者修改单条记录：answers 只需提供要更新的列；未提供的列保持不变 */
function parseAnswerUpdates(form: CollectForm, input: unknown): Record<string, string | number | null> {
  if (!isRecord(input)) throw new CollectValidationError('修改内容格式不正确')
  if (!isRecord(input.answers)) throw new CollectValidationError('缺少填写内容')
  const answers = input.answers
  const columnsById = new Map(form.columns.map((column) => [column.id, column]))
  const cells: Record<string, string | number | null> = {}
  for (const [key, rawAnswer] of Object.entries(answers)) {
    const column = columnsById.get(key)
    if (!column) throw new CollectValidationError(`未知列：${key}`)
    if (rawAnswer !== undefined && rawAnswer !== null && typeof rawAnswer !== 'string') {
      throw new CollectValidationError(`“${column.label}”的答案格式不正确`)
    }
    const parsed = parseCollectCellInput(column, typeof rawAnswer === 'string' ? rawAnswer : '')
    if (!parsed.ok) throw new CollectValidationError(`“${column.label}”：${parsed.error ?? '输入不合法'}`)
    const value = parsed.value
    const empty = value === null || (typeof value === 'string' && value.trim() === '')
    if (column.required && empty) throw new CollectValidationError(`“${column.label}”为必填项`)
    cells[column.id] = empty ? null : value
  }
  return cells
}

/** 单分片统计贡献：与 summarizeCollectValues 语义一致，可跨分片精确合并 */
function deriveShardStats(columns: readonly CollectColumn[], rows: readonly CollectRowData[]): ShardStats {
  const authors = new Set<string>()
  const stats: ShardColumnStats[] = columns.map((column) => ({
    filled: 0,
    numberValues: column.type === 'number' ? [] : null,
    selectCounts: column.type === 'select'
      ? Object.fromEntries((column.options ?? []).map((option) => [option, 0])) as Record<string, number>
      : null,
    earliest: null,
    latest: null,
  }))
  for (const row of rows) {
    if (typeof row.author === 'string' && row.author.length > 0) authors.add(row.author)
    const cells = row.cells ?? {}
    for (let i = 0; i < columns.length; i++) {
      const column = columns[i]!
      const value = sanitizeCollectCellValue(column, cells[column.id])
      if (value === null) continue
      if (column.type === 'text' && typeof value === 'string' && value.trim() === '') continue
      const columnStats = stats[i]!
      columnStats.filled += 1
      if (column.type === 'number' && typeof value === 'number') {
        columnStats.numberValues!.push(value)
      } else if (column.type === 'select' && typeof value === 'string') {
        columnStats.selectCounts![value] = (columnStats.selectCounts![value] ?? 0) + 1
      } else if (column.type === 'time' && typeof value === 'string') {
        if (columnStats.earliest === null || value < columnStats.earliest) columnStats.earliest = value
        if (columnStats.latest === null || value > columnStats.latest) columnStats.latest = value
      }
    }
  }
  return { rowCount: rows.length, authors: [...authors], columns: stats }
}

/** 合并各分片缓存统计，输出与全量 summarizeCollectValues 完全一致（数字求和保持分片/行顺序） */
function buildSummaryFromShardStats(
  form: CollectForm,
  shards: readonly { index: number; stats: ShardStats }[],
  generatedAt: number,
): CollectSummary {
  const authorSet = new Set<string>()
  const merged = form.columns.map((column) => ({
    filled: 0,
    count: 0, sum: 0, min: Infinity, max: -Infinity,
    selectCounts: column.type === 'select'
      ? Object.fromEntries((column.options ?? []).map((option) => [option, 0])) as Record<string, number>
      : null,
    earliest: null as string | null,
    latest: null as string | null,
  }))
  let totalRows = 0
  for (const shard of shards) {
    totalRows += shard.stats.rowCount
    for (const author of shard.stats.authors) authorSet.add(author)
    for (let i = 0; i < form.columns.length; i++) {
      const column = form.columns[i]!
      const into = merged[i]!
      const from = shard.stats.columns[i]
      if (!from) continue
      into.filled += from.filled
      if (column.type === 'number' && from.numberValues) {
        for (const value of from.numberValues) {
          into.count++
          into.sum += value
          if (value < into.min) into.min = value
          if (value > into.max) into.max = value
        }
      } else if (column.type === 'select' && from.selectCounts && into.selectCounts) {
        for (const [option, count] of Object.entries(from.selectCounts)) {
          into.selectCounts[option] = (into.selectCounts[option] ?? 0) + count
        }
      } else if (column.type === 'time') {
        if (from.earliest !== null && (into.earliest === null || from.earliest < into.earliest)) {
          into.earliest = from.earliest
        }
        if (from.latest !== null && (into.latest === null || from.latest > into.latest)) {
          into.latest = from.latest
        }
      }
    }
  }
  const columns: CollectColumnSummary[] = form.columns.map((column, index) => {
    const acc = merged[index]!
    const summary: CollectColumnSummary = {
      id: column.id,
      label: column.label,
      type: column.type,
      filled: acc.filled,
    }
    if (column.type === 'number') {
      const { count, sum, min, max } = acc
      summary.count = count
      summary.sum = sum
      summary.min = count > 0 ? min : null
      summary.max = count > 0 ? max : null
      summary.avg = count > 0 ? sum / count : null
    } else if (column.type === 'select') {
      summary.counts = acc.selectCounts ?? {}
    } else if (column.type === 'time') {
      summary.earliest = acc.earliest
      summary.latest = acc.latest
    }
    return summary
  })
  return {
    formId: form.id,
    totalRows,
    authors: authorSet.size,
    shards: shards.map((shard) => ({ index: shard.index, rows: shard.stats.rowCount })),
    columns,
    generatedAt,
  }
}

export type AllocateShardResult =
  | { ok: true; index: number; shardCount: number; created: boolean }
  | { ok: false; status: number; error: string; shardCount?: number }

export interface CollectServiceOptions {
  /** 索引持久化路径；null/省略表示仅内存（测试用） */
  file?: string | null
  now?: () => number
  /** 单张收集表所有分片合计允许的有效行数上限；省略时使用 COLLECT_DEFAULT_MAX_TOTAL_ROWS */
  maxTotalRows?: number
  /** 判断某文档名在磁盘上是否已有 .ydoc（避免短码复用时恢复旧内容） */
  documentExists?: (docName: string) => boolean
  /** 统一短码命名空间：已被文档房间或选课系统占用的短码不能分配给收集表 */
  codeTaken?: (code: string) => boolean
  /** WAL/压实参数（测试可调） */
  persistence?: FormStoreOptions
}

/** 服务端后台管理列表使用的收集表摘要（不含创建者摘要/行数据） */
export interface CollectAdminItem {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  shardCount: number
  columnCount: number
  /** 旧版 v1 迁移记录为 false：不可公开、不可协同，但后台仍可清理 */
  hasOwner: boolean
}

/**
 * 收集表元数据与分片管理。
 *
 * 行数据本身只存在 Y.Doc（Hocuspocus 文档 collect-<formId>-shard-<n>）；
 * 这里保存不可变的列定义、分片数量、创建者摘要和跨片汇总所需的行读取器。
 * 默认只有创建者可以读取完整内容/汇总或连接分片文档；填写者只拿到公开表头，
 * 通过 HTTP 提交，由服务端串行分配分片并写入 Y.Doc。
 */
export class CollectService {
  private records = new Map<string, FormRecord>()
  private queues = new Map<string, Promise<void>>()
  private readonly store: FileFormStore | null
  private readonly now: () => number
  private readonly documentExists: (docName: string) => boolean
  private readonly codeTaken: ((code: string) => boolean) | null
  private readonly maxTotalRows: number
  private rowSource: ((docName: string) => CollectRowData[]) | null = null
  private rowSourceSnapshot: ((docName: string) => { rows: CollectRowData[]; version: string }) | null = null
  private rowWriter: ((docName: string, row: CollectRowData) => Promise<void>) | null = null
  private rowMutator: CollectRowMutator | null = null
  /** 按表单/分片缓存行与统计；仅在 snapshot 行源启用时使用 */
  private readonly shardCache = new Map<string, FormCacheEntry>()
  /** 按表单保存最近的幂等提交令牌 -> 首次提交结果（有界 TTL） */
  private readonly submitTokens = new Map<string, Map<string, { result: CollectSubmitResult; at: number }>>()

  constructor(options: CollectServiceOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.store = options.file ? new FileFormStore(options.file, options.persistence) : null
    this.documentExists = options.documentExists ?? (() => false)
    this.codeTaken = options.codeTaken ?? null
    const configuredMax = options.maxTotalRows
    this.maxTotalRows = typeof configuredMax === 'number' && Number.isFinite(configuredMax) && configuredMax > 0
      ? Math.floor(configuredMax)
      : COLLECT_DEFAULT_MAX_TOTAL_ROWS
    const loaded = this.store?.load() ?? []
    this.records = new Map(loaded.map((record) => [record.form.id, record]))
  }

  /** 停止定时压实，并尽力把未压实的 WAL 合并进快照（失败仅告警，不影响关闭流程） */
  close(): void {
    this.store?.close([...this.records.values()])
  }

  /**
   * 由 stack 注入（兼容旧接口）：读取某个分片文档里未删除的行。
   * 未提供 snapshot 行源时不做跨次缓存，保持原有行为。
   */
  setRowSource(source: (docName: string) => CollectRowData[]): void {
    this.rowSource = source
    this.shardCache.clear()
  }

  /**
   * 由 stack 注入（推荐）：读取分片行快照与便宜版本号。
   * 服务层按版本缓存行与派生统计，版本未变化的分片不会重新计算。
   */
  setRowSourceSnapshot(source: (docName: string) => { rows: CollectRowData[]; version: string }): void {
    this.rowSourceSnapshot = source
    this.shardCache.clear()
  }

  /** 由 stack 注入：向分片文档追加一行（服务端 DirectConnection 写入） */
  setRowWriter(writer: (docName: string, row: CollectRowData) => Promise<void>): void {
    this.rowWriter = writer
  }

  /** 由 stack 注入：创建者单条记录修改/删除（实际 Y.Doc 变更由协同层实现） */
  setRowMutator(mutator: CollectRowMutator): void {
    this.rowMutator = mutator
  }

  private rowsOf(docName: string): CollectRowData[] {
    // 统计可降级展示，选片、配额和按行改删必须基于可靠快照。
    if (this.rowSourceSnapshot) {
      const snapshot = this.readSnapshotSafe(docName)
      if (snapshot.failed) throw new CollectPersistenceError('无法读取收集表分片')
      return snapshot.rows
    }
    try {
      return this.rowSource?.(docName) ?? []
    } catch (error) {
      log.warn('row-source-failed', { doc: docName, error })
      return []
    }
  }

  private readSnapshotSafe(docName: string): { rows: CollectRowData[]; version: string; failed: boolean } {
    try {
      const snapshot = this.rowSourceSnapshot?.(docName)
      if (!snapshot || typeof snapshot.version !== 'string' || !Array.isArray(snapshot.rows)) {
        log.warn('row-snapshot-invalid', { doc: docName })
        return { rows: [], version: 'error:invalid', failed: true }
      }
      return {
        rows: snapshot.rows,
        version: snapshot.version,
        // readCollectRowsSnapshot 读取失败时返回 error: 前缀版本，避免缓存失败结果
        failed: snapshot.version.startsWith('error:'),
      }
    } catch (error) {
      log.warn('row-source-failed', { doc: docName, error })
      return { rows: [], version: 'error:throw', failed: true }
    }
  }

  private formCacheSignature(form: CollectForm): string {
    return JSON.stringify({
      title: form.title,
      status: form.status,
      columns: form.columns,
    })
  }

  private getFormCache(form: CollectForm): FormCacheEntry {
    const signature = this.formCacheSignature(form)
    let cache = this.shardCache.get(form.id)
    if (!cache || cache.signature !== signature) {
      cache = { signature, shards: new Map() }
      this.shardCache.set(form.id, cache)
    }
    return cache
  }

  private clearFormCache(formId: string): void {
    this.shardCache.delete(formId)
  }

  private invalidateShardCache(formId: string, docName: string): void {
    this.shardCache.get(formId)?.shards.delete(docName)
  }

  private snapshotShardEntry(form: CollectForm, cache: FormCacheEntry, docName: string): ShardCacheEntry {
    const snapshot = this.readSnapshotSafe(docName)
    const existing = cache.shards.get(docName)
    if (!snapshot.failed && existing && existing.version === snapshot.version) return existing
    delete cache.summary
    const entry: ShardCacheEntry = {
      version: snapshot.version,
      rows: snapshot.rows,
      stats: deriveShardStats(form.columns, snapshot.rows),
      failed: snapshot.failed,
    }
    if (!snapshot.failed) {
      cache.shards.delete(docName)
      cache.shards.set(docName, entry)
    }
    return entry
  }

  private gatherSnapshotEntries(form: CollectForm): Array<{ index: number; docName: string; entry: ShardCacheEntry }> {
    const cache = this.getFormCache(form)
    const expected = new Set<string>()
    const entries: Array<{ index: number; docName: string; entry: ShardCacheEntry }> = []
    for (let index = 0; index < form.shardCount; index++) {
      const docName = collectShardDocName(form.id, index)
      expected.add(docName)
      entries.push({ index, docName, entry: this.snapshotShardEntry(form, cache, docName) })
    }
    for (const cachedDoc of [...cache.shards.keys()]) {
      if (!expected.has(cachedDoc)) {
        cache.shards.delete(cachedDoc)
        delete cache.summary
      }
    }
    return entries
  }

  /** 每次仍检查各分片版本。只有完整、未变化的快照才能复用跨分片汇总。 */
  private snapshotSummary(form: CollectForm, entries: Array<{ index: number; docName: string; entry: ShardCacheEntry }>): CollectSummary {
    const cache = this.shardCache.get(form.id)!
    const generatedAt = this.now()
    if (!cache.summary) {
      const summary = buildSummaryFromShardStats(
        form, entries.map(({ index, entry }) => ({ index, stats: entry.stats })), generatedAt,
      )
      // 失败的分片只为本次请求提供降级数据，不能把它写回缓存。
      if (!entries.every(({ docName, entry }) => cache.shards.get(docName) === entry)) return summary
      cache.summary = summary
    }
    const result = structuredClone(cache.summary)
    result.generatedAt = generatedAt
    return result
  }

  private assertAccepting(form: CollectForm, now: number = this.now()): void {
    if (form.status === 'archived') throw new CollectClosedError('收集表已归档，不再接受新的填写', 'archived')
    if (form.status === 'closed') throw new CollectClosedError('收集表已关闭，不再接受新的填写', 'closed')
    if (form.deadlineAt !== null && now >= form.deadlineAt) {
      throw new CollectClosedError('收集表已过截止时间，不再接受新的填写', 'deadline')
    }
  }

  private pruneSubmitTokens(formId: string, now: number): Map<string, { result: CollectSubmitResult; at: number }> | null {
    const tokens = this.submitTokens.get(formId)
    if (!tokens) return null
    for (const [token, entry] of tokens) {
      if (now - entry.at >= COLLECT_SUBMIT_TOKEN_TTL_MS) tokens.delete(token)
    }
    if (tokens.size === 0) {
      this.submitTokens.delete(formId)
      return null
    }
    return tokens
  }

  private lookupSubmitToken(formId: string, token: string, now: number): CollectSubmitResult | null {
    const tokens = this.pruneSubmitTokens(formId, now)
    return tokens?.get(token)?.result ?? null
  }

  private recordSubmitToken(formId: string, token: string, result: CollectSubmitResult, at: number): void {
    const tokens = this.pruneSubmitTokens(formId, at) ?? new Map<string, { result: CollectSubmitResult; at: number }>()
    tokens.delete(token)
    tokens.set(token, { result, at })
    while (tokens.size > COLLECT_SUBMIT_TOKEN_MAX) {
      const oldest = tokens.keys().next().value
      if (oldest === undefined) break
      tokens.delete(oldest)
    }
    this.submitTokens.set(formId, tokens)
  }

  private resolve(id: string): string | null {
    return normalizeShortCode(id)
  }

  private persist(): void {
    this.store?.save([...this.records.values()])
  }

  private async enqueue<T>(formId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(formId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(task)
    const tail = run.then(() => undefined, () => undefined)
    this.queues.set(formId, tail)
    try {
      return await run
    } finally {
      if (this.queues.get(formId) === tail) this.queues.delete(formId)
    }
  }

  /** 仅创建者接口使用；公开接口请用 publicForm */
  get(id: string): CollectForm | null {
    const code = this.resolve(id)
    if (!code) return null
    const record = this.records.get(code)
    return record ? cloneForm(record.form) : null
  }

  /** 填写者可见的最小定义；旧版无创建者凭证的表单不再暴露 */
  publicForm(id: string): CollectPublicForm | null {
    const code = this.resolve(id)
    if (!code) return null
    const record = this.records.get(code)
    if (!record || !record.ownerHash) return null
    return {
      id: record.form.id,
      title: record.form.title,
      columns: cloneForm(record.form).columns,
      status: record.form.status,
      deadlineAt: record.form.deadlineAt,
    }
  }

  create(input: unknown, ownerHash: string): CollectForm {
    const normalized = normalizeCollectFormInput(input)
    if (!normalized.ok) throw new CollectValidationError(normalized.error)
    if (typeof ownerHash !== 'string' || !OWNER_HASH_RE.test(ownerHash)) {
      throw new CollectValidationError('创建者凭证格式不正确')
    }
    if (this.records.size >= MAX_FORMS) throw new CollectLimitError('收集表数量已达上限')

    for (let attempt = 0; attempt < 20; attempt++) {
      const code = randomShortCode()
      if (this.records.has(code) || this.codeTaken?.(code) === true ||
          this.documentExists(collectShardDocName(code, 0))) continue
      const now = this.now()
      const record: FormRecord = {
        form: {
          id: code,
          title: normalized.value.title,
          columns: assignCollectColumnIds(normalized.value.columns),
          createdAt: now,
          updatedAt: now,
          shardCount: 1,
          status: 'open',
          deadlineAt: null,
        },
        ownerHash,
      }
      this.records.set(code, record)
      try {
        this.persist()
      } catch (error) {
        this.records.delete(code)
        throw error
      }
      return cloneForm(record.form)
    }
    throw new CollectLimitError('无法分配收集表短码，请稍后重试')
  }

  /** 校验创建者 token 是否匹配（哈希后才比较，服务端不存明文） */
  async verifyOwner(id: string, token: unknown): Promise<boolean> {
    const code = this.resolve(id)
    if (!code || typeof token !== 'string' || !isValidOwnerToken(token)) return false
    const record = this.records.get(code)
    if (!record || !record.ownerHash) return false
    const digest = await hashPassword(token)
    return timingSafeEqual(digest, record.ownerHash)
  }

  /** 统一短码解析用：是否占用了该短码（含不可公开的旧版记录） */
  hasCode(id: string): boolean {
    const code = this.resolve(id)
    return code !== null && this.records.has(code)
  }

  /** 服务端后台管理列表：包含旧版无创建者记录的只读摘要；不泄露摘要/行数据 */
  adminList(): CollectAdminItem[] {
    return [...this.records.values()]
      .map((record) => ({
        id: record.form.id,
        title: record.form.title,
        createdAt: record.form.createdAt,
        updatedAt: record.form.updatedAt,
        shardCount: record.form.shardCount,
        columnCount: record.form.columns.length,
        hasOwner: record.ownerHash !== null,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * 服务端后台管理删除收集表：与填写提交共用队列，避免删除瞬间又写入新行；
   * 先持久化新索引，成功后再由调用方断开分片连接并清理 .ydoc；失败回滚内存记录。
   */
  async deleteForm(id: string): Promise<{ id: string; shardCount: number } | null> {
    const code = this.resolve(id)
    if (!code) return null
    return this.enqueue(code, async () => {
      const record = this.records.get(code)
      if (!record) return null
      const snapshot = cloneRecord(record)
      const formId = record.form.id
      const shardCount = record.form.shardCount
      this.records.delete(code)
      try {
        this.persist()
      } catch (error) {
        this.records.set(code, snapshot)
        throw error
      }
      // 删除后尽力压实，避免 forms.json 快照长期残留已删除记录；压实失败保留 WAL 仍可恢复
      this.store?.tryCompact()
      this.clearFormCache(formId)
      this.submitTokens.delete(formId)
      return { id: formId, shardCount }
    })
  }

  /** 任意以 collect- 开头的文档都属于收集表命名空间；即使表单不存在也必须拒绝匿名建房 */
  looksLikeDocument(name: string): boolean {
    return looksLikeCollectDocumentName(name)
  }

  /** 只有已登记且有创建者凭证的开放分片才允许协同连接 */
  hasDocument(name: string): boolean {
    const parsed = parseCollectShardDocName(name)
    if (!parsed) return false
    const record = this.records.get(parsed.formId)
    return !!record && !!record.ownerHash && parsed.index >= 0 && parsed.index < record.form.shardCount
  }

  /** 供 Hocuspocus passwordOf 使用：返回分片所属表单的创建者摘要哨兵/摘要 */
  ownerCredentialForDocument(name: string): string | null {
    const parsed = parseCollectShardDocName(name)
    if (!parsed) return LEGACY_DENY_HASH
    const record = this.records.get(parsed.formId)
    if (!record || parsed.index < 0 || parsed.index >= record.form.shardCount) return LEGACY_DENY_HASH
    return record.ownerHash ?? LEGACY_DENY_HASH
  }

  /** 分片清单与每片行数（来自活跃 Y.Doc 或磁盘 .ydoc；汇总不经过前端） */
  shards(id: string): CollectShardList | null {
    const code = this.resolve(id)
    if (!code) return null
    const record = this.records.get(code)
    if (!record) return null
    const form = record.form
    const entries = this.rowSourceSnapshot ? this.gatherSnapshotEntries(form) : null
    const shards: CollectShardInfo[] = []
    for (let index = 0; index < form.shardCount; index++) {
      const docName = collectShardDocName(form.id, index)
      const rows = entries ? entries[index]!.entry.rows.length : this.rowsOf(docName).length
      shards.push({ index, docName, rows })
    }
    return { formId: form.id, shardCount: form.shardCount, shards }
  }

  /**
   * 申请开放下一分片。
   * 客户端携带它认为的当前最后分片序号 afterIndex：
   * - 恰好是最后一片：新建下一片（并发竞争时只有第一个真正递增）；
   * - 落后一片：说明上一轮竞争刚创建了下一片，直接返回该片（并发客户端共享）；
   * - 落后更多 / 超前：返回 409 让客户端刷新分片清单，避免写错分片。
   */
  allocateNextShard(id: string, afterIndexRaw: unknown): AllocateShardResult {
    const code = this.resolve(id)
    if (!code) return { ok: false, status: 404, error: '收集表不存在' }
    const record = this.records.get(code)
    if (!record) return { ok: false, status: 404, error: '收集表不存在' }
    const form = record.form
    if (typeof afterIndexRaw !== 'number' || !Number.isInteger(afterIndexRaw) ||
        afterIndexRaw < 0 || afterIndexRaw >= COLLECT_MAX_SHARDS) {
      return { ok: false, status: 400, error: '分片序号不合法' }
    }
    const afterIndex = afterIndexRaw
    const count = form.shardCount
    if (afterIndex >= count || afterIndex <= count - 3) {
      return { ok: false, status: 409, error: '分片信息已变化，请刷新后再试', shardCount: count }
    }
    if (afterIndex === count - 2) {
      return { ok: true, index: afterIndex + 1, shardCount: count, created: false }
    }
    if (count >= COLLECT_MAX_SHARDS) {
      return { ok: false, status: 409, error: '分片数量已达上限', shardCount: count }
    }
    const previous = { shardCount: form.shardCount, updatedAt: form.updatedAt }
    form.shardCount = count + 1
    form.updatedAt = this.now()
    try {
      this.persist()
    } catch (error) {
      form.shardCount = previous.shardCount
      form.updatedAt = previous.updatedAt
      throw error
    }
    return { ok: true, index: count, shardCount: form.shardCount, created: true }
  }

  /**
   * 填写者 HTTP 提交：校验答案 -> 按表单串行选片/开片 -> 服务端写入 Y.Doc。
   * 填写者没有 Y.Doc 连接权限，也拿不到其他行；所有写入都经这里排队。
   */
  async submitResponse(id: string, input: unknown): Promise<CollectSubmitResult> {
    const code = this.resolve(id)
    if (!code) throw new CollectNotFoundError()
    const initialRecord = this.records.get(code)
    if (!initialRecord || !initialRecord.ownerHash) throw new CollectNotFoundError()
    const submission = parseSubmission(initialRecord.form, input)

    return this.enqueue(code, async () => {
      const record = this.records.get(code)
      if (!record || !record.ownerHash) throw new CollectNotFoundError()
      const form = record.form
      const createdAt = this.now()

      // 幂等重放：同一 clientToken 已成功提交时直接返回首次结果（即使表单随后关闭/截止）
      if (submission.clientToken) {
        const cached = this.lookupSubmitToken(form.id, submission.clientToken, createdAt)
        if (cached) return { ...cached }
      }
      this.assertAccepting(form, createdAt)
      if (!this.rowWriter) throw new CollectPersistenceError('收集表行写入通道未就绪')
      const responseId = randomUUID()

      // 一次扫描所有分片：既检查总行数上限，也选第一个未满的分片
      let targetIndex = -1
      let totalRows = 0
      for (let index = 0; index < form.shardCount; index++) {
        const count = this.rowsOf(collectShardDocName(form.id, index)).length
        totalRows += count
        if (targetIndex < 0 && count < collectShardCapacity(index)) targetIndex = index
      }
      if (totalRows >= this.maxTotalRows) {
        throw new CollectLimitError(`收集表可容纳的填写数量已达上限（最多 ${this.maxTotalRows} 行）`)
      }
      let createdShard = false
      const previous = { shardCount: form.shardCount, updatedAt: form.updatedAt }
      if (targetIndex < 0) {
        if (form.shardCount >= COLLECT_MAX_SHARDS) throw new CollectLimitError('收集表可容纳的填写数量已达上限')
        targetIndex = form.shardCount
        form.shardCount += 1
        form.updatedAt = createdAt
        createdShard = true
        try {
          this.persist()
        } catch (error) {
          form.shardCount = previous.shardCount
          form.updatedAt = previous.updatedAt
          throw error
        }
      }

      const row: CollectRowData = {
        id: responseId,
        createdAt,
        author: submission.author,
        cells: submission.cells,
      }
      const targetDocName = collectShardDocName(form.id, targetIndex)
      try {
        await this.rowWriter(targetDocName, row)
      } catch (error) {
        if (createdShard) {
          form.shardCount = previous.shardCount
          form.updatedAt = previous.updatedAt
          try { this.persist() } catch (rollbackError) {
            log.warn('submit-rollback-failed', { form: form.id, error: rollbackError })
          }
        }
        throw error
      }
      // 仅在成功写入后记录幂等令牌；写入失败不缓存
      if (submission.clientToken) {
        this.recordSubmitToken(form.id, submission.clientToken, { ok: true, responseId, createdAt }, createdAt)
      }
      this.invalidateShardCache(form.id, targetDocName)
      return { ok: true, responseId, createdAt }
    })
  }

  /**
   * 创建者更新生命周期设置：标题、状态（open/closed/archived）与截止时间。
   * archived 为终态：允许保持 archived 或仅改标题，拒绝重新开放/关闭/修改截止时间。
   */
  async updateSettings(id: string, input: unknown): Promise<CollectForm> {
    const code = this.resolve(id)
    if (!code) throw new CollectNotFoundError()
    if (!isRecord(input)) throw new CollectValidationError('请求格式不正确')
    const hasTitle = input.title !== undefined
    const hasStatus = input.status !== undefined
    const hasDeadline = input.deadlineAt !== undefined || input.deadlineAt === null
    if (!hasTitle && !hasStatus && !hasDeadline) throw new CollectValidationError('缺少要更新的设置')

    let nextTitle: string | undefined
    if (hasTitle) {
      if (typeof input.title !== 'string') throw new CollectValidationError('标题格式不正确')
      const title = input.title.trim()
      if (!title || title.length > COLLECT_MAX_TITLE_LENGTH) {
        throw new CollectValidationError(`标题需为 1-${COLLECT_MAX_TITLE_LENGTH} 个字符`)
      }
      nextTitle = title
    }
    let nextStatus: CollectFormStatus | undefined
    if (hasStatus) {
      if (!isCollectFormStatus(input.status)) throw new CollectValidationError('收集表状态不合法')
      nextStatus = input.status
    }
    let nextDeadline: number | null | undefined
    if (hasDeadline) {
      const normalized = normalizeCollectDeadlineAt(input.deadlineAt)
      if (!normalized.ok) throw new CollectValidationError(normalized.error)
      nextDeadline = normalized.value
    }

    return this.enqueue(code, async () => {
      const record = this.records.get(code)
      if (!record) throw new CollectNotFoundError()
      const form = record.form
      if (form.status === 'archived') {
        if (nextStatus !== undefined && nextStatus !== 'archived') {
          throw new CollectValidationError('收集表已归档，不能重新开放或关闭')
        }
        if (nextDeadline !== undefined && nextDeadline !== form.deadlineAt) {
          throw new CollectValidationError('收集表已归档，不能修改截止时间')
        }
      }
      const previous = {
        title: form.title,
        status: form.status,
        deadlineAt: form.deadlineAt,
        updatedAt: form.updatedAt,
      }
      if (nextTitle !== undefined) form.title = nextTitle
      if (nextStatus !== undefined) form.status = nextStatus
      if (nextDeadline !== undefined) form.deadlineAt = nextDeadline
      form.updatedAt = this.now()
      try {
        this.persist()
      } catch (error) {
        form.title = previous.title
        form.status = previous.status
        form.deadlineAt = previous.deadlineAt
        form.updatedAt = previous.updatedAt
        throw error
      }
      this.clearFormCache(form.id)
      return cloneForm(form)
    })
  }

  /**
   * 创建者受控修改列：已有列保持 ID/类型不变（可改标题、必填、追加选项），
   * 新列只能追加在末尾并由服务端分配后续 cN ID；旧行数据按稳定列 ID 继续对应。
   */
  async updateColumns(id: string, input: unknown): Promise<CollectForm> {
    const code = this.resolve(id)
    if (!code) throw new CollectNotFoundError()
    if (!isRecord(input) || !Array.isArray(input.columns)) {
      throw new CollectValidationError('列定义必须是数组')
    }
    return this.enqueue(code, async () => {
      const record = this.records.get(code)
      if (!record) throw new CollectNotFoundError()
      const form = record.form
      const existing = form.columns
      const rawColumns = input.columns as unknown[]
      if (rawColumns.length > COLLECT_MAX_COLUMNS) {
        throw new CollectValidationError(`列数量需在 1 到 ${COLLECT_MAX_COLUMNS} 之间`)
      }
      if (rawColumns.length < existing.length) throw new CollectValidationError('不能删除已有列')

      const drafts: unknown[] = []
      for (let i = 0; i < rawColumns.length; i++) {
        const item = rawColumns[i]
        const labelPrefix = `第 ${i + 1} 列`
        if (!isRecord(item)) throw new CollectValidationError(`${labelPrefix}格式不正确`)
        if (i < existing.length) {
          const current = existing[i]!
          if (item.id !== current.id) {
            if (item.id === undefined || item.id === null) throw new CollectValidationError('不能删除已有列')
            throw new CollectValidationError('已有列的 ID 与顺序不能修改')
          }
          if (item.type !== undefined && item.type !== current.type) {
            throw new CollectValidationError(`“${current.label}”的类型不能修改`)
          }
          if (item.label !== undefined && typeof item.label !== 'string') {
            throw new CollectValidationError(`${labelPrefix}缺少标题`)
          }
          if (item.required !== undefined && typeof item.required !== 'boolean') {
            throw new CollectValidationError(`${labelPrefix}必填标记格式不正确`)
          }
          const draft: Record<string, unknown> = {
            label: item.label !== undefined ? item.label : current.label,
            type: current.type,
            required: item.required !== undefined ? item.required : current.required === true,
          }
          if (current.type === 'select') {
            // 未显式提供选项时沿用当前选项（只改标题/必填不应丢失选项）
            draft.options = item.options !== undefined ? item.options : current.options ?? []
          }
          drafts.push(draft)
        } else {
          if (item.id !== undefined && item.id !== null) {
            throw new CollectValidationError(`${labelPrefix}不能指定已有列 ID`)
          }
          drafts.push({
            label: item.label,
            type: item.type,
            ...(item.required !== undefined ? { required: item.required } : {}),
            ...(item.options !== undefined ? { options: item.options } : {}),
          })
        }
      }

      const normalized = normalizeCollectColumnsDraft(drafts)
      if (!normalized.ok) throw new CollectValidationError(normalized.error)
      // 选项列只能追加选项；删除/重命名已有选项会让旧行值失效
      for (let i = 0; i < existing.length; i++) {
        const current = existing[i]!
        if (current.type !== 'select') continue
        const nextOptions = normalized.value[i]!.options ?? []
        for (const option of current.options ?? []) {
          if (!nextOptions.includes(option)) {
            throw new CollectValidationError(`“${current.label}”不能删除或重命名已有选项“${option}”`)
          }
        }
      }
      // 已有列在前且顺序不变；assignCollectColumnIds 会为追加新列分配 c{k+1}…
      const nextColumns = assignCollectColumnIds(normalized.value)
      const previous = { columns: form.columns, updatedAt: form.updatedAt }
      form.columns = nextColumns
      form.updatedAt = this.now()
      try {
        this.persist()
      } catch (error) {
        form.columns = previous.columns
        form.updatedAt = previous.updatedAt
        throw error
      }
      this.clearFormCache(form.id)
      return cloneForm(form)
    })
  }

  /** 创建者转移/轮换凭证摘要：不改动行数据与分片缓存；记录必须存在 */
  async rotateOwnerHash(id: string, newOwnerHash: string): Promise<void> {
    const code = this.resolve(id)
    if (!code) throw new CollectNotFoundError()
    if (typeof newOwnerHash !== 'string' || !OWNER_HASH_RE.test(newOwnerHash)) {
      throw new CollectValidationError('创建者凭证格式不正确')
    }
    return this.enqueue(code, async () => {
      const record = this.records.get(code)
      if (!record) throw new CollectNotFoundError()
      const previous = record.ownerHash
      record.ownerHash = newOwnerHash
      try {
        this.persist()
      } catch (error) {
        record.ownerHash = previous
        throw error
      }
    })
  }

  private findRowAcrossShards(
    form: CollectForm,
    rowId: string,
  ): { shardIndex: number; docName: string; row: CollectRowData } | null {
    for (let index = 0; index < form.shardCount; index++) {
      const docName = collectShardDocName(form.id, index)
      const row = this.rowsOf(docName).find((item) => item.id === rowId)
      if (row) return { shardIndex: index, docName, row }
    }
    return null
  }

  /** 创建者编辑单条记录：input.answers 为部分列更新，只校验并修改给出的列 */
  async updateResponse(
    id: string,
    rowId: string,
    input: unknown,
  ): Promise<CollectRowMutationResult & { row: CollectRowData }> {
    const code = this.resolve(id)
    if (!code) throw new CollectNotFoundError()
    if (!this.records.has(code)) throw new CollectNotFoundError()
    if (typeof rowId !== 'string' || !rowId) throw new CollectNotFoundError('填写记录不存在')
    return this.enqueue(code, async () => {
      const record = this.records.get(code)
      if (!record) throw new CollectNotFoundError()
      if (!this.rowMutator) throw new CollectPersistenceError('收集表行修改通道未就绪')
      const form = record.form
      const cells = parseAnswerUpdates(form, input)
      const located = this.findRowAcrossShards(form, rowId)
      if (!located) throw new CollectNotFoundError('填写记录不存在')
      const result = await this.rowMutator(located.docName, rowId, { type: 'update', cells })
      if (result === 'not-found') throw new CollectNotFoundError('填写记录不存在')
      this.invalidateShardCache(form.id, located.docName)
      const updatedRow: CollectRowData = {
        ...located.row,
        cells: { ...located.row.cells, ...cells },
      }
      return { ok: true, id: rowId, shardIndex: located.shardIndex, row: updatedRow }
    })
  }

  /** 创建者删除单条记录（通过注入的 rowMutator 执行实际 Y.Doc 变更） */
  async deleteResponse(id: string, rowId: string): Promise<CollectRowMutationResult> {
    const code = this.resolve(id)
    if (!code) throw new CollectNotFoundError()
    if (!this.records.has(code)) throw new CollectNotFoundError()
    if (typeof rowId !== 'string' || !rowId) throw new CollectNotFoundError('填写记录不存在')
    return this.enqueue(code, async () => {
      const record = this.records.get(code)
      if (!record) throw new CollectNotFoundError()
      if (!this.rowMutator) throw new CollectPersistenceError('收集表行修改通道未就绪')
      const located = this.findRowAcrossShards(record.form, rowId)
      if (!located) throw new CollectNotFoundError('填写记录不存在')
      const result = await this.rowMutator(located.docName, rowId, { type: 'delete' })
      if (result === 'not-found') throw new CollectNotFoundError('填写记录不存在')
      this.invalidateShardCache(record.form.id, located.docName)
      return { ok: true, id: rowId, shardIndex: located.shardIndex }
    })
  }

  private gatherRows(form: CollectForm): { allRows: CollectRowData[]; shards: Array<{ index: number; rows: number }> } {
    const allRows: CollectRowData[] = []
    const shards: Array<{ index: number; rows: number }> = []
    for (let index = 0; index < form.shardCount; index++) {
      const rows = this.rowsOf(collectShardDocName(form.id, index))
      shards.push({ index, rows: rows.length })
      allRows.push(...rows)
    }
    return { allRows, shards }
  }

  private buildSummary(form: CollectForm, allRows: CollectRowData[], shards: Array<{ index: number; rows: number }>): CollectSummary {
    const authors = new Set(allRows.map((row) => row.author).filter((name) => name.length > 0)).size
    return {
      formId: form.id,
      totalRows: allRows.length,
      authors,
      shards,
      columns: summarizeCollectValues(form.columns, allRows),
      generatedAt: this.now(),
    }
  }

  /** 服务端跨分片聚合：遍历所有开放分片的行，返回总数、填写人与逐列统计 */
  summary(id: string): CollectSummary | null {
    const code = this.resolve(id)
    if (!code) return null
    const record = this.records.get(code)
    if (!record) return null
    if (this.rowSourceSnapshot) {
      const entries = this.gatherSnapshotEntries(record.form)
      return this.snapshotSummary(record.form, entries)
    }
    const { allRows, shards } = this.gatherRows(record.form)
    return this.buildSummary(record.form, allRows, shards)
  }

  /** 导出用：返回表单定义、全部未删除行与同一次扫描得到的统计（避免重复读盘） */
  exportData(id: string): { form: CollectForm; rows: CollectRowData[]; summary: CollectSummary } | null {
    const code = this.resolve(id)
    if (!code) return null
    const record = this.records.get(code)
    if (!record) return null
    if (this.rowSourceSnapshot) {
      const entries = this.gatherSnapshotEntries(record.form)
      const failed = entries.find(({ entry }) => entry.failed)
      if (failed) {
        log.warn('export-shard-read-failed', { form: record.form.id, shard: failed.index })
        throw new CollectPersistenceError('无法读取收集表分片，导出已取消')
      }
      const rows: CollectRowData[] = []
      for (const item of entries) rows.push(...item.entry.rows)
      return {
        form: cloneForm(record.form),
        rows,
        summary: this.snapshotSummary(record.form, entries),
      }
    }
    const allRows: CollectRowData[] = []
    const shards: Array<{ index: number; rows: number }> = []
    for (let index = 0; index < record.form.shardCount; index++) {
      const docName = collectShardDocName(record.form.id, index)
      let rows: CollectRowData[]
      try {
        rows = this.rowSource ? this.rowSource(docName) : []
      } catch (error) {
        log.warn('export-shard-read-failed', { form: record.form.id, shard: index, error })
        throw new CollectPersistenceError('无法读取收集表分片，导出已取消', { cause: error })
      }
      shards.push({ index, rows: rows.length })
      allRows.push(...rows)
    }
    return {
      form: cloneForm(record.form),
      rows: allRows,
      summary: this.buildSummary(record.form, allRows, shards),
    }
  }
}
