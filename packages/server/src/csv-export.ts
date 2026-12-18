import {
  buildCsvBytes, csvChunks, formatCsvRow, sanitizeCsvFilename,
  type CsvCellValue, type CsvOptions, type CsvRow,
} from '@colanwrite/shared/csv'
import { xlsxDateSerial, type XlsxCellValue, type XlsxExportEstimate } from '@colanwrite/shared/xlsx'
import { type EnrollAdminState } from '@colanwrite/shared/enroll'
import { sortCollectRows, type CollectForm, type CollectRowData, type CollectSummary } from '@colanwrite/shared/collect'
import { collectCellForExport, type StreamingExportWorkbook } from './excel-export.ts'

export { CSV_MIME } from '@colanwrite/shared/csv'

/**
 * 选课结果 CSV 扁平名单布局（每门课每名学生一行；无人选课的课程也输出一行，学号为空）。
 * 不含任何私有字段（令牌、ownerHash、允许名单、学生标识规则等）。
 */
export const ENROLL_CSV_HEADERS = [
  '系统短码', '系统标题', '课程ID', '课程名称', '容量', '已选人数', '剩余名额', '学号',
] as const

/**
 * 收集表 CSV 固定前缀列；其后按表单列顺序追加列标题（label）。
 * 每条有效响应一行，不包含汇总/选项统计/分片等私有管理信息。
 */
export const COLLECT_CSV_FIXED_HEADERS = ['记录ID', '提交时间', '填写者'] as const

export interface CsvExportOptions {
  /** 是否写入 UTF-8 BOM（默认 true，便于 Excel 识别中文） */
  bom?: boolean
  /** 流式分块阈值（字符数；默认 8192） */
  batchChars?: number
  /** 与 xlsx 导出选项对齐；CSV 扁平导出不写入导出时间，仅保留字段兼容 */
  exportedAt?: number
}

export interface CollectCsvOptions extends CsvExportOptions {
  /** 与 xlsx 导出选项对齐；CSV 只包含填写数据明细，不生成汇总表，因此忽略 */
  summary?: CollectSummary
}

export interface ExportCsv {
  bytes: Uint8Array
  filename: string
  asciiFilename: string
}

export interface CsvExportStats extends XlsxExportEstimate {
  /** 数据行数（不含表头） */
  dataRowCount: number
  /** 列数（表头列数） */
  columnCount: number
}

/**
 * 流式 CSV 导出形状与 StreamingExportWorkbook 结构兼容：
 * filename / asciiFilename / stats / chunks（AsyncIterable<Uint8Array>）。
 * 路由只需改用 CSV_MIME 与相同 Content-Disposition 逻辑即可复用流式响应。
 */
export interface StreamingCsvExport extends StreamingExportWorkbook {
  stats: CsvExportStats
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function pad4(value: number): string {
  return String(value).padStart(4, '0')
}

/** 与 xlsx 日期序列号显示一致的墙上时间（UTC 分量，不随服务器时区偏移） */
function formatUtcDateTime(ms: number): string {
  const date = new Date(ms)
  return `${pad4(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ` +
    `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`
}

/** 超出 Excel 日期范围时与 excel-export 的可读回退保持一致（本地时间） */
function formatLocalDateTime(ms: number): string {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/**
 * 提交时间：有效正时间戳按 UTC 分量输出 `YYYY-MM-DD HH:mm:ss`，与 xlsx 导出的
 * 1900 日期序列号（numFmtId 22）在 Excel 中显示的墙上时间一致；
 * 超出 Excel 范围回退本地可读文本，非法/非正时间戳输出空字段。
 */
function formatTimestampCell(ts: number | null | undefined): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts) || ts <= 0) return ''
  if (xlsxDateSerial(ts) === null) return formatLocalDateTime(ts)
  return formatUtcDateTime(ts)
}

/** 把 xlsx 语义单元格（collectCellForExport 的结果）转成 CSV 值 */
function csvValueFromExportCell(cell: XlsxCellValue): CsvCellValue {
  if (cell === null || cell === undefined) return null
  if (typeof cell === 'string') return cell
  if (typeof cell === 'number') return cell
  if (typeof cell === 'boolean') return cell
  if (cell instanceof Date) return formatUtcDateTime(cell.getTime())
  if (cell.kind === 'date') {
    const ms = cell.value instanceof Date ? cell.value.getTime() : cell.value
    if (xlsxDateSerial(ms) === null) return cell.fallback ?? null
    return formatUtcDateTime(ms)
  }
  if (cell.kind === 'number') return Number.isFinite(cell.value) ? cell.value : null
  return null
}

function* enrollCsvRows(state: EnrollAdminState): Generator<CsvRow, void, void> {
  const system = state.system
  yield [...ENROLL_CSV_HEADERS]
  for (const course of state.courses) {
    const base: CsvCellValue[] = [
      system.id, system.title, course.id, course.title,
      course.capacity, course.used, course.remaining,
    ]
    if (course.roster.length === 0) {
      yield [...base, '']
      continue
    }
    for (const studentId of course.roster) {
      yield [...base, studentId]
    }
  }
}

function* collectCsvRows(
  form: CollectForm,
  rows: readonly CollectRowData[],
): Generator<CsvRow, void, void> {
  yield [...COLLECT_CSV_FIXED_HEADERS, ...form.columns.map((column) => column.label)]
  for (const row of rows) {
    yield [
      row.id,
      formatTimestampCell(row.createdAt),
      row.author || '匿名填写者',
      ...form.columns.map((column) =>
        csvValueFromExportCell(collectCellForExport(column, row.cells[column.id] ?? null))),
    ]
  }
}

