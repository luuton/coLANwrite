import { createDeflateRaw, deflateRawSync } from 'node:zlib'
import { Readable } from 'node:stream'
import {
  buildXlsx, createXlsxStyleTable, estimateXlsxExport, sanitizeXlsxFilename, streamXlsx,
  xlsxColumnName, xlsxDateCell, xlsxNumberCell,
  type XlsxCellValue, type XlsxDataValidation, type XlsxExportEstimate, type XlsxSheet,
  type XlsxStylePresence, type XlsxStyleTable, type XlsxStreamSheet, type XlsxTableOption,
} from '@colanwrite/shared/xlsx'
import { enrollPhaseText, type EnrollAdminState } from '@colanwrite/shared/enroll'
import {
  collectColumnTypeLabel, sortCollectRows, summarizeCollectValues,
  type CollectColumn, type CollectForm, type CollectRowData, type CollectSummary,
} from '@colanwrite/shared/collect'

const SERVER_XLSX_DEFLATE_LEVEL = 6

/** Node 内置 zlib DEFLATE（raw，ZIP method 8），零第三方依赖；供同步 ZIP 构建注入 */
export function compressXlsxData(data: Uint8Array): Uint8Array {
  return deflateRawSync(data, { level: SERVER_XLSX_DEFLATE_LEVEL })
}

/** 把同步压缩器适配成流式压缩器（Node zlib 流，带背压） */
async function* deflateRawChunks(source: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array, void, void> {
  const input = Readable.from(source, { objectMode: false })
  const deflater = createDeflateRaw({ level: SERVER_XLSX_DEFLATE_LEVEL })
  input.on('error', (error) => {
    deflater.destroy(error instanceof Error ? error : new Error(String(error)))
  })
  input.pipe(deflater)
  try {
    for await (const chunk of deflater) {
      yield chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk as ArrayBufferLike)
    }
  } finally {
    input.destroy()
    deflater.destroy()
  }
}

function pad(n: number): string {
  return String(n).padStart(2, '0')
}

