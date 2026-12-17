import { isValidShortCode } from './protocol.ts'

/**
 * 收集表（F14）的纯数据模型与校验。
 *
 * 行内容属于 A 类（可用 CRDT 完全协同）：Y.Doc 里 Y.Array('rows') 的每个元素
 * 是一个 Y.Map，key 为列 ID。这里不依赖 Yjs，方便服务端轻量导入做校验、分片
 * 与跨片汇总；客户端再按同样的结构写入/读取 Y.Doc。
 */

export const COLLECT_COLUMN_TYPES = ['text', 'number', 'select', 'time'] as const
export type CollectColumnType = (typeof COLLECT_COLUMN_TYPES)[number]

export const COLLECT_FORM_STATUSES = ['open', 'closed', 'archived'] as const
export type CollectFormStatus = (typeof COLLECT_FORM_STATUSES)[number]

/** 单张收集表最多容纳的有效填写行数（所有分片合计，防止无限堆积） */
export const COLLECT_DEFAULT_MAX_TOTAL_ROWS = 20000
/** 合法毫秒时间戳上限（与 Date 支持范围一致） */
export const COLLECT_MAX_DEADLINE_MS = 8_640_000_000_000_000

export const COLLECT_CLIENT_TOKEN_MIN_LENGTH = 8
export const COLLECT_CLIENT_TOKEN_MAX_LENGTH = 64
const COLLECT_CLIENT_TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/

export interface CollectColumnDraft {
  label: string
  type: CollectColumnType
  options?: string[]
  required?: boolean
}

export interface CollectColumn extends CollectColumnDraft {
  /** 服务端分配且不可变的列 ID（c1、c2…），作为 Y.Map 的 key */
  id: string
}

export interface CollectForm {
  id: string
  title: string
  columns: CollectColumn[]
  createdAt: number
  updatedAt: number
  /** 当前已开放的分片数量（至少 1） */
  shardCount: number
  /** 生命周期状态；旧版持久化记录缺省视为 open */
  status: CollectFormStatus
  /** 截止时间（毫秒时间戳）；null 表示不设截止时间 */
  deadlineAt: number | null
}

/** 填写者可见的最小表单定义：不含行、汇总、分片数、创建者信息；包含状态与截止时间便于渲染不可填写提示 */
export interface CollectPublicForm {
  id: string
  title: string
  columns: CollectColumn[]
  status: CollectFormStatus
  deadlineAt: number | null
}

export interface CollectSubmitRequest {
  /** 列 ID -> 原始字符串输入；服务端复用 parseCollectCellInput 校验并转换类型 */
  answers: Record<string, string>
  /** 可选填写人显示名；不填时记为默认匿名 */
  author?: string
  /** 可选幂等令牌：同一令牌重复提交返回首次结果，不重复写入行 */
  clientToken?: string
}

export interface CollectSubmitResult {
  ok: true
  responseId: string
  createdAt: number
}

export interface CollectShardInfo {
  index: number
  docName: string
  rows: number
}

export interface CollectShardList {
  formId: string
  shardCount: number
  shards: CollectShardInfo[]
}

export interface CollectRowData {
  id: string
  createdAt: number
  author: string
  cells: Record<string, string | number | null>
}

export interface CollectColumnSummary {
  id: string
  label: string
  type: CollectColumnType
  /** 非空值的行数 */
  filled: number
  /** number 列统计；count 为有效数字个数 */
  count?: number
  sum?: number
  min?: number | null
  max?: number | null
  avg?: number | null
  /** select 列各选项计数（包含 0 次选项） */
  counts?: Record<string, number>
  /** time 列最早/最晚的 YYYY-MM-DDTHH:mm 字符串 */
  earliest?: string | null
  latest?: string | null
}

export interface CollectSummary {
  formId: string
  totalRows: number
  /** 去重后的填写人数量（按 _author 统计） */
  authors: number
  shards: Array<{ index: number; rows: number }>
  columns: CollectColumnSummary[]
  generatedAt: number
}