function enrollCsvFilenames(state: EnrollAdminState): { filename: string; asciiFilename: string } {
  const system = state.system
  return {
    filename: sanitizeCsvFilename(`选课结果-${system.id}.csv`, `enroll-${system.id}.csv`),
    asciiFilename: `enroll-${system.id}.csv`,
  }
}

function collectCsvFilenames(form: CollectForm): { filename: string; asciiFilename: string } {
  return {
    filename: sanitizeCsvFilename(`收集表-${form.id}-${form.title}.csv`, `collect-${form.id}.csv`),
    asciiFilename: `collect-${form.id}.csv`,
  }
}

function toSharedCsvOptions(options: CsvExportOptions): CsvOptions {
  const result: CsvOptions = {}
  if (options.bom !== undefined) result.bom = options.bom
  if (options.batchChars !== undefined) result.batchChars = options.batchChars
  return result
}

/** 与 xlsx 估算接口对齐的 CSV 统计（CSV 不压缩，压缩/未压缩字节估算相等） */
function computeCsvStats(rows: Iterable<CsvRow>, bom: boolean): CsvExportStats {
  const encoder = new TextEncoder()
  let rowCount = 0
  let maxColumns = 0
  let nonEmptyCellCount = 0
  let textCharacters = 0
  let bytes = bom ? 3 : 0
  for (const row of rows) {
    rowCount += 1
    if (row.length > maxColumns) maxColumns = row.length
    for (const value of row) {
      if (value === null || value === undefined) continue
      if (typeof value === 'number' && !Number.isFinite(value)) continue
      nonEmptyCellCount += 1
      if (typeof value === 'string') textCharacters += value.length
    }
    bytes += encoder.encode(formatCsvRow(row)).length
  }
  return {
    sheetCount: 1,
    rowCount,
    maxColumns,
    nonEmptyCellCount,
    textCharacters,
    estimatedUncompressedBytes: bytes,
    estimatedCompressedBytes: bytes,
    warnings: [],
    dataRowCount: rowCount > 0 ? rowCount - 1 : 0,
    columnCount: maxColumns,
  }
}

/**
 * 选课结果扁平 CSV（含表头；即使没有课程/名单也会输出表头与 BOM）。
 * 返回 UTF-8 字节与文件名；与 streamEnrollCsv 的 chunks 拼接结果逐字节一致。
 */
export function buildEnrollCsv(
  state: EnrollAdminState,
  options: CsvExportOptions = {},
): ExportCsv {
  const bytes = buildCsvBytes(enrollCsvRows(state), toSharedCsvOptions(options))
  return { bytes, ...enrollCsvFilenames(state) }
}

/**
 * 选课结果流式 CSV：flat 名单布局（系统短码/系统标题/课程ID/课程名称/容量/已选人数/剩余名额/学号）。
 * 每门课每名已选学生一行，学号按名单顺序保留；无人选课的课程输出空学号行。
 * 仅包含创建者可见的选课导出字段，不包含允许名单或令牌。
 */
export function streamEnrollCsv(
  state: EnrollAdminState,
  options: CsvExportOptions = {},
): StreamingCsvExport {
  const csvOptions = toSharedCsvOptions(options)
  const stats = computeCsvStats(enrollCsvRows(state), options.bom !== false)
  const chunks = (async function* (): AsyncGenerator<Uint8Array, void, void> {
    yield* csvChunks(enrollCsvRows(state), csvOptions)
  })()
  return { ...enrollCsvFilenames(state), stats, chunks }
}

/**
 * 收集表结果扁平 CSV（含表头；空数据集也会输出固定列 + 表单列标题与 BOM）。
 * 行按 sortCollectRows 统一排序（提交时间升序、同毫秒按行 ID）。
 * 列：记录ID、提交时间、填写者，随后按表单列顺序输出各列标题。
 * 与 streamCollectCsv 的 chunks 拼接结果逐字节一致。
 */
export function buildCollectCsv(
  form: CollectForm,
  inputRows: readonly CollectRowData[],
  options: CollectCsvOptions = {},
): ExportCsv {
  const rows = sortCollectRows(inputRows)
  const bytes = buildCsvBytes(collectCsvRows(form, rows), toSharedCsvOptions(options))
  return { bytes, ...collectCsvFilenames(form) }
}

/**
 * 收集表结果流式 CSV：每条有效响应一行，值为文本/数字/选项/时间列的导出语义。
 * 时间列合法值写成 `YYYY-MM-DD HH:mm:ss`（与 xlsx 日期时间单元格一致），
 * 非法时间保留原文；填写人为空时回退“匿名填写者”。
 * 不使用响应中的私有字段，也不输出汇总/选项统计。
 */
export function streamCollectCsv(
  form: CollectForm,
  inputRows: readonly CollectRowData[],
  options: CollectCsvOptions = {},
): StreamingCsvExport {
  const rows = sortCollectRows(inputRows)
  const csvOptions = toSharedCsvOptions(options)
  const stats = computeCsvStats(collectCsvRows(form, rows), options.bom !== false)
  const chunks = (async function* (): AsyncGenerator<Uint8Array, void, void> {
    yield* csvChunks(collectCsvRows(form, rows), csvOptions)
  })()
  return { ...collectCsvFilenames(form), stats, chunks }
}