function formatDateTime(ts: number | null): string {
  if (ts === null || !Number.isFinite(ts) || ts <= 0) return ''
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ''
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

const WALL_CLOCK_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/

/**
 * 解析收集表 time 列的本地墙上时间（YYYY-MM-DDTHH:mm），按 UTC 分量算成
 * 与运行环境时区无关的毫秒时间戳；非法日期/时间返回 null（导出回退为原文本）。
 */
function parseWallClockTime(value: string): number | null {
  const match = WALL_CLOCK_RE.exec(value.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] ? Number(match[6]) : 0
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const ms = Date.UTC(year, month - 1, day, hour, minute, second)
  const date = new Date(ms)
  if (
    date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day ||
    date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second
  ) return null
  return ms
}

/** 有效正时间戳 → Excel 日期时间单元格（numFmtId 22）；否则回退可读文本 */
function timestampCell(timestamp: number | null | undefined, format: 'date' | 'datetime' = 'datetime'): XlsxCellValue {
  const fallback = formatDateTime(timestamp ?? null)
  if (timestamp === null || timestamp === undefined || !Number.isFinite(timestamp) || timestamp <= 0) {
    return fallback === '' ? null : fallback
  }
  return xlsxDateCell(timestamp, format, fallback)
}

function integerCell(value: number | null | undefined): XlsxCellValue {
  if (value === null || value === undefined || !Number.isFinite(value)) return null
  return xlsxNumberCell(value, 'integer')
}

function decimalCell(value: number | null | undefined): XlsxCellValue {
  if (value === null || value === undefined || !Number.isFinite(value)) return null
  return xlsxNumberCell(value, Number.isInteger(value) ? 'integer' : 'decimal2')
}

const ENROLL_STYLE_PRESENCE: XlsxStylePresence = { datetime: true, integer: true }
const COLLECT_STYLE_PRESENCE: XlsxStylePresence = { datetime: true, integer: true, decimal2: true }

export interface ExportWorkbook {
  bytes: Uint8Array
  filename: string
  /** 仅含 ASCII 的 Content-Disposition 回退文件名 */
  asciiFilename: string
}

export interface ExcelExportOptions {
  /** 服务端默认启用 Node zlib DEFLATE（method 8）；传 false 时退回 STORED 便于调试 */
  compress?: boolean
}

export interface StreamingExportWorkbook {
  filename: string
  asciiFilename: string
  /** 导出前规模/行数/大小估算与提示（遍历数据一次，不缓存所有行） */
  stats: XlsxExportEstimate
  /** 分块产出 .xlsx 字节；默认 DEFLATE method 8 + data descriptor，可逐块写入 HTTP 响应 */
  chunks: AsyncIterable<Uint8Array>
}

interface SheetSpec {
  name: string
  columnWidths: ReadonlyArray<number>
  /** 总行数（含表头）；用于流式 dimension 与一致性校验 */
  rowCount: number
  rows: () => Iterable<ReadonlyArray<XlsxCellValue>>
  /** 可选：交互式表格 + AutoFilter（首行为表头；空表/非法表头由共享层自动跳过） */
  table?: XlsxTableOption
  /** 可选：列表数据验证 */
  dataValidations?: readonly XlsxDataValidation[]
}

function* enrollInfoRows(state: EnrollAdminState, exportedAt: number): Generator<XlsxCellValue[], void, void> {
  const system = state.system
  yield ['项目', '内容']
  yield ['系统标题', system.title]
  yield ['系统短码', system.id]
  yield ['选课状态', enrollPhaseText(system.phase)]
  yield ['创建时间', timestampCell(system.createdAt)]
  yield ['定时开始时间', timestampCell(system.startAt)]
  yield ['开始时间', timestampCell(system.startedAt)]
  yield ['关闭时间', timestampCell(system.closedAt)]
  yield ['学生标识规则', system.studentIdPattern]
  yield ['学生标识提示', system.studentIdHint]
  yield ['导出时间', timestampCell(exportedAt)]
}

function* enrollSummaryRows(state: EnrollAdminState): Generator<XlsxCellValue[], void, void> {
  yield ['课程ID', '课程标题', '容量', '已选人数', '剩余名额', '状态版本', '更新时间']
  for (const course of state.courses) {
    yield [
      course.id,
      course.title,
      integerCell(course.capacity),
      integerCell(course.used),
      integerCell(course.remaining),
      integerCell(course.version),
      timestampCell(course.updatedAt),
    ]
  }
}

function* enrollRosterRows(state: EnrollAdminState): Generator<XlsxCellValue[], void, void> {
  yield ['课程ID', '课程标题', '座位', '学生标识', '名额版本']
  for (const course of state.courses) {
    for (let index = 0; index < course.roster.length; index++) {
      yield [
        course.id,
        course.title,
        integerCell(index + 1),
        course.roster[index]!,
        integerCell(course.version),
      ]
    }
  }
}

function enrollSheetSpecs(state: EnrollAdminState, exportedAt: number): SheetSpec[] {
  const rosterCount = state.courses.reduce((sum, course) => sum + course.roster.length, 0)
  return [
    {
      name: '系统信息',
      columnWidths: [16, 36],
      rowCount: 11,
      rows: () => enrollInfoRows(state, exportedAt),
    },
    {
      name: '课程汇总',
      columnWidths: [14, 32, 10, 12, 12, 10, 20],
      rowCount: 1 + state.courses.length,
      rows: () => enrollSummaryRows(state),
      table: true,
    },
    {
      name: '选课名单',
      columnWidths: [14, 32, 8, 24, 10],
      rowCount: 1 + rosterCount,
      rows: () => enrollRosterRows(state),
      table: true,
    },
  ]
}

function enrollFilenames(state: EnrollAdminState): { filename: string; asciiFilename: string } {
  const system = state.system
  return {
    filename: sanitizeXlsxFilename(`选课结果-${system.id}.xlsx`, `enroll-${system.id}.xlsx`),
    asciiFilename: `enroll-${system.id}.xlsx`,
  }
}

function materializeSheets(specs: readonly SheetSpec[]): XlsxSheet[] {
  return specs.map((spec) => ({
    name: spec.name,
    rows: Array.from(spec.rows()),
    columnWidths: spec.columnWidths,
    ...(spec.table !== undefined ? { table: spec.table } : {}),
    ...(spec.dataValidations && spec.dataValidations.length > 0
      ? { dataValidations: spec.dataValidations }
      : {}),
  }))
}

function buildWorkbookFromSpecs(specs: readonly SheetSpec[], styles: XlsxStyleTable, compress: boolean): Uint8Array {
  const sheets = materializeSheets(specs)
  return buildXlsx(sheets, {
    ...(compress ? { compress: compressXlsxData } : {}),
    styles,
  })
}

function estimateSpecs(specs: readonly SheetSpec[], compress: boolean): XlsxExportEstimate {
  return estimateXlsxExport(
    specs.map((spec) => ({ name: spec.name, rows: spec.rows(), columnWidths: spec.columnWidths })),
    { compress },
  )
}

function createStreamingWorkbook(
  specs: readonly SheetSpec[],
  styles: XlsxStyleTable,
  compress: boolean,
  filenames: { filename: string; asciiFilename: string },
): StreamingExportWorkbook {
  const stats = estimateSpecs(specs, compress)
  const chunks = (async function* (): AsyncGenerator<Uint8Array, void, void> {
    const sheets: XlsxStreamSheet[] = specs.map((spec) => ({
      name: spec.name,
      rows: spec.rows(),
      rowCount: spec.rowCount,
      columnWidths: spec.columnWidths,
      ...(spec.table !== undefined ? { table: spec.table } : {}),
      ...(spec.dataValidations && spec.dataValidations.length > 0
        ? { dataValidations: spec.dataValidations }
        : {}),
    }))
    yield* streamXlsx(sheets, {
      styles,
      compress,
      ...(compress ? { compressStream: deflateRawChunks } : {}),
    })
  })()
  return { ...filenames, stats, chunks }
}

/** 选课结果工作簿：系统信息、课程汇总、完整选课名单（仅创建者导出） */
export function buildEnrollWorkbook(
  state: EnrollAdminState,
  exportedAt = Date.now(),
  options: ExcelExportOptions = {},
): ExportWorkbook {
  const specs = enrollSheetSpecs(state, exportedAt)
  const styles = createXlsxStyleTable(ENROLL_STYLE_PRESENCE)
  return {
    bytes: buildWorkbookFromSpecs(specs, styles, options.compress !== false),
    ...enrollFilenames(state),
  }
}

/** 选课结果流式导出：分块产出压缩 .xlsx，不一次性组装整本工作簿 */
export function streamEnrollWorkbook(
  state: EnrollAdminState,
  options: ExcelExportOptions & { exportedAt?: number } = {},
): StreamingExportWorkbook {
  const exportedAt = options.exportedAt ?? Date.now()
  const specs = enrollSheetSpecs(state, exportedAt)
  const styles = createXlsxStyleTable(ENROLL_STYLE_PRESENCE)
  return createStreamingWorkbook(specs, styles, options.compress !== false, enrollFilenames(state))
}

/** 选课导出前规模/行数/大小估算与提示（不构造工作簿字节） */
export function estimateEnrollExport(
  state: EnrollAdminState,
  options: { exportedAt?: number; compress?: boolean } = {},
): XlsxExportEstimate {
  const specs = enrollSheetSpecs(state, options.exportedAt ?? Date.now())
  return estimateSpecs(specs, options.compress !== false)
}

export function collectCellForExport(column: CollectColumn, value: string | number | null): XlsxCellValue {
  if (value === null || value === undefined) return null
  if (column.type === 'number') {
    return typeof value === 'number' && Number.isFinite(value) ? decimalCell(value) : null
  }
  if (column.type === 'select') {
    return typeof value === 'string' ? value : null
  }
  if (column.type === 'time') {
    if (typeof value !== 'string') return null
    const timestamp = parseWallClockTime(value)
    return timestamp === null ? value : xlsxDateCell(timestamp, 'datetime', value)
  }
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null
  return typeof value === 'string' ? value : null
}

function resolveCollectSummary(
  form: CollectForm,
  rows: readonly CollectRowData[],
  summary: CollectSummary | undefined,
  exportedAt: number,
): CollectSummary {
  if (summary) return summary
  return {
    formId: form.id,
    totalRows: rows.length,
    authors: new Set(rows.map((row) => row.author).filter((name) => name.length > 0)).size,
    shards: [],
    columns: summarizeCollectValues(form.columns, rows.map((row) => ({ cells: row.cells }))),
    generatedAt: exportedAt,
  }
}

function* collectDataRows(
  form: CollectForm,
  rows: readonly CollectRowData[],
): Generator<XlsxCellValue[], void, void> {
  yield ['序号', '响应ID', '提交时间', '填写人', ...form.columns.map((column) => column.label)]
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!
    yield [
      integerCell(index + 1),
      row.id,
      timestampCell(row.createdAt),
      row.author || '匿名填写者',
      ...form.columns.map((column) => collectCellForExport(column, row.cells[column.id] ?? null)),
    ]
  }
}

