import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { isValidShortCode, normalizeShortCode, randomShortCode } from '@colanwrite/shared/protocol'
import { isValidOwnerToken } from '@colanwrite/shared/roomOwner'
import { hashPassword, timingSafeEqual } from '@colanwrite/shared/roomAuth'
import {
  COLLECT_MAX_SHARDS, assignCollectColumnIds, collectShardCapacity, collectShardDocName,
  looksLikeCollectDocumentName, normalizeCollectFormInput, normalizeStoredCollectColumns,
  parseCollectCellInput, parseCollectShardDocName, summarizeCollectValues,
  type CollectColumn, type CollectForm, type CollectPublicForm, type CollectRowData,
  type CollectShardInfo, type CollectShardList, type CollectSubmitResult, type CollectSummary,
} from '@colanwrite/shared/collect'
import { logger } from './logger.ts'

const log = logger.child('forms')
const MAX_FORMS = 200
const OWNER_HASH_RE = /^[0-9a-f]{64}$/
/** 旧版无 ownerHash 的表单不能通过口令校验：用非法 hex 作为不可匹配哨兵 */
const LEGACY_DENY_HASH = 'legacy-ownerless-form-is-not-connectable'
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80] as const
const waitState = new Int32Array(new SharedArrayBuffer(4))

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
export class CollectPersistenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'CollectPersistenceError'
  }
}

interface FormRecord {
  form: CollectForm
  /** 创建者 token 的摘要；null 仅出现在旧版 v1 迁移记录中（不可管理、不可协同） */
  ownerHash: string | null
}