/** 第一片（单个主文档）最多容纳的行数；超过后才开启额外分片 */
export const COLLECT_SINGLE_SHARD_LIMIT = 3000
/** 超过 3000 行之后，每个追加分片的目标行数 */
export const COLLECT_ADDITIONAL_SHARD_SIZE = 500
export const COLLECT_MAX_SHARDS = 1000
export const COLLECT_MAX_COLUMNS = 20
export const COLLECT_MAX_OPTIONS = 20
export const COLLECT_MAX_TEXT_LENGTH = 500
export const COLLECT_MAX_LABEL_LENGTH = 40
export const COLLECT_MAX_TITLE_LENGTH = 80

export const COLLECT_SHARD_PREFIX = 'collect-'

/** Y.Map 中行级系统字段（下划线开头，不与列 ID 冲突） */
export const COLLECT_ROW_ID = '_id'
export const COLLECT_ROW_CREATED_AT = '_createdAt'
export const COLLECT_ROW_AUTHOR = '_author'
export const COLLECT_ROW_DELETED = '_deleted'

export const DEFAULT_COLLECT_COLUMN_DRAFTS: readonly CollectColumnDraft[] = [
  { label: '姓名', type: 'text', required: true },
  { label: '人数', type: 'number' },
  { label: '参与方式', type: 'select', options: ['现场', '线上'] },
  { label: '到场时间', type: 'time' },
]

export function collectColumnTypeLabel(type: CollectColumnType): string {
  switch (type) {
    case 'text': return '文本'
    case 'number': return '数字'
    case 'select': return '选项'
    case 'time': return '时间'
  }
}

export function isCollectColumnType(value: unknown): value is CollectColumnType {
  return typeof value === 'string' && (COLLECT_COLUMN_TYPES as readonly string[]).includes(value)
}

export function isCollectFormStatus(value: unknown): value is CollectFormStatus {
  return typeof value === 'string' && (COLLECT_FORM_STATUSES as readonly string[]).includes(value)
}

/** 校验并规范化截止时间：null 表示不设截止；否则需为有限正毫秒时间戳（向下取整） */
export function normalizeCollectDeadlineAt(raw: unknown): CollectValidation<number | null> {
  if (raw === null || raw === undefined) return { ok: true, value: null }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > COLLECT_MAX_DEADLINE_MS) {
    return { ok: false, error: '截止时间需为空或有效的毫秒时间戳' }
  }
  return { ok: true, value: Math.floor(raw) }
}

export function isValidCollectClientToken(value: unknown): value is string {
  return typeof value === 'string' && COLLECT_CLIENT_TOKEN_RE.test(value)
}

/** 第一片 3000 行（对应“500-3000 单文档”策略），追加分片 500 行 */
export function collectShardCapacity(index: number): number {
  return index === 0 ? COLLECT_SINGLE_SHARD_LIMIT : COLLECT_ADDITIONAL_SHARD_SIZE
}

export function collectShardDocName(formId: string, index: number): string {
  return `${COLLECT_SHARD_PREFIX}${formId}-shard-${index}`
}

/** 解析收集表分片文档名；非法格式或越界返回 null */
export function parseCollectShardDocName(name: string): { formId: string; index: number } | null {
  const match = /^collect-([A-Z0-9]{6})-shard-(0|[1-9][0-9]{0,3})$/.exec(name)
  if (!match) return null
  const formId = match[1]!
  const index = Number(match[2])
  if (!isValidShortCode(formId) || index < 0 || index >= COLLECT_MAX_SHARDS) return null
  return { formId, index }
}