function* collectSummaryRows(summary: CollectSummary): Generator<XlsxCellValue[], void, void> {
  yield ['列ID', '列标题', '类型', '非空填写数', '数字个数', '合计', '平均', '最小值', '最大值', '时间范围']
  for (const column of summary.columns) {
    const typeLabel = collectColumnTypeLabel(column.type)
    if (column.type === 'number') {
      yield [
        column.id, column.label, typeLabel, integerCell(column.filled), integerCell(column.count ?? 0),
        decimalCell(column.sum ?? 0), decimalCell(column.avg ?? null),
        decimalCell(column.min ?? null), decimalCell(column.max ?? null), null,
      ]
    } else if (column.type === 'time') {
      yield [
        column.id, column.label, typeLabel, integerCell(column.filled), null, null, null, null, null,
        column.earliest || column.latest ? `${column.earliest ?? '—'} ~ ${column.latest ?? '—'}` : null,
      ]
    } else {
      yield [
        column.id, column.label, typeLabel, integerCell(column.filled),
        null, null, null, null, null, null,
      ]
    }
  }
}

function* collectOptionRows(summary: CollectSummary): Generator<XlsxCellValue[], void, void> {
  yield ['列ID', '列标题', '选项', '计数']
  for (const column of summary.columns) {
    if (column.type !== 'select') continue
    for (const [option, count] of Object.entries(column.counts ?? {})) {
      yield [column.id, column.label, option, integerCell(count)]
    }
  }
}