function replaceFileSync(source: string, target: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(source, target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      const delay = RENAME_RETRY_DELAYS_MS[attempt]
      if (process.platform !== 'win32' || delay === undefined ||
          (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error
      try {
        if (statSync(target, { throwIfNoEntry: false })?.isDirectory()) throw error
      } catch {
        throw error
      }
      Atomics.wait(waitState, 0, 0, delay)
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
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

function parseStoredForm(value: unknown, version: 1 | 2): FormRecord {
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
  return {
    form: {
      id: value.id,
      title: value.title,
      columns: columns.value,
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
      shardCount: value.shardCount,
    },
    ownerHash,
  }
}

class FileFormStore {
  readonly filePath: string

  constructor(filePath: string) {
    this.filePath = resolve(filePath)
  }

  load(): FormRecord[] {
    try {
      let raw: string
      try {
        raw = readFileSync(this.filePath, 'utf8')
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return []
        throw cause
      }
      const data = JSON.parse(raw) as unknown
      if (!isRecord(data) || (data.version !== 1 && data.version !== 2) ||
          !Array.isArray(data.forms) || data.forms.length > MAX_FORMS) {
        throw new Error('收集表索引版本或格式不支持')
      }
      const version = data.version
      const records = data.forms.map((item) => parseStoredForm(item, version))
      if (new Set(records.map((record) => record.form.id)).size !== records.length) {
        throw new Error('收集表 ID 重复')
      }
      return records
    } catch (cause) {
      if (cause instanceof CollectPersistenceError) throw cause
      throw new CollectPersistenceError('无法读取收集表索引；请保留原文件并检查数据目录', { cause })
    }
  }

  save(records: readonly FormRecord[]): void {
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`
    let fd: number | undefined
    let ownsTemp = false
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      fd = openSync(tempPath, 'wx', 0o600)
      ownsTemp = true
      const forms = records.map((record) => ({ ...record.form, ownerHash: record.ownerHash }))
      writeFileSync(fd, JSON.stringify({ version: 2, forms }) + '\n', 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      replaceFileSync(tempPath, this.filePath)
      ownsTemp = false
    } catch (cause) {
      const native = cause as NodeJS.ErrnoException | undefined
      const detail = [native?.code, native?.syscall].filter(Boolean).join(' / ')
      throw new CollectPersistenceError(
        `无法保存收集表索引${detail ? `（${detail}）` : ''}；请检查数据目录是否可写或文件是否被占用`,
        { cause },
      )
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* 保留原始持久化错误 */ }
      }
      if (ownsTemp) {
        try { unlinkSync(tempPath) } catch { /* 清理失败不覆盖原错误 */ }
      }
    }
  }
}

function parseSubmission(form: CollectForm, input: unknown): { cells: Record<string, string | number | null>; author: string } {
  if (!isRecord(input)) throw new CollectValidationError('提交内容格式不正确')
  if (!isRecord(input.answers)) throw new CollectValidationError('缺少填写内容')
  const answers = input.answers
  let authorRaw = '匿名填写者'
  if (input.author !== undefined) {
    if (typeof input.author !== 'string') throw new CollectValidationError('填写人格式不正确')
    const trimmed = input.author.trim().slice(0, 64)
    if (trimmed) authorRaw = trimmed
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
  return { cells, author: authorRaw }
}

export type AllocateShardResult =
  | { ok: true; index: number; shardCount: number; created: boolean }
  | { ok: false; status: number; error: string; shardCount?: number }

export interface CollectServiceOptions {
  /** 索引持久化路径；null/省略表示仅内存（测试用） */
  file?: string | null
  now?: () => number
  /** 判断某文档名在磁盘上是否已有 .ydoc（避免短码复用时恢复旧内容） */
  documentExists?: (docName: string) => boolean
  /** 统一短码命名空间：已被文档房间或选课系统占用的短码不能分配给收集表 */
  codeTaken?: (code: string) => boolean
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
  private rowSource: ((docName: string) => CollectRowData[]) | null = null
  private rowWriter: ((docName: string, row: CollectRowData) => Promise<void>) | null = null

  constructor(options: CollectServiceOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.store = options.file ? new FileFormStore(options.file) : null
    this.documentExists = options.documentExists ?? (() => false)
    this.codeTaken = options.codeTaken ?? null
    const loaded = this.store?.load() ?? []
    this.records = new Map(loaded.map((record) => [record.form.id, record]))
  }

  /** 由 stack 注入：读取某个分片文档里未删除的行（优先活跃文档，否则读 .ydoc） */
  setRowSource(source: (docName: string) => CollectRowData[]): void {
    this.rowSource = source
  }

  /** 由 stack 注入：向分片文档追加一行（服务端 DirectConnection 写入） */
  setRowWriter(writer: (docName: string, row: CollectRowData) => Promise<void>): void {
    this.rowWriter = writer
  }

  private rowsOf(docName: string): CollectRowData[] {
    try {
      return this.rowSource?.(docName) ?? []
    } catch (error) {
      log.warn('row-source-failed', { doc: docName, error })
      return []
    }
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
    const shards: CollectShardInfo[] = []
    for (let index = 0; index < form.shardCount; index++) {
      const docName = collectShardDocName(form.id, index)
      shards.push({ index, docName, rows: this.rowsOf(docName).length })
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
      if (!this.rowWriter) throw new CollectPersistenceError('收集表行写入通道未就绪')
      const createdAt = this.now()
      const responseId = randomUUID()

      let targetIndex = -1
      for (let index = 0; index < form.shardCount; index++) {
        const docName = collectShardDocName(form.id, index)
        if (this.rowsOf(docName).length < collectShardCapacity(index)) {
          targetIndex = index
          break
        }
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
      try {
        await this.rowWriter(collectShardDocName(form.id, targetIndex), row)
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
      return { ok: true, responseId, createdAt }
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
    const { allRows, shards } = this.gatherRows(record.form)
    return this.buildSummary(record.form, allRows, shards)
  }

  /** 导出用：返回表单定义、全部未删除行与同一次扫描得到的统计（避免重复读盘） */
  exportData(id: string): { form: CollectForm; rows: CollectRowData[]; summary: CollectSummary } | null {
    const code = this.resolve(id)
    if (!code) return null
    const record = this.records.get(code)
    if (!record) return null
    const { allRows, shards } = this.gatherRows(record.form)
    return {
      form: cloneForm(record.form),
      rows: allRows,
      summary: this.buildSummary(record.form, allRows, shards),
    }
  }
}