export function looksLikeCollectDocumentName(name: string): boolean {
  return name.startsWith(COLLECT_SHARD_PREFIX)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export type CollectValidation<T> = { ok: true; value: T } | { ok: false; error: string }

/** 校验并规范化列定义（不分配 ID）；选项列必须给出去重后的非空选项 */
export function normalizeCollectColumnsDraft(raw: unknown): CollectValidation<CollectColumnDraft[]> {
  if (!Array.isArray(raw)) return { ok: false, error: '列定义必须是数组' }
  if (raw.length < 1 || raw.length > COLLECT_MAX_COLUMNS) {
    return { ok: false, error: `列数量需在 1 到 ${COLLECT_MAX_COLUMNS} 之间` }
  }
  const columns: CollectColumnDraft[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    const labelPrefix = `第 ${i + 1} 列`
    if (!isRecord(item)) return { ok: false, error: `${labelPrefix}格式不正确` }
    if (typeof item.label !== 'string') return { ok: false, error: `${labelPrefix}缺少标题` }
    const label = item.label.trim()
    if (!label || label.length > COLLECT_MAX_LABEL_LENGTH) {
      return { ok: false, error: `${labelPrefix}标题需为 1-${COLLECT_MAX_LABEL_LENGTH} 个字符` }
    }
    if (!isCollectColumnType(item.type)) return { ok: false, error: `${labelPrefix}类型不支持` }
    if (item.required !== undefined && typeof item.required !== 'boolean') {
      return { ok: false, error: `${labelPrefix}必填标记格式不正确` }
    }
    const required = item.required === true
    if (item.type === 'select') {
      if (!Array.isArray(item.options) || item.options.length < 1 || item.options.length > COLLECT_MAX_OPTIONS) {
        return { ok: false, error: `${labelPrefix}（选项）需要 1-${COLLECT_MAX_OPTIONS} 个选项` }
      }
      const options: string[] = []
      const seen = new Set<string>()
      for (const rawOption of item.options) {
        if (typeof rawOption !== 'string') return { ok: false, error: `${labelPrefix}选项必须是文本` }
        const option = rawOption.trim()
        if (!option || option.length > COLLECT_MAX_LABEL_LENGTH) {
          return { ok: false, error: `${labelPrefix}选项需为 1-${COLLECT_MAX_LABEL_LENGTH} 个字符` }
        }
        if (seen.has(option)) return { ok: false, error: `${labelPrefix}存在重复选项“${option}”` }
        seen.add(option)
        options.push(option)
      }
      columns.push({ label, type: item.type, options, required })
    } else {
      columns.push({ label, type: item.type, required })
    }
  }
  return { ok: true, value: columns }
}

/** 分配稳定的列 ID；之后所有行的 Y.Map 都按这个 key 读写 */
export function assignCollectColumnIds(drafts: readonly CollectColumnDraft[]): CollectColumn[] {
  return drafts.map((draft, index) => ({
    id: `c${index + 1}`,
    label: draft.label,
    type: draft.type,
    ...(draft.type === 'select' ? { options: [...(draft.options ?? [])] } : {}),
    ...(draft.required ? { required: true } : {}),
  }))
}

/** 校验已落盘/返回给客户端的列（ID 必须为连续的 c1、c2…） */
export function normalizeStoredCollectColumns(raw: unknown): CollectValidation<CollectColumn[]> {
  if (!Array.isArray(raw)) return { ok: false, error: '列定义必须是数组' }
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!isRecord(item) || item.id !== `c${i + 1}`) {
      return { ok: false, error: '列 ID 不连续或不合法' }
    }
  }
  const normalized = normalizeCollectColumnsDraft(raw)
  if (!normalized.ok) return normalized
  return { ok: true, value: assignCollectColumnIds(normalized.value) }
}

/** 校验新建收集表的输入：标题 + 列定义（服务端负责生成 ID） */
export function normalizeCollectFormInput(raw: unknown): CollectValidation<{
  title: string
  columns: CollectColumnDraft[]
}> {
  if (!isRecord(raw)) return { ok: false, error: '请求格式不正确' }
  if (typeof raw.title !== 'string') return { ok: false, error: '标题不能为空' }
  const title = raw.title.trim()
  if (!title || title.length > COLLECT_MAX_TITLE_LENGTH) {
    return { ok: false, error: `标题需为 1-${COLLECT_MAX_TITLE_LENGTH} 个字符` }
  }
  const columns = normalizeCollectColumnsDraft(raw.columns)
  if (!columns.ok) return columns
  return { ok: true, value: { title, columns: columns.value } }
}

const TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/

function normalizeTimeString(raw: string): string | null {
  const match = TIME_RE.exec(raw.trim())
  if (!match) return null
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}`
}

/** 把 Y.Map 里可能来自旧版本/手写的值规范化为当前列类型的可展示值 */
export function sanitizeCollectCellValue(column: CollectColumn, value: unknown): string | number | null {
  if (value === null || value === undefined) return null
  switch (column.type) {
    case 'text': {
      if (typeof value === 'string') return value.slice(0, COLLECT_MAX_TEXT_LENGTH)
      if (typeof value === 'number' && Number.isFinite(value)) return String(value)
      return null
    }
    case 'number': {
      if (typeof value === 'number') return Number.isFinite(value) ? value : null
      if (typeof value === 'string') {
        const trimmed = value.trim()
        if (!trimmed) return null
        const parsed = Number(trimmed)
        return Number.isFinite(parsed) ? parsed : null
      }
      return null
    }
    case 'select': {
      if (typeof value !== 'string') return null
      return column.options?.includes(value) ? value : null
    }
    case 'time': {
      if (typeof value !== 'string') return null
      return normalizeTimeString(value)
    }
  }
}

export interface CollectCellParse {
  ok: boolean
  value: string | number | null
  error?: string
}

/** 解析用户在单元格输入框里输入的原始字符串 */
export function parseCollectCellInput(column: CollectColumn, raw: string): CollectCellParse {
  switch (column.type) {
    case 'text': {
      if (raw.length > COLLECT_MAX_TEXT_LENGTH) {
        return { ok: false, value: raw.slice(0, COLLECT_MAX_TEXT_LENGTH), error: `最多 ${COLLECT_MAX_TEXT_LENGTH} 个字符` }
      }
      return { ok: true, value: raw }
    }
    case 'number': {
      const trimmed = raw.trim()
      if (!trimmed) return { ok: true, value: null }
      const parsed = Number(trimmed)
      if (!Number.isFinite(parsed)) return { ok: false, value: null, error: '请输入有效数字' }
      return { ok: true, value: parsed }
    }
    case 'select': {
      if (!raw) return { ok: true, value: null }
      if (!column.options?.includes(raw)) return { ok: false, value: null, error: '选项不在可选范围内' }
      return { ok: true, value: raw }
    }
    case 'time': {
      if (!raw.trim()) return { ok: true, value: null }
      const normalized = normalizeTimeString(raw)
      if (!normalized) return { ok: false, value: null, error: '时间格式不正确' }
      return { ok: true, value: normalized }
    }
  }
}

export interface CollectRowOrderKey {
  id?: string
  createdAt?: number
}

/**
 * 行展示顺序：按提交时间升序，同一毫秒再用行 ID 兜底。
 * 刻意不依赖 Y.Array 的物理顺序：并发插入在 CRDT 里顺序确定，
 * 但不等于玩家感知到的“提交先后”。
 */
export function compareCollectRows(a: CollectRowOrderKey, b: CollectRowOrderKey): number {
  const at = typeof a.createdAt === 'number' && Number.isFinite(a.createdAt) ? a.createdAt : 0
  const bt = typeof b.createdAt === 'number' && Number.isFinite(b.createdAt) ? b.createdAt : 0
  if (at !== bt) return at - bt
  const aid = a.id ?? ''
  const bid = b.id ?? ''
  if (aid === bid) return 0
  return aid < bid ? -1 : 1
}

export function sortCollectRows<T extends CollectRowOrderKey>(rows: readonly T[]): T[] {
  return [...rows].sort(compareCollectRows)
}

export interface VisibleRangeInput {
  scrollTop: number
  viewportHeight: number
  totalRows: number
  rowHeight: number
  overscan?: number
}

export interface VisibleRange {
  /** 起始可见行（含） */
  start: number
  /** 结束行（不含） */
  end: number
}

/** 虚拟列表窗口计算：只渲染可视区 + 上下 overscan 行 */
export function computeVisibleRange(input: VisibleRangeInput): VisibleRange {
  const total = Math.max(0, Math.floor(input.totalRows))
  const rowHeight = input.rowHeight > 0 ? input.rowHeight : 1
  if (total === 0) return { start: 0, end: 0 }
  const scrollTop = Math.max(0, input.scrollTop)
  const viewport = Math.max(0, input.viewportHeight)
  const first = Math.floor(scrollTop / rowHeight)
  const visible = Math.max(1, Math.ceil(viewport / rowHeight))
  const overscan = Math.max(0, Math.trunc(input.overscan ?? 3))
  const start = Math.min(total, Math.max(0, first - overscan))
  const end = Math.min(total, Math.max(start, first + visible + overscan))
  return { start, end }
}

export interface CollectSummaryRow {
  cells?: Record<string, unknown> | null
}

/** 跨分片聚合：输入可以是任意分片行数据的拼接，不依赖单个 Y.Doc */
export function summarizeCollectValues(
  columns: readonly CollectColumn[],
  rows: readonly CollectSummaryRow[]
): CollectColumnSummary[] {
  interface NumberAcc { count: number; sum: number; min: number; max: number }
  const numberAcc = new Map<string, NumberAcc>()
  const selectAcc = new Map<string, Record<string, number>>()
  const timeAcc = new Map<string, { earliest: string | null; latest: string | null }>()
  const summaries: CollectColumnSummary[] = columns.map((column) => {
    if (column.type === 'number') numberAcc.set(column.id, { count: 0, sum: 0, min: Infinity, max: -Infinity })
    if (column.type === 'select') {
      const counts: Record<string, number> = {}
      for (const option of column.options ?? []) counts[option] = 0
      selectAcc.set(column.id, counts)
    }
    if (column.type === 'time') timeAcc.set(column.id, { earliest: null, latest: null })
    return { id: column.id, label: column.label, type: column.type, filled: 0 }
  })

  for (const row of rows) {
    const cells = row.cells ?? {}
    for (let i = 0; i < columns.length; i++) {
      const column = columns[i]!
      const value = sanitizeCollectCellValue(column, cells[column.id])
      if (value === null) continue
      if (column.type === 'text' && typeof value === 'string' && value.trim() === '') continue
      const summary = summaries[i]!
      summary.filled += 1
      if (column.type === 'number' && typeof value === 'number') {
        const acc = numberAcc.get(column.id)!
        acc.count += 1
        acc.sum += value
        if (value < acc.min) acc.min = value
        if (value > acc.max) acc.max = value
      } else if (column.type === 'select' && typeof value === 'string') {
        const counts = selectAcc.get(column.id)!
        counts[value] = (counts[value] ?? 0) + 1
      } else if (column.type === 'time' && typeof value === 'string') {
        const acc = timeAcc.get(column.id)!
        if (acc.earliest === null || value < acc.earliest) acc.earliest = value
        if (acc.latest === null || value > acc.latest) acc.latest = value
      }
    }
  }

  for (const summary of summaries) {
    if (summary.type === 'number') {
      const acc = numberAcc.get(summary.id)!
      summary.count = acc.count
      summary.sum = acc.sum
      summary.min = acc.count > 0 ? acc.min : null
      summary.max = acc.count > 0 ? acc.max : null
      summary.avg = acc.count > 0 ? acc.sum / acc.count : null
    } else if (summary.type === 'select') {
      summary.counts = selectAcc.get(summary.id)!
    } else if (summary.type === 'time') {
      const acc = timeAcc.get(summary.id)!
      summary.earliest = acc.earliest
      summary.latest = acc.latest
    }
  }
  return summaries
}