/** select 列的列表数据验证：数据列从 E 列（索引 4）开始，覆盖第 2..rowCount 行数据区 */
function collectSelectValidations(form: CollectForm, rowCount: number): XlsxDataValidation[] {
  if (rowCount < 2) return []
  const validations: XlsxDataValidation[] = []
  for (let index = 0; index < form.columns.length; index++) {
    const column = form.columns[index]!
    if (column.type !== 'select') continue
    const columnName = xlsxColumnName(4 + index)
    validations.push({
      sqref: `${columnName}2:${columnName}${rowCount}`,
      options: column.options ?? [],
    })
  }
  return validations
}

function collectSheetSpecs(form: CollectForm, rows: readonly CollectRowData[], summary: CollectSummary): SheetSpec[] {
  let optionRowCount = 1
  for (const column of summary.columns) {
    if (column.type === 'select') optionRowCount += Object.keys(column.counts ?? {}).length
  }
  const dataRowCount = 1 + rows.length
  const dataValidations = collectSelectValidations(form, dataRowCount)
  return [
    {
      name: '填写数据',
      columnWidths: [8, 40, 20, 16, ...form.columns.map(() => 18)],
      rowCount: dataRowCount,
      rows: () => collectDataRows(form, rows),
      table: true,
      ...(dataValidations.length > 0 ? { dataValidations } : {}),
    },
    {
      name: '统计汇总',
      columnWidths: [10, 20, 10, 12, 10, 12, 12, 12, 12, 32],
      rowCount: 1 + summary.columns.length,
      rows: () => collectSummaryRows(summary),
      table: true,
    },
    {
      name: '选项统计',
      columnWidths: [10, 20, 24, 10],
      rowCount: optionRowCount,
      rows: () => collectOptionRows(summary),
      table: true,
    },
  ]
}

function collectFilenames(form: CollectForm): { filename: string; asciiFilename: string } {
  return {
    filename: sanitizeXlsxFilename(`收集表-${form.id}-${form.title}.xlsx`, `collect-${form.id}.xlsx`),
    asciiFilename: `collect-${form.id}.xlsx`,
  }
}

export interface CollectWorkbookOptions extends ExcelExportOptions {
  summary?: CollectSummary
  exportedAt?: number
}

/** 收集表结果工作簿：全部未删除行 + 跨分片统计 + 选项计数 */
export function buildCollectWorkbook(
  form: CollectForm,
  inputRows: readonly CollectRowData[],
  options: CollectWorkbookOptions = {},
): ExportWorkbook {
  const rows = sortCollectRows(inputRows)
  const summary = resolveCollectSummary(form, rows, options.summary, options.exportedAt ?? Date.now())
  const specs = collectSheetSpecs(form, rows, summary)
  const styles = createXlsxStyleTable(COLLECT_STYLE_PRESENCE)
  return {
    bytes: buildWorkbookFromSpecs(specs, styles, options.compress !== false),
    ...collectFilenames(form),
  }
}

/** 收集表结果流式导出：分块产出压缩 .xlsx，不一次性组装整本工作簿 */
export function streamCollectWorkbook(
  form: CollectForm,
  inputRows: readonly CollectRowData[],
  options: CollectWorkbookOptions = {},
): StreamingExportWorkbook {
  const rows = sortCollectRows(inputRows)
  const summary = resolveCollectSummary(form, rows, options.summary, options.exportedAt ?? Date.now())
  const specs = collectSheetSpecs(form, rows, summary)
  const styles = createXlsxStyleTable(COLLECT_STYLE_PRESENCE)
  return createStreamingWorkbook(specs, styles, options.compress !== false, collectFilenames(form))
}

/** 收集表导出前规模/行数/大小估算与提示（不构造工作簿字节） */
export function estimateCollectExport(
  form: CollectForm,
  inputRows: readonly CollectRowData[],
  options: { summary?: CollectSummary; compress?: boolean; exportedAt?: number } = {},
): XlsxExportEstimate {
  const rows = sortCollectRows(inputRows)
  const summary = resolveCollectSummary(form, rows, options.summary, options.exportedAt ?? Date.now())
  const specs = collectSheetSpecs(form, rows, summary)
  return estimateSpecs(specs, options.compress !== false)
}
