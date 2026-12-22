/**
 * 零依赖、最小但可被 Excel/WPS/LibreOffice 正常打开的 .xlsx 生成器。
 *
 * 一个 .xlsx 本质是 ZIP 容器 + OOXML：
 *   [Content_Types].xml
 *   _rels/.rels
 *   xl/workbook.xml
 *   xl/_rels/workbook.xml.rels
 *   xl/styles.xml
 *   xl/worksheets/sheetN.xml
 *
 * ZIP 默认使用 STORED（方法 0，不压缩），保持浏览器端与服务端共享调用的
 * 确定性输出；调用方可以注入 compressor（例如服务端用 Node 内置 zlib 的
 * deflateRawSync）生成标准 DEFLATE（方法 8）条目，包体更小且不引入第三方依赖。
 *
 * 字符串统一走 inlineStr（转义 XML、去除非法控制字符、32767 截断），不会生成
 * 公式单元格；数字、布尔、日期写为原生值单元格。日期支持 Excel 1900 日期序列号
 * 与内置 number format（14 日期 / 22 日期时间），换算完全基于 UTC 时间戳，
 * 不依赖运行环境的本地时区。流式 API（streamWorksheetXml / streamZip / streamXlsx）
 * 按行或按块输出，不在内存中拼装整个工作表 XML 或整本工作簿。
 */

export type XlsxNumberFormat = 'integer' | 'decimal2'
export type XlsxDateFormat = 'date' | 'datetime'

/** 语义日期单元格：value 为 Unix 毫秒时间戳（UTC 解释）或 Date，按 Excel 1900 系统写为序列号 */
export interface XlsxDateCell {
  readonly kind: 'date'
  readonly value: number | Date
  readonly format?: XlsxDateFormat
  /** 时间戳不可转换（NaN/超范围）时写入的可读文本；省略或空串则省略单元格 */
  readonly fallback?: string
}

/** 带简单数字格式的数值单元格：integer → numFmtId 1，decimal2 → numFmtId 2 */
export interface XlsxNumberCell {
  readonly kind: 'number'
  readonly value: number
  readonly format?: XlsxNumberFormat
}

export type XlsxCellValue =
  | string
  | number
  | boolean
  | Date
  | XlsxDateCell
  | XlsxNumberCell
  | null
  | undefined

/** Excel 交互式表格（ListObject）配置：首行为表头，其余行（2..rowCount）为数据区 */
export interface XlsxTableConfig {
  /**
   * 可选表格名称（全工作簿唯一，大小写不敏感；需以字母/下划线开头、不含空格、最多 255 字符）。
   * 省略时自动分配 Table1、Table2…；显式名称不合法或重复时抛错。
   */
  name?: string
}

/** 别名：与 XlsxTableConfig 等价，便于按选项命名习惯引用 */
export type XlsxTableOptions = XlsxTableConfig

/** 表格开关：true 使用自动名称；false 或省略表示不生成交互式表格 */
export type XlsxTableOption = boolean | XlsxTableConfig

/** 列表数据验证（下拉列表）配置；单条配置不合法时跳过该条而不生成损坏的 XML */
export interface XlsxDataValidation {
  /** 应用范围：单个简单区域（如 E2:E10 或单格 E2），必须落在本工作表行列范围内 */
  sqref: string
  /** 显式公式引用（可带前导 =，如 =Sheet1!$A$1:$A$5）；与 options 二选一 */
  formula?: string
  /**
   * 内联选项列表（生成 Excel formula1 字符串 "选项1,选项2"）。
   * 选项内的引号会双写；任一项含逗号/换行、或合并后超过 255 字符时跳过该条验证。
   */
  options?: ReadonlyArray<string>
  /** 是否允许空值，默认 true */
  allowBlank?: boolean
}

/** 别名：与 XlsxDataValidation 等价，便于按调用方语义命名 */
export type XlsxDataValidationConfig = XlsxDataValidation
export type XlsxDataValidationOptions = XlsxDataValidation

export interface XlsxSheet {
  name: string
  rows: ReadonlyArray<ReadonlyArray<XlsxCellValue>>
  /** 可选：按列指定显示宽度（字符数）；省略时按内容自动估算 */
  columnWidths?: ReadonlyArray<number>
  /** 可选：把工作表写为 Excel 交互式表格并带 AutoFilter（表头不合法/数据为空时自动跳过） */
  table?: XlsxTableOption
  /** 可选：列表数据验证（按输入顺序输出，不合法的条目被确定性跳过） */
  dataValidations?: ReadonlyArray<XlsxDataValidation>
}

export interface XlsxStylePresence {
  /** 是否启用日期样式（numFmtId 14） */
  date?: boolean
  /** 是否启用日期时间样式（numFmtId 22） */
  datetime?: boolean
  /** 是否启用整数样式（numFmtId 1） */
  integer?: boolean
  /** 是否启用两位小数样式（numFmtId 2） */
  decimal2?: boolean
}

export interface XlsxStyleTable {
  readonly presence: Readonly<Required<XlsxStylePresence>>
  /** 表头加粗样式编号（固定为 1） */
  readonly headerId: number
  readonly dateId: number | null
  readonly dateTimeId: number | null
  readonly integerId: number | null
  readonly decimal2Id: number | null
  /** 对应的 xl/styles.xml 内容 */
  readonly xml: string
}

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const XLSX_MAX_CELL_TEXT_LENGTH = 32767
/** Excel 单工作表最大行数 / 列数（Office Open XML 限制） */
export const XLSX_MAX_SHEET_ROWS = 1_048_576
export const XLSX_MAX_SHEET_COLUMNS = 16_384
/** 导出前提示阈值：达到后调用方可在 UI/路由提示分批导出 */
export const XLSX_PREFLIGHT_WARN_ROWS = 10_000
export const XLSX_PREFLIGHT_WARN_CELLS = 100_000
export const XLSX_PREFLIGHT_WARN_BYTES = 8 * 1024 * 1024
/** 压缩体积估算用的粗略比例（仅用于导出前提示，不是精确预测） */
export const XLSX_ESTIMATED_DEFLATE_RATIO = 0.35

const MAX_SHEET_NAME_LENGTH = 31
const MAX_COLUMN_WIDTH = 60
const MIN_COLUMN_WIDTH = 8
const DEFAULT_STREAM_BATCH_CHARS = 8192
const MAX_TABLE_NAME_LENGTH = 255
const MAX_VALIDATION_FORMULA_LENGTH = 255
/** Excel 表格名称：字母/下划线开头，后续字母/数字/下划线/点，不含空格 */
const TABLE_NAME_RE = /^[\p{L}_][\p{L}\p{N}_.]*$/u
/** 简单区域：单格或 A1:B2 形状（行列均为正数、无 $/工作表前缀） */
const SQREF_RE = /^([A-Za-z]{1,3})([1-9]\d*)(?::([A-Za-z]{1,3})([1-9]\d*))?$/
/** 不可写入 XML 1.0 的控制字符与非字符 */
const INVALID_XML_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/

const MS_PER_DAY = 86_400_000
/** Excel 1900 日期系统：1970-01-01 对应序列号 25569（含 1900-02-29 历史闰年 bug） */
const EXCEL_EPOCH_OFFSET_DAYS = 25569
const EXCEL_1900_03_01_MS = Date.UTC(1900, 2, 1)
const EXCEL_MIN_MS = Date.UTC(1900, 0, 1)
const EXCEL_MAX_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999)

export const XLSX_ALL_STYLE_PRESENCE: Readonly<Required<XlsxStylePresence>> = Object.freeze({
  date: true,
  datetime: true,
  integer: true,
  decimal2: true,
})

function cleanCellText(value: string): string {
  return truncateUtf16(
    value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, ''),
    XLSX_MAX_CELL_TEXT_LENGTH,
  )
}

function escapeXmlText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** 截断到最多 max 个 UTF-16 码元，但不拆开代理对（避免生成非法 Unicode） */
function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value
  if (max <= 0) return ''
  let end = max
  const last = value.charCodeAt(end - 1)
  if (last >= 0xD800 && last <= 0xDBFF) end -= 1
  return value.slice(0, end)
}

/** 列号（0 起）转 Excel 列字母：0→A、25→Z、26→AA */
export function xlsxColumnName(index: number): string {
  if (!Number.isInteger(index) || index < 0) throw new Error('列索引不合法')
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

/**
 * 把 Unix 毫秒时间戳转为 Excel 1900 日期序列号（UTC 解释，与本地时区无关）。
 * 支持 1900-01-01 至 9999-12-31（含 1900-02-29 历史闰年 bug 偏移）。
 * NaN、非法 Date 或超范围返回 null。
 */
export function xlsxDateSerial(value: number | Date): number | null {
  const ms = value instanceof Date ? value.getTime() : value
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null
  if (ms < EXCEL_MIN_MS || ms > EXCEL_MAX_MS) return null
  const days = Math.floor(ms / MS_PER_DAY)
  const fraction = (ms - days * MS_PER_DAY) / MS_PER_DAY
  let serial = days + EXCEL_EPOCH_OFFSET_DAYS + fraction
  if (ms < EXCEL_1900_03_01_MS) serial -= 1
  if (serial < 1) return null
  return serial
}

function formatDateSerial(serial: number): string {
  // 10 位小数足以表示到微秒级，同时去掉浮点噪声保证确定性输出
  return String(Math.round(serial * 1e10) / 1e10)
}

/**
 * 构造语义日期单元格；时间戳非法/为 null 时回退为可读文本（fallback 为空则省略）。
 */
export function xlsxDateCell(
  value: number | Date | null | undefined,
  format: XlsxDateFormat = 'datetime',
  fallback = '',
): XlsxCellValue {
  if (value === null || value === undefined) return fallback === '' ? null : fallback
  const ms = value instanceof Date ? value.getTime() : value
  if (!Number.isFinite(ms) || xlsxDateSerial(ms) === null) {
    return fallback === '' ? null : fallback
  }
  return {
    kind: 'date',
    value: ms,
    format,
    ...(fallback === '' ? {} : { fallback }),
  }
}

export function xlsxNumberCell(value: number, format: XlsxNumberFormat = 'integer'): XlsxNumberCell {
  return { kind: 'number', value, format }
}

function normalizeSheetName(raw: string, index: number): string {
  const name = raw.trim()
  if (!name) throw new Error(`第 ${index + 1} 个工作表缺少名称`)
  if (name.length > MAX_SHEET_NAME_LENGTH) {
    throw new Error(`工作表名称不能超过 ${MAX_SHEET_NAME_LENGTH} 个字符：${name}`)
  }
  if (/[\/:*?\[\]]/.test(name) || name.startsWith("'") || name.endsWith("'")) {
    throw new Error(`工作表名称包含 Excel 不允许的字符：${name}`)
  }
  return name
}

function validateSheetNames(sheets: ReadonlyArray<{ name: string }>): string[] {
  if (!Array.isArray(sheets) || sheets.length === 0) throw new Error('至少需要一个工作表')
  if (sheets.length > 255) throw new Error('工作表数量超过上限')
  const seen = new Set<string>()
  return sheets.map((sheet, index) => {
    const name = normalizeSheetName(sheet.name, index)
    const key = name.toLowerCase()
    if (seen.has(key)) throw new Error(`工作表名称重复：${name}`)
    seen.add(key)
    return name
  })
}

function isValidXlsxTableName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_TABLE_NAME_LENGTH && TABLE_NAME_RE.test(name)
}

/** 从表头行推导表格列名；任一表头不是非空、互不重复（大小写不敏感）的字符串时返回 null */
function deriveTableColumns(header: ReadonlyArray<XlsxCellValue> | undefined): string[] | null {
  if (!header || header.length === 0) return null
  const columns: string[] = []
  const seen = new Set<string>()
  for (const value of header) {
    if (typeof value !== 'string') return null
    const name = cleanCellText(value)
    if (name.trim() === '') return null
    const key = name.toLowerCase()
    if (seen.has(key)) return null
    seen.add(key)
    columns.push(name)
  }
  return columns.length > 0 ? columns : null
}

interface XlsxResolvedTable {
  id: number
  name: string
  ref: string
  columns: readonly string[]
}

interface XlsxTablePlanInput {
  table?: XlsxTableOption
  header?: ReadonlyArray<XlsxCellValue>
  rowCount?: number
}

interface XlsxTablePlanResult {
  tables: XlsxResolvedTable[]
  perSheet: Array<XlsxResolvedTable | undefined>
}

interface XlsxTableCandidate {
  sheetIndex: number
  config: XlsxTableConfig
  columns: string[]
  rowCount: number
}

/**
 * 跨工作簿规划交互式表格：表编号 1..N 与 Excel 表格名称全局唯一，
 * 自动名称 Table1/Table2… 会避开调用方显式指定的名称；表头不合法或数据行不足时跳过。
 */
function planWorkbookTables(inputs: readonly XlsxTablePlanInput[]): XlsxTablePlanResult {
  const perSheet: Array<XlsxResolvedTable | undefined> = inputs.map(() => undefined)
  const candidates: XlsxTableCandidate[] = []
  for (let index = 0; index < inputs.length; index++) {
    const input = inputs[index]!
    const option = input.table
    if (option === undefined || option === false) continue
    if (input.rowCount === undefined || !Number.isInteger(input.rowCount) || input.rowCount < 2) continue
    const columns = deriveTableColumns(input.header)
    if (!columns) continue
    if (option === true) {
      candidates.push({ sheetIndex: index, config: {}, columns, rowCount: input.rowCount })
    } else if (typeof option === 'object' && option !== null) {
      candidates.push({ sheetIndex: index, config: option, columns, rowCount: input.rowCount })
    }
  }

  const usedNames = new Set<string>()
  const explicitNames: Array<string | undefined> = []
  for (const candidate of candidates) {
    const rawName = candidate.config.name
    if (rawName === undefined) {
      explicitNames.push(undefined)
      continue
    }
    if (typeof rawName !== 'string' || !isValidXlsxTableName(rawName)) {
      throw new Error(`Excel 表格名称不合法：${String(rawName)}`)
    }
    const key = rawName.toLowerCase()
    if (usedNames.has(key)) throw new Error(`Excel 表格名称重复：${rawName}`)
    usedNames.add(key)
    explicitNames.push(rawName)
  }

  const tables: XlsxResolvedTable[] = []
  let nextId = 0
  let autoSeq = 0
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!
    nextId += 1
    const explicit = explicitNames[i]
    let name: string
    if (explicit !== undefined) {
      name = explicit
    } else {
      do {
        autoSeq += 1
        name = `Table${autoSeq}`
      } while (usedNames.has(name.toLowerCase()))
      usedNames.add(name.toLowerCase())
    }
    const ref = `A1:${xlsxColumnName(candidate.columns.length - 1)}${candidate.rowCount}`
    const table: XlsxResolvedTable = { id: nextId, name, ref, columns: candidate.columns }
    perSheet[candidate.sheetIndex] = table
    tables.push(table)
  }
  return { tables, perSheet }
}

function columnIndexFromLetters(letters: string): number {
  let index = 0
  const upper = letters.toUpperCase()
  for (let i = 0; i < upper.length; i++) {
    index = index * 26 + (upper.charCodeAt(i) - 64)
  }
  return index
}

/** 校验并规范化 sqref（如 E2:E10）；超出本表行列范围、反向或格式复杂时返回 null */
function resolveSqref(raw: unknown, rowCount: number, columnCount: number): string | null {
  if (typeof raw !== 'string') return null
  const match = SQREF_RE.exec(raw.trim())
  if (!match) return null
  const startCol = columnIndexFromLetters(match[1]!)
  const startRow = Number(match[2])
  const hasEnd = match[3] !== undefined
  const endCol = hasEnd ? columnIndexFromLetters(match[3]!) : startCol
  const endRow = hasEnd ? Number(match[4]) : startRow
  if (!Number.isInteger(startRow) || !Number.isInteger(endRow)) return null
  if (startRow < 1 || endRow < 1 || startRow > rowCount || endRow > rowCount) return null
  if (startCol < 1 || endCol < 1 || startCol > columnCount || endCol > columnCount) return null
  if (startCol > XLSX_MAX_SHEET_COLUMNS || endCol > XLSX_MAX_SHEET_COLUMNS) return null
  if (startRow > endRow || startCol > endCol) return null
  const start = `${xlsxColumnName(startCol - 1)}${startRow}`
  if (!hasEnd) return start
  return `${start}:${xlsxColumnName(endCol - 1)}${endRow}`
}

/** 解析 formula1：显式引用或内联选项列表；不安全/空/过长时返回 null（跳过该条验证） */
function resolveDataValidationFormula(config: XlsxDataValidation): string | null {
  const hasFormula = config.formula !== undefined
  const hasOptions = config.options !== undefined
  if (hasFormula === hasOptions) return null
  if (hasFormula) {
    if (typeof config.formula !== 'string') return null
    let formula = config.formula.trim()
    if (formula.startsWith('=')) formula = formula.slice(1).trim()
    if (formula === '' || formula.length > MAX_VALIDATION_FORMULA_LENGTH) return null
    if (/[\r\n]/.test(formula) || INVALID_XML_CHARS_RE.test(formula)) return null
    return formula
  }
  const options = config.options
  if (!Array.isArray(options) || options.length === 0) return null
  for (const item of options) {
    if (typeof item !== 'string') return null
    if (/[,\r\n]/.test(item) || INVALID_XML_CHARS_RE.test(item)) return null
  }
  const joined = options.join(',')
  if (joined.length > MAX_VALIDATION_FORMULA_LENGTH) return null
  return `"${options.map((item) => item.replace(/"/g, '""')).join(',')}"`
}

interface XlsxResolvedValidation {
  sqref: string
  formula1: string
  allowBlank: boolean
}

function resolveDataValidations(
  configs: readonly XlsxDataValidation[] | undefined,
  rowCount: number,
  columnCount: number,
): XlsxResolvedValidation[] {
  if (!Array.isArray(configs) || configs.length === 0) return []
  if (!Number.isInteger(rowCount) || rowCount < 1) return []
  if (!Number.isInteger(columnCount) || columnCount < 1) return []
  const resolved: XlsxResolvedValidation[] = []
  for (const config of configs) {
    if (typeof config !== 'object' || config === null) continue
    const sqref = resolveSqref(config.sqref, rowCount, columnCount)
    if (sqref === null) continue
    const formula1 = resolveDataValidationFormula(config)
    if (formula1 === null) continue
    resolved.push({ sqref, formula1, allowBlank: config.allowBlank !== false })
  }
  return resolved
}

function buildDataValidationsXml(validations: readonly XlsxResolvedValidation[]): string {
  if (validations.length === 0) return ''
  const items = validations.map((validation) =>
    `<dataValidation type="list" allowBlank="${validation.allowBlank ? '1' : '0'}" ` +
    'showInputMessage="1" showErrorMessage="1" errorStyle="stop" ' +
    `sqref="${escapeXmlText(validation.sqref)}">` +
    `<formula1>${escapeXmlText(validation.formula1)}</formula1></dataValidation>`).join('')
  return `<dataValidations count="${validations.length}">${items}</dataValidations>`
}

function buildTableXml(table: XlsxResolvedTable): string {
  const columns = table.columns.map((column, index) =>
    `<tableColumn id="${index + 1}" name="${escapeXmlText(column)}"/>`).join('')
  const name = escapeXmlText(table.name)
  const ref = escapeXmlText(table.ref)
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    `id="${table.id}" name="${name}" displayName="${name}" ref="${ref}" ` +
    'headerRowCount="1" totalsRowCount="0" totalsRowShown="0">' +
    `<autoFilter ref="${ref}"/>` +
    `<tableColumns count="${table.columns.length}">${columns}</tableColumns>` +
    '<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/>' +
    '</table>'
}

function buildSheetTableRelsXml(table: XlsxResolvedTable): string {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/table${table.id}.xml"/>` +
    '</Relationships>'
}

function buildTablePartsXml(table: XlsxResolvedTable | undefined): string {
  if (!table) return ''
  return '<tableParts count="1"><tablePart r:id="rId1"/></tableParts>'
}

interface XlsxWorksheetExtensions {
  table?: XlsxResolvedTable
  validations: readonly XlsxResolvedValidation[]
}

type CellStyleKey = 'date' | 'datetime' | 'integer' | 'decimal2'

interface NormalizedCell {
  kind: 'empty' | 'number' | 'boolean' | 'text' | 'date'
  text: string
  style?: CellStyleKey
  /** 自动列宽估算时使用的可见宽度文本（日期用可读长度而不是序列号） */
  displayText?: string
}

function isCellObject(value: XlsxCellValue): value is XlsxDateCell | XlsxNumberCell {
  return typeof value === 'object' && value !== null && !(value instanceof Date)
}

function isDateCellObject(value: XlsxDateCell | XlsxNumberCell): value is XlsxDateCell {
  return (value as { kind?: unknown }).kind === 'date'
}

function normalizeDateCell(value: number | Date, format: XlsxDateFormat, fallback: string): NormalizedCell {
  const serial = xlsxDateSerial(value)
  if (serial === null) {
    const cleaned = cleanCellText(fallback)
    return cleaned === '' ? { kind: 'empty', text: '' } : { kind: 'text', text: cleaned }
  }
  const dateFormat: XlsxDateFormat = format === 'date' ? 'date' : 'datetime'
  return {
    kind: 'date',
    text: formatDateSerial(serial),
    style: dateFormat,
    displayText: dateFormat === 'date' ? '0000-00-00' : '0000-00-00 00:00:00',
  }
}

function normalizeNumberObject(value: XlsxNumberCell): NormalizedCell {
  if (typeof value.value !== 'number' || !Number.isFinite(value.value)) return { kind: 'empty', text: '' }
  const style: CellStyleKey | undefined =
    value.format === 'integer' || value.format === 'decimal2' ? value.format : undefined
  return { kind: 'number', text: String(value.value), ...(style ? { style } : {}) }
}

function normalizeCell(value: XlsxCellValue): NormalizedCell {
  if (value === null || value === undefined) return { kind: 'empty', text: '' }
  if (typeof value === 'string') return { kind: 'text', text: cleanCellText(value) }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return { kind: 'number', text: String(value) }
    return { kind: 'empty', text: '' }
  }
  if (typeof value === 'boolean') return { kind: 'boolean', text: value ? '1' : '0' }
  if (value instanceof Date) return normalizeDateCell(value, 'datetime', '')
  if (isCellObject(value)) {
    if (isDateCellObject(value)) {
      return normalizeDateCell(value.value, value.format === 'date' ? 'date' : 'datetime',
        typeof value.fallback === 'string' ? value.fallback : '')
    }
    return normalizeNumberObject(value)
  }
  return { kind: 'empty', text: '' }
}

/** 轻量检测单元格是否会被写成带格式的语义单元格（用于决定 styles.xml 包含哪些 xf） */
function cellStyleKey(value: XlsxCellValue): CellStyleKey | null {
  if (value instanceof Date) return xlsxDateSerial(value) === null ? null : 'datetime'
  if (!isCellObject(value)) return null
  if (isDateCellObject(value)) {
    if (xlsxDateSerial(value.value) === null) return null
    return value.format === 'date' ? 'date' : 'datetime'
  }
  if (typeof value.value === 'number' && Number.isFinite(value.value)) {
    if (value.format === 'integer' || value.format === 'decimal2') return value.format
  }
  return null
}

function collectStylePresence(sheets: readonly XlsxSheet[]): XlsxStylePresence {
  const presence: XlsxStylePresence = {}
  for (const sheet of sheets) {
    for (const row of sheet.rows) {
      for (const value of row) {
        const key = cellStyleKey(value)
        if (key) presence[key] = true
      }
    }
  }
  return presence
}

function displayWidth(text: string): number {
  let width = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    width += code > 0x2e7f ? 2 : 1
  }
  return width
}

/**
 * 构造样式表。没有语义单元格时与旧版完全一致（仅默认 + 表头加粗 2 个 xf），
 * 保持 `buildXlsx(sheets)` 默认输出逐字节兼容。
 */
export function createXlsxStyleTable(presence: XlsxStylePresence = {}): XlsxStyleTable {
  const normalized: Required<XlsxStylePresence> = {
    date: presence.date === true,
    datetime: presence.datetime === true,
    integer: presence.integer === true,
    decimal2: presence.decimal2 === true,
  }
  const xfs: string[] = [
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>',
  ]
  const addStyle = (enabled: boolean, numFmtId: number): number | null => {
    if (!enabled) return null
    const id = xfs.length
    xfs.push(`<xf numFmtId="${numFmtId}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`)
    return id
  }
  const dateId = addStyle(normalized.date, 14)
  const dateTimeId = addStyle(normalized.datetime, 22)
  const integerId = addStyle(normalized.integer, 1)
  const decimal2Id = addStyle(normalized.decimal2, 2)

  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="2">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '</fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${xfs.length}">` +
    xfs.join('') +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>'

  return { presence: normalized, headerId: 1, dateId, dateTimeId, integerId, decimal2Id, xml }
}

export function xlsxStyleId(styles: XlsxStyleTable, style: CellStyleKey): number {
  const id = style === 'date'
    ? styles.dateId
    : style === 'datetime'
      ? styles.dateTimeId
      : style === 'integer'
        ? styles.integerId
        : styles.decimal2Id
  if (id === null) throw new Error(`工作表使用了未在样式表中启用的样式：${style}`)
  return id
}

function buildRowXml(row: ReadonlyArray<XlsxCellValue>, rowIndex: number, styles: XlsxStyleTable): string {
  const cells: string[] = []
  for (let c = 0; c < row.length; c++) {
    const cell = normalizeCell(row[c])
    if (cell.kind === 'empty') continue
    const ref = `${xlsxColumnName(c)}${rowIndex + 1}`
    const styleId = rowIndex === 0 ? styles.headerId : cell.style ? xlsxStyleId(styles, cell.style) : 0
    const style = styleId > 0 ? ` s="${styleId}"` : ''
    if (cell.kind === 'number' || cell.kind === 'date') {
      cells.push(`<c r="${ref}"${style}><v>${cell.text}</v></c>`)
    } else if (cell.kind === 'boolean') {
      cells.push(`<c r="${ref}"${style} t="b"><v>${cell.text}</v></c>`)
    } else {
      cells.push(`<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeXmlText(cell.text)}</t></is></c>`)
    }
  }
  return `<row r="${rowIndex + 1}">${cells.join('')}</row>`
}

function clampExplicitWidth(explicit: number): number {
  return Math.min(MAX_COLUMN_WIDTH * 2, Math.max(MIN_COLUMN_WIDTH, explicit))
}

function resolveColumnWidths(
  rows: ReadonlyArray<ReadonlyArray<XlsxCellValue>> | null,
  columnCount: number,
  explicitWidths?: ReadonlyArray<number>,
): number[] {
  const widths: number[] = []
  for (let col = 0; col < columnCount; col++) {
    const explicit = explicitWidths?.[col]
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
      widths.push(clampExplicitWidth(explicit))
      continue
    }
    if (rows === null) {
      widths.push(MIN_COLUMN_WIDTH)
      continue
    }
    let max = 0
    for (const row of rows) {
      const cell = normalizeCell(row[col])
      if (cell.kind === 'empty') continue
      max = Math.max(max, displayWidth(cell.displayText ?? cell.text))
    }
    widths.push(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, max + 2)))
  }
  return widths
}

function buildWorksheetPrefix(widths: readonly number[], rowCount: number, includeRelationships = false): string {
  const lastRow = Math.max(1, rowCount)
  const lastCol = Math.max(1, widths.length)
  const dimension = `A1:${xlsxColumnName(lastCol - 1)}${lastRow}`
  const colsXml = widths.length > 0
    ? '<cols>' + widths.map((width, index) =>
        `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('') + '</cols>'
    : ''
  const freeze = rowCount > 1
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>'
  const worksheetOpen = includeRelationships
    ? '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    : '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    worksheetOpen +
    `<dimension ref="${dimension}"/>` +
    freeze +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    colsXml +
    '<sheetData>'
}

function validateSheetDimensions(rowCount: number, columnCount: number, sheetName: string): void {
  if (rowCount > XLSX_MAX_SHEET_ROWS) {
    throw new Error(`工作表「${sheetName}」有 ${rowCount} 行，超过 Excel 上限 ${XLSX_MAX_SHEET_ROWS} 行`)
  }
  if (columnCount > XLSX_MAX_SHEET_COLUMNS) {
    throw new Error(`工作表「${sheetName}」有 ${columnCount} 列，超过 Excel 上限 ${XLSX_MAX_SHEET_COLUMNS} 列`)
  }
}

function buildWorksheetXml(sheet: XlsxSheet, styles: XlsxStyleTable, extensions: XlsxWorksheetExtensions): string {
  const rows = sheet.rows
  const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0)
  validateSheetDimensions(rows.length, columnCount, sheet.name)
  const widths = resolveColumnWidths(rows, columnCount, sheet.columnWidths)
  const widthFix = widths.length === 0 && columnCount > 0 ? [] : widths

  const dataRows: string[] = []
  for (let r = 0; r < rows.length; r++) {
    dataRows.push(buildRowXml(rows[r]!, r, styles))
  }

  return buildWorksheetPrefix(widthFix, rows.length, extensions.table !== undefined) +
    dataRows.join('') +
    '</sheetData>' +
    buildDataValidationsXml(extensions.validations) +
    buildTablePartsXml(extensions.table) +
    '</worksheet>'
}

function buildContentTypesXml(sheetCount: number, tableCount = 0): string {
  let overrides = ''
  overrides += '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
  overrides += '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
  for (let i = 0; i < sheetCount; i++) {
    overrides += `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
  }
  for (let i = 0; i < tableCount; i++) {
    overrides += `<Override PartName="/xl/tables/table${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>`
  }
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    overrides +
    '</Types>'
}

function buildRootRelsXml(): string {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>'
}

function buildWorkbookXml(names: readonly string[]): string {
  const sheets = names.map((name, index) =>
    `<sheet name="${escapeXmlText(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('')
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${sheets}</sheets>` +
    '</workbook>'
}

function buildWorkbookRelsXml(sheetCount: number): string {
  let rels = ''
  for (let i = 0; i < sheetCount; i++) {
    rels += `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`
  }
  rels += `<Relationship Id="rId${sheetCount + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    rels +
    '</Relationships>'
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

interface Crc32State {
  update(bytes: Uint8Array): void
  digest(): number
}

function createCrc32State(): Crc32State {
  let crc = 0xffffffff
  return {
    update(bytes: Uint8Array): void {
      for (let i = 0; i < bytes.length; i++) {
        crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)
      }
    },
    digest(): number {
      return (crc ^ 0xffffffff) >>> 0
    },
  }
}

export function crc32(bytes: Uint8Array): number {
  const state = createCrc32State()
  state.update(bytes)
  return state.digest()
}

export interface ZipEntryInput {
  name: string
  data: Uint8Array
}

/** 注入式压缩器：返回压缩后的 DEFLATE 原始流（method 8），返回 null 则保持 STORED */
export type ZipCompressor = (data: Uint8Array) => Uint8Array | null

export interface ZipBuildOptions {
  compress?: ZipCompressor
  /** 强制写出 ZIP64 结构（即使当前条目很小；用于测试或需要统一 ZIP64 的调用方） */
  zip64?: boolean
}

const DOS_TIME = 0
// 固定 DOS 1980-01-01 00:00:00，输出可复现
const DOS_DATE = (0 << 9) | (1 << 5) | 1
const ZIP_VERSION_NEEDED = 20
const ZIP_VERSION_ZIP64 = 45
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008
const ZIP_FLAG_UTF8 = 0x0800
const ZIP_SIG_LOCAL = 0x04034b50
const ZIP_SIG_CENTRAL = 0x02014b50
const ZIP_SIG_EOCD = 0x06054b50
const ZIP_SIG_EOCD64 = 0x06064b50
const ZIP_SIG_EOCD64_LOCATOR = 0x07064b50
const ZIP_SIG_DATA_DESCRIPTOR = 0x08074b50
const ZIP64_EXTRA_ID = 0x0001
const ZIP_UINT16_MAX = 0xffff
const ZIP_UINT32_MAX = 0xffffffff

function needsUtf8NameFlag(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) > 0x7f) return true
  }
  return false
}

function writeZipUint64(view: DataView, offset: number, value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`ZIP ${label}超出范围`)
  const big = BigInt(value)
  view.setUint32(offset, Number(big & 0xffffffffn), true)
  view.setUint32(offset + 4, Number(big >> 32n), true)
}

function buildCentralExtraField(params: {
  uncompressedSize: number
  compressedSize: number
  localOffset: number
  sizesZip64: boolean
  offsetZip64: boolean
}): Uint8Array {
  const dataLength = (params.sizesZip64 ? 16 : 0) + (params.offsetZip64 ? 8 : 0)
  if (dataLength === 0) return new Uint8Array(0)
  const extra = new Uint8Array(4 + dataLength)
  const view = new DataView(extra.buffer)
  view.setUint16(0, ZIP64_EXTRA_ID, true)
  view.setUint16(2, dataLength, true)
  let cursor = 4
  if (params.sizesZip64) {
    writeZipUint64(view, cursor, params.uncompressedSize, '未压缩大小')
    writeZipUint64(view, cursor + 8, params.compressedSize, '压缩大小')
    cursor += 16
  }
  if (params.offsetZip64) {
    writeZipUint64(view, cursor, params.localOffset, '本地头偏移')
  }
  return extra
}

function buildLocalZip64Extra(uncompressedSize: number, compressedSize: number): Uint8Array {
  const extra = new Uint8Array(20)
  const view = new DataView(extra.buffer)
  view.setUint16(0, ZIP64_EXTRA_ID, true)
  view.setUint16(2, 16, true)
  writeZipUint64(view, 4, uncompressedSize, '未压缩大小')
  writeZipUint64(view, 12, compressedSize, '压缩大小')
  return extra
}

interface ZipEndRecords {
  eocd: Uint8Array
  zip64: Uint8Array | null
  locator: Uint8Array | null
}

function buildZipEndRecords(params: {
  entryCount: number
  centralSize: number
  centralOffset: number
  forceZip64?: boolean
}): ZipEndRecords {
  const useZip64 = params.forceZip64 === true ||
    params.entryCount >= ZIP_UINT16_MAX ||
    params.centralSize > ZIP_UINT32_MAX ||
    params.centralOffset > ZIP_UINT32_MAX
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, ZIP_SIG_EOCD, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, useZip64 ? ZIP_UINT16_MAX : params.entryCount, true)
  ev.setUint16(10, useZip64 ? ZIP_UINT16_MAX : params.entryCount, true)
  ev.setUint32(12, useZip64 ? ZIP_UINT32_MAX : params.centralSize, true)
  ev.setUint32(16, useZip64 ? ZIP_UINT32_MAX : params.centralOffset, true)
  ev.setUint16(20, 0, true)
  if (!useZip64) return { eocd, zip64: null, locator: null }

  const zip64Offset = params.centralOffset + params.centralSize
  const zip64 = new Uint8Array(56)
  const zv = new DataView(zip64.buffer)
  zv.setUint32(0, ZIP_SIG_EOCD64, true)
  writeZipUint64(zv, 4, 44, 'ZIP64 EOCD 长度')
  zv.setUint16(12, ZIP_VERSION_ZIP64, true)
  zv.setUint16(14, ZIP_VERSION_ZIP64, true)
  zv.setUint32(16, 0, true)
  zv.setUint32(20, 0, true)
  writeZipUint64(zv, 24, params.entryCount, '条目数')
  writeZipUint64(zv, 32, params.entryCount, '总条目数')
  writeZipUint64(zv, 40, params.centralSize, '中央目录大小')
  writeZipUint64(zv, 48, params.centralOffset, '中央目录偏移')

  const locator = new Uint8Array(20)
  const lv = new DataView(locator.buffer)
  lv.setUint32(0, ZIP_SIG_EOCD64_LOCATOR, true)
  lv.setUint32(4, 0, true)
  writeZipUint64(lv, 8, zip64Offset, 'ZIP64 EOCD 偏移')
  lv.setUint32(16, 1, true)
  return { eocd, zip64, locator }
}

/**
 * 生成 ZIP（默认 STORED；提供 options.compress 时对返回非 null 的条目写 DEFLATE method 8）。
 * 文件名按 UTF-8 写入；含非 ASCII 字符时在本地头与中央目录设置 EFS 标志位（bit 11）。
 * 固定时间戳使相同输入产生确定性字节。
 * 支持 ZIP64：条目数 ≥65535、单条目/归档大小或偏移超过 32 位时自动写入 ZIP64 扩展字段与
 * ZIP64 EOCD/locator；普通小归档仍保持现有 32 位结构与 version needed 20。
 * 压缩条目仍写入未压缩数据的 CRC32、各自的压缩/未压缩大小。
 */
export function buildStoredZip(entries: readonly ZipEntryInput[], options: ZipBuildOptions = {}): Uint8Array {
  if (entries.length === 0) throw new Error('ZIP 至少需要一个文件')
  if (!Number.isSafeInteger(entries.length) || entries.length > ZIP_UINT32_MAX) {
    throw new Error('ZIP 文件数量超过上限')
  }
  const forceZip64 = options.zip64 === true
  const encoder = new TextEncoder()
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0
  let usedZip64 = forceZip64

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    if (nameBytes.length > 0xffff) throw new Error('ZIP 文件名过长')
    const uncompressedSize = entry.data.length
    if (!Number.isSafeInteger(uncompressedSize) || uncompressedSize < 0) throw new Error('ZIP 单个文件过大')
    const crc = crc32(entry.data)
    const flags = needsUtf8NameFlag(entry.name) ? ZIP_FLAG_UTF8 : 0

    let method = 0
    let payload = entry.data
    if (options.compress) {
      const compressed = options.compress(entry.data)
      if (compressed !== null) {
        if (!(compressed instanceof Uint8Array)) throw new Error('ZIP 压缩器必须返回 Uint8Array 或 null')
        if (!Number.isSafeInteger(compressed.length) || compressed.length < 0) {
          throw new Error('ZIP 压缩后单个文件过大')
        }
        method = 8
        payload = compressed
      }
    }
    const compressedSize = payload.length
    const localZip64 = forceZip64 || compressedSize > ZIP_UINT32_MAX || uncompressedSize > ZIP_UINT32_MAX
    const sizesZip64 = localZip64
    const offsetZip64 = forceZip64 || offset > ZIP_UINT32_MAX
    const centralZip64 = sizesZip64 || offsetZip64
    usedZip64 = usedZip64 || centralZip64

    const localExtra = localZip64 ? buildLocalZip64Extra(uncompressedSize, compressedSize) : new Uint8Array(0)
    const local = new Uint8Array(30 + nameBytes.length + localExtra.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, ZIP_SIG_LOCAL, true)
    lv.setUint16(4, localZip64 ? ZIP_VERSION_ZIP64 : ZIP_VERSION_NEEDED, true)
    lv.setUint16(6, flags, true)
    lv.setUint16(8, method, true)
    lv.setUint16(10, DOS_TIME, true)
    lv.setUint16(12, DOS_DATE, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, localZip64 ? ZIP_UINT32_MAX : compressedSize, true)
    lv.setUint32(22, localZip64 ? ZIP_UINT32_MAX : uncompressedSize, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, localExtra.length, true)
    local.set(nameBytes, 30)
    if (localExtra.length > 0) local.set(localExtra, 30 + nameBytes.length)
    localParts.push(local, payload)

    const centralExtra = buildCentralExtraField({
      uncompressedSize,
      compressedSize,
      localOffset: offset,
      sizesZip64,
      offsetZip64,
    })
    const central = new Uint8Array(46 + nameBytes.length + centralExtra.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, ZIP_SIG_CENTRAL, true)
    cv.setUint16(4, centralZip64 ? ZIP_VERSION_ZIP64 : ZIP_VERSION_NEEDED, true)
    cv.setUint16(6, centralZip64 ? ZIP_VERSION_ZIP64 : ZIP_VERSION_NEEDED, true)
    cv.setUint16(8, flags, true)
    cv.setUint16(10, method, true)
    cv.setUint16(12, DOS_TIME, true)
    cv.setUint16(14, DOS_DATE, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, sizesZip64 ? ZIP_UINT32_MAX : compressedSize, true)
    cv.setUint32(24, sizesZip64 ? ZIP_UINT32_MAX : uncompressedSize, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, centralExtra.length, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offsetZip64 ? ZIP_UINT32_MAX : offset, true)
    central.set(nameBytes, 46)
    if (centralExtra.length > 0) central.set(centralExtra, 46 + nameBytes.length)
    centralParts.push(central)

    offset += local.length + compressedSize
    if (!Number.isSafeInteger(offset)) throw new Error('ZIP 文件过大（超出范围）')
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  if (!Number.isSafeInteger(centralSize)) throw new Error('ZIP 文件过大（超出范围）')
  const end = buildZipEndRecords({
    entryCount: entries.length,
    centralSize,
    centralOffset: offset,
    forceZip64: usedZip64,
  })
  const endSize = centralSize + (end.zip64?.length ?? 0) + (end.locator?.length ?? 0) + end.eocd.length
  const total = offset + endSize
  if (!Number.isSafeInteger(total)) throw new Error('ZIP 文件过大（超出范围）')
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of localParts) { out.set(part, cursor); cursor += part.length }
  for (const part of centralParts) { out.set(part, cursor); cursor += part.length }
  if (end.zip64) { out.set(end.zip64, cursor); cursor += end.zip64.length }
  if (end.locator) { out.set(end.locator, cursor); cursor += end.locator.length }
  out.set(end.eocd, cursor)
  return out
}

export interface XlsxBuildOptions {
  compress?: ZipCompressor
  /**
   * 可选：显式共享样式表（例如同步构建与流式构建使用相同 xf 编号）。
   * 省略时按单元格内容推导（默认构建与旧版逐字节兼容）。
   */
  styles?: XlsxStyleTable
}

/** 生成一个包含多工作表的 .xlsx 文件内容（同步、一次性在内存中组装） */
export function buildXlsx(sheets: readonly XlsxSheet[], options: XlsxBuildOptions = {}): Uint8Array {
  const names = validateSheetNames(sheets)
  const styles = options.styles ?? createXlsxStyleTable(collectStylePresence(sheets))
  const encoder = new TextEncoder()
  const tablePlan = planWorkbookTables(sheets.map((sheet) => ({
    table: sheet.table,
    header: sheet.rows.length > 0 ? sheet.rows[0] : undefined,
    rowCount: sheet.rows.length,
  })))
  const entries: ZipEntryInput[] = [
    { name: '[Content_Types].xml', data: encoder.encode(buildContentTypesXml(sheets.length, tablePlan.tables.length)) },
    { name: '_rels/.rels', data: encoder.encode(buildRootRelsXml()) },
    { name: 'xl/workbook.xml', data: encoder.encode(buildWorkbookXml(names)) },
    { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(buildWorkbookRelsXml(sheets.length)) },
    { name: 'xl/styles.xml', data: encoder.encode(styles.xml) },
  ]
  sheets.forEach((sheet, index) => {
    const rows = sheet.rows
    const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0)
    const validations = resolveDataValidations(sheet.dataValidations, rows.length, columnCount)
    const table = tablePlan.perSheet[index]
    const extensions: XlsxWorksheetExtensions = {
      ...(table ? { table } : {}),
      validations,
    }
    entries.push({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      data: encoder.encode(buildWorksheetXml(sheet, styles, extensions)),
    })
    if (table) {
      entries.push({
        name: `xl/worksheets/_rels/sheet${index + 1}.xml.rels`,
        data: encoder.encode(buildSheetTableRelsXml(table)),
      })
    }
  })
  for (const table of tablePlan.tables) {
    entries.push({
      name: `xl/tables/table${table.id}.xml`,
      data: encoder.encode(buildTableXml(table)),
    })
  }
  return buildStoredZip(entries, options.compress ? { compress: options.compress } : {})
}

// ---------------------------------------------------------------------------
// 流式构建 API（按行/按块产出，避免在内存中拼装整本工作簿）
// ---------------------------------------------------------------------------

export interface XlsxWorksheetStreamOptions {
  /** 总行数（含表头；空表为 0）。数组输入省略时自动推导，异步输入必须提供 */
  rowCount?: number
  /** 总列数；省略时由 columnWidths 或数组输入推导 */
  columnCount?: number
  columnWidths?: ReadonlyArray<number>
  /** 样式表；默认包含全部语义样式（date/datetime/integer/decimal2） */
  styles?: XlsxStyleTable
  /** 行 XML 累积到约多少字符输出一块（默认 8192） */
  batchChars?: number
  /** 可选：生成本工作表的交互式表格 XML（仅 worksheet 部分，表格编号默认 1） */
  table?: XlsxTableOption
  /** 可选：列表数据验证 */
  dataValidations?: ReadonlyArray<XlsxDataValidation>
}

export type XlsxRowIterable =
  | AsyncIterable<ReadonlyArray<XlsxCellValue>>
  | Iterable<ReadonlyArray<XlsxCellValue>>

interface PreparedStreamSheet {
  rows: XlsxRowIterable
  arrayRows: ReadonlyArray<ReadonlyArray<XlsxCellValue>> | null
  /** 首行（表头）；仅在需要规划表格时提前拉取/读取，否则为 undefined */
  header: ReadonlyArray<XlsxCellValue> | undefined
  rowCount: number | undefined
  columnCount: number | undefined
}

/**
 * 解析流式工作表声明的行列数；需要表头时最多提前拉取首行（不缓存其余行），
 * 并把首行回放给后续逐行序列化，保证内存与总行数无关。
 */
async function prepareStreamSheet(
  rows: XlsxRowIterable,
  options: { rowCount?: number; columnCount?: number; columnWidths?: ReadonlyArray<number> },
  needHeader: boolean,
): Promise<PreparedStreamSheet> {
  const arrayRows = Array.isArray(rows) ? rows as ReadonlyArray<ReadonlyArray<XlsxCellValue>> : null
  let rowCount = options.rowCount
  let columnCount = options.columnCount
  if (arrayRows) {
    if (rowCount === undefined) rowCount = arrayRows.length
    if (columnCount === undefined) {
      let max = 0
      for (const row of arrayRows) max = Math.max(max, row.length)
      columnCount = max
    }
    return {
      rows,
      arrayRows,
      header: arrayRows.length > 0 ? arrayRows[0] : undefined,
      rowCount,
      columnCount,
    }
  }
  if (columnCount === undefined && options.columnWidths && options.columnWidths.length > 0) {
    columnCount = options.columnWidths.length
  }
  if (!needHeader || rowCount === undefined || !Number.isInteger(rowCount) || rowCount < 2) {
    return { rows, arrayRows: null, header: undefined, rowCount, columnCount }
  }
  if (typeof (rows as AsyncIterable<ReadonlyArray<XlsxCellValue>>)[Symbol.asyncIterator] === 'function') {
    const asyncRows = rows as AsyncIterable<ReadonlyArray<XlsxCellValue>>
    const iterator = asyncRows[Symbol.asyncIterator]()
    const first = await iterator.next()
    if (first.done) {
      async function* emptyAsync(): AsyncGenerator<ReadonlyArray<XlsxCellValue>, void, void> { /* 空 */ }
      return { rows: emptyAsync(), arrayRows: null, header: undefined, rowCount, columnCount }
    }
    const firstRow = first.value
    async function* replayAsync(): AsyncGenerator<ReadonlyArray<XlsxCellValue>, void, void> {
      try {
        yield firstRow
        while (true) {
          const next = await iterator.next()
          if (next.done) break
          yield next.value
        }
      } finally {
        if (typeof iterator.return === 'function') await iterator.return()
      }
    }
    return { rows: replayAsync(), arrayRows: null, header: firstRow, rowCount, columnCount }
  }
  const iterableRows = rows as Iterable<ReadonlyArray<XlsxCellValue>>
  const iterator = iterableRows[Symbol.iterator]()
  const first = iterator.next()
  if (first.done) {
    function* emptySync(): Generator<ReadonlyArray<XlsxCellValue>, void, void> { /* 空 */ }
    return { rows: emptySync(), arrayRows: null, header: undefined, rowCount, columnCount }
  }
  const firstRow = first.value
  function* replaySync(): Generator<ReadonlyArray<XlsxCellValue>, void, void> {
    try {
      yield firstRow
      while (true) {
        const next = iterator.next()
        if (next.done) break
        yield next.value
      }
    } finally {
      if (typeof iterator.return === 'function') iterator.return()
    }
  }
  return { rows: replaySync(), arrayRows: null, header: firstRow, rowCount, columnCount }
}

async function* streamWorksheetXmlPrepared(
  prepared: PreparedStreamSheet,
  options: {
    columnWidths?: ReadonlyArray<number>
    styles?: XlsxStyleTable
    batchChars?: number
  },
  extensions: XlsxWorksheetExtensions,
): AsyncGenerator<Uint8Array, void, void> {
  const encoder = new TextEncoder()
  const styles = options.styles ?? createXlsxStyleTable(XLSX_ALL_STYLE_PRESENCE)
  const batchChars = Math.max(512, Math.floor(options.batchChars ?? DEFAULT_STREAM_BATCH_CHARS))

  const rowCount = prepared.rowCount
  const columnCount = prepared.columnCount
  if (rowCount === undefined || !Number.isInteger(rowCount) || rowCount < 0) {
    throw new Error('流式工作表需要提供非负整数 rowCount（异步行迭代器无法预先计数）')
  }
  if (columnCount === undefined || !Number.isInteger(columnCount) || columnCount < 0) {
    throw new Error('流式工作表需要提供 columnCount 或 columnWidths')
  }
  validateSheetDimensions(rowCount, columnCount, '流式工作表')

  const widths = resolveColumnWidths(prepared.arrayRows, columnCount, options.columnWidths)
  yield encoder.encode(buildWorksheetPrefix(widths, rowCount, extensions.table !== undefined))

  let processed = 0
  let buffer = ''
  for await (const row of prepared.rows as XlsxRowIterable) {
    if (processed >= rowCount) {
      throw new Error(`流式工作表实际行数超过声明的 ${rowCount} 行`)
    }
    if (row.length > columnCount) {
      throw new Error(`流式工作表第 ${processed + 1} 行有 ${row.length} 列，超过声明的 ${columnCount} 列`)
    }
    buffer += buildRowXml(row, processed, styles)
    processed += 1
    if (buffer.length >= batchChars) {
      yield encoder.encode(buffer)
      buffer = ''
    }
  }
  if (processed !== rowCount) {
    throw new Error(`流式工作表实际行数 ${processed} 与声明的 ${rowCount} 不一致`)
  }
  buffer += '</sheetData>' + buildDataValidationsXml(extensions.validations) +
    buildTablePartsXml(extensions.table) + '</worksheet>'
  if (buffer.length > 0) yield encoder.encode(buffer)
}

/**
 * 增量生成单个工作表的 worksheet XML 字节块。
 * 不缓存全部行，也不拼装完整 XML 字符串：每行序列化后累计到 batchChars 左右即 yield。
 * 行数/列数需要提前声明（dimension 在流开始处输出）；数组输入可自动推导。
 * 若实际行数/行宽与声明不一致会抛错（此时可能已输出部分块，调用方应丢弃）。
 * 支持可选的交互式表格（仅 worksheet 内的 tableParts）与列表数据验证。
 */
export async function* streamWorksheetXml(
  rows: XlsxRowIterable,
  options: XlsxWorksheetStreamOptions = {},
): AsyncGenerator<Uint8Array, void, void> {
  const wantsTable = options.table !== undefined && options.table !== false
  const prepared = await prepareStreamSheet(rows, options, wantsTable)
  let extensions: XlsxWorksheetExtensions = { validations: [] }
  if (wantsTable || (options.dataValidations !== undefined && options.dataValidations.length > 0)) {
    const tablePlan = planWorkbookTables([{
      table: options.table,
      header: prepared.header,
      rowCount: prepared.rowCount,
    }])
    const table = tablePlan.perSheet[0]
    const validations = resolveDataValidations(
      options.dataValidations,
      prepared.rowCount ?? 0,
      prepared.columnCount ?? 0,
    )
    extensions = {
      ...(table ? { table } : {}),
      validations,
    }
  }
  yield* streamWorksheetXmlPrepared(prepared, {
    ...(options.columnWidths !== undefined ? { columnWidths: options.columnWidths } : {}),
    ...(options.styles !== undefined ? { styles: options.styles } : {}),
    ...(options.batchChars !== undefined ? { batchChars: options.batchChars } : {}),
  }, extensions)
}

export interface ZipStreamEntry {
  name: string
  chunks: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>
  /** 覆盖全局压缩开关；解压/未提供 compressStream 时保持 STORED */
  compress?: boolean
  /** 该条目预计/允许超过 4 GiB，强制使用 ZIP64 本地头、描述符与中央目录字段 */
  zip64?: boolean
}

export interface ZipStreamOptions {
  /** 条目是否使用 DEFLATE（method 8）；默认 false（STORED） */
  compress?: boolean
  /** 异步流式 DEFLATE 压缩器（如 Node createDeflateRaw 适配）；启用 compress 时必须提供 */
  compressStream?: (source: AsyncIterable<Uint8Array>) => AsyncIterable<Uint8Array>
  /** 强制写出 ZIP64 结构（测试或需要统一 ZIP64 的调用方） */
  zip64?: boolean
}

async function* zipStringByteChunks(
  chunks: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>,
  encoder: TextEncoder,
): AsyncGenerator<Uint8Array, void, void> {
  for await (const chunk of chunks) {
    if (typeof chunk === 'string') yield encoder.encode(chunk)
    else if (chunk instanceof Uint8Array) yield chunk
    else throw new Error('ZIP 流式条目块必须是字符串或 Uint8Array')
  }
}

/**
 * 流式 ZIP 写入器：按条目顺序输出分块字节。
 * 条目通过 data descriptor（通用标志位 bit 3）记录 CRC 与大小，因此无需预先缓存整个条目；
 * 本地文件头中大小/CRC 为 0，中央目录与 EOCD 在最后输出。
 * 压缩流由注入的 compressStream 提供（本地文件头 method 8、version needed 20）。
 * 支持 ZIP64：条目数 ≥65535、偏移/大小超过 32 位，或调用方/条目声明 zip64 时写出
 * ZIP64 本地扩展字段、24 字节 data descriptor（64 位大小）与 ZIP64 EOCD/locator；
 * 普通小归档保持现有 32 位结构与确定性输出。
 */
export async function* streamZip(
  entries: readonly ZipStreamEntry[],
  options: ZipStreamOptions = {},
): AsyncGenerator<Uint8Array, void, void> {
  if (entries.length === 0) throw new Error('ZIP 至少需要一个文件')
  if (!Number.isSafeInteger(entries.length) || entries.length > ZIP_UINT32_MAX) {
    throw new Error('ZIP 文件数量超过上限')
  }
  const defaultCompress = options.compress === true
  if (defaultCompress && !options.compressStream) {
    throw new Error('启用流式 ZIP 压缩需要提供 compressStream')
  }
  const forceZip64 = options.zip64 === true
  const encoder = new TextEncoder()
  const centralParts: Uint8Array[] = []
  let offset = 0
  let usedZip64 = forceZip64

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    if (nameBytes.length > 0xffff) throw new Error('ZIP 文件名过长')
    const flags = ZIP_FLAG_DATA_DESCRIPTOR | (needsUtf8NameFlag(entry.name) ? ZIP_FLAG_UTF8 : 0)
    const compress = entry.compress ?? defaultCompress
    if (compress && !options.compressStream) {
      throw new Error('条目启用了压缩但没有提供 compressStream')
    }
    const method = compress ? 8 : 0
    const localOffset = offset
    const entryZip64 = forceZip64 || entry.zip64 === true
    usedZip64 = usedZip64 || entryZip64

    const localExtra = entryZip64 ? buildLocalZip64Extra(0, 0) : new Uint8Array(0)
    const local = new Uint8Array(30 + nameBytes.length + localExtra.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, ZIP_SIG_LOCAL, true)
    lv.setUint16(4, entryZip64 ? ZIP_VERSION_ZIP64 : ZIP_VERSION_NEEDED, true)
    lv.setUint16(6, flags, true)
    lv.setUint16(8, method, true)
    lv.setUint16(10, DOS_TIME, true)
    lv.setUint16(12, DOS_DATE, true)
    lv.setUint32(14, 0, true)
    lv.setUint32(18, entryZip64 ? ZIP_UINT32_MAX : 0, true)
    lv.setUint32(22, entryZip64 ? ZIP_UINT32_MAX : 0, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, localExtra.length, true)
    local.set(nameBytes, 30)
    if (localExtra.length > 0) local.set(localExtra, 30 + nameBytes.length)
    yield local
    offset += local.length

    const crcState = createCrc32State()
    let uncompressedSize = 0
    const raw = zipStringByteChunks(entry.chunks, encoder)
    async function* tapped(): AsyncGenerator<Uint8Array, void, void> {
      for await (const chunk of raw) {
        uncompressedSize += chunk.length
        if (!Number.isSafeInteger(uncompressedSize)) throw new Error('ZIP 单个文件过大')
        if (uncompressedSize > ZIP_UINT32_MAX && !entryZip64) {
          throw new Error('ZIP 单个文件超过 4 GiB，流式条目需声明 zip64')
        }
        crcState.update(chunk)
        yield chunk
      }
    }
    const output: AsyncIterable<Uint8Array> = compress
      ? options.compressStream!(tapped())
      : tapped()
    let compressedSize = 0
    for await (const chunk of output) {
      if (!(chunk instanceof Uint8Array)) throw new Error('ZIP 流式压缩器必须产出 Uint8Array')
      compressedSize += chunk.length
      if (!Number.isSafeInteger(compressedSize)) throw new Error('ZIP 单个文件过大')
      if (compressedSize > ZIP_UINT32_MAX && !entryZip64) {
        throw new Error('ZIP 压缩后单个文件超过 4 GiB，流式条目需声明 zip64')
      }
      offset += chunk.length
      if (!Number.isSafeInteger(offset)) throw new Error('ZIP 文件过大（超出范围）')
      yield chunk
    }
    if (!compress) {
      if (compressedSize !== uncompressedSize) throw new Error('ZIP STORED 条目压缩前后大小不一致')
    }
    const crc = crcState.digest()

    const descriptor = new Uint8Array(entryZip64 ? 24 : 16)
    const dv = new DataView(descriptor.buffer)
    dv.setUint32(0, ZIP_SIG_DATA_DESCRIPTOR, true)
    dv.setUint32(4, crc, true)
    if (entryZip64) {
      writeZipUint64(dv, 8, compressedSize, '压缩大小')
      writeZipUint64(dv, 16, uncompressedSize, '未压缩大小')
    } else {
      dv.setUint32(8, compressedSize, true)
      dv.setUint32(12, uncompressedSize, true)
    }
    yield descriptor
    offset += descriptor.length
    if (!Number.isSafeInteger(offset)) throw new Error('ZIP 文件过大（超出范围）')

    const sizesZip64 = entryZip64 || compressedSize > ZIP_UINT32_MAX || uncompressedSize > ZIP_UINT32_MAX
    const offsetZip64 = entryZip64 || localOffset > ZIP_UINT32_MAX
    const centralZip64 = sizesZip64 || offsetZip64
    usedZip64 = usedZip64 || centralZip64
    const centralExtra = buildCentralExtraField({
      uncompressedSize,
      compressedSize,
      localOffset,
      sizesZip64,
      offsetZip64,
    })
    const central = new Uint8Array(46 + nameBytes.length + centralExtra.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, ZIP_SIG_CENTRAL, true)
    cv.setUint16(4, centralZip64 ? ZIP_VERSION_ZIP64 : ZIP_VERSION_NEEDED, true)
    cv.setUint16(6, centralZip64 ? ZIP_VERSION_ZIP64 : ZIP_VERSION_NEEDED, true)
    cv.setUint16(8, flags, true)
    cv.setUint16(10, method, true)
    cv.setUint16(12, DOS_TIME, true)
    cv.setUint16(14, DOS_DATE, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, sizesZip64 ? ZIP_UINT32_MAX : compressedSize, true)
    cv.setUint32(24, sizesZip64 ? ZIP_UINT32_MAX : uncompressedSize, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, centralExtra.length, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offsetZip64 ? ZIP_UINT32_MAX : localOffset, true)
    central.set(nameBytes, 46)
    if (centralExtra.length > 0) central.set(centralExtra, 46 + nameBytes.length)
    centralParts.push(central)
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  if (!Number.isSafeInteger(centralSize)) throw new Error('ZIP 文件过大（超出范围）')
  const end = buildZipEndRecords({
    entryCount: entries.length,
    centralSize,
    centralOffset: offset,
    forceZip64: usedZip64,
  })
  const tailSize = centralSize + (end.zip64?.length ?? 0) + (end.locator?.length ?? 0) + end.eocd.length
  const tail = new Uint8Array(tailSize)
  let cursor = 0
  for (const part of centralParts) { tail.set(part, cursor); cursor += part.length }
  if (end.zip64) { tail.set(end.zip64, cursor); cursor += end.zip64.length }
  if (end.locator) { tail.set(end.locator, cursor); cursor += end.locator.length }
  tail.set(end.eocd, cursor)
  if (tail.length > 0) yield tail
}

export interface XlsxStreamSheet {
  name: string
  rows: XlsxRowIterable
  rowCount?: number
  columnCount?: number
  columnWidths?: ReadonlyArray<number>
  /** 可选：把工作表写为 Excel 交互式表格并带 AutoFilter（表头不合法/数据为空时自动跳过） */
  table?: XlsxTableOption
  /** 可选：列表数据验证（按输入顺序输出，不合法的条目被确定性跳过） */
  dataValidations?: ReadonlyArray<XlsxDataValidation>
}

export interface XlsxStreamOptions {
  styles?: XlsxStyleTable
  compress?: boolean
  compressStream?: (source: AsyncIterable<Uint8Array>) => AsyncIterable<Uint8Array>
  batchChars?: number
}

/**
 * 流式生成整本 .xlsx：固定 XML 部件立即输出，工作表逐行序列化后交给 streamZip。
 * 不缓存整表 XML；除固定的 workbook/styles 字符串与最多 batchChars 左右的行缓冲外，
 * 内存占用与总行数无关。默认 ZIP 为 STORED + data descriptor，提供 compressStream
 * 且 compress=true 时写 DEFLATE method 8。
 */
export async function* streamXlsx(
  sheets: readonly XlsxStreamSheet[],
  options: XlsxStreamOptions = {},
): AsyncGenerator<Uint8Array, void, void> {
  const names = validateSheetNames(sheets)
  const styles = options.styles ?? createXlsxStyleTable(XLSX_ALL_STYLE_PRESENCE)
  const encoder = new TextEncoder()
  // 仅对启用表格的工作表提前读取首行（表头）用于跨工作簿规划；不会缓冲其余数据行
  const preparedSheets: PreparedStreamSheet[] = []
  for (const sheet of sheets) {
    const wantsTable = sheet.table !== undefined && sheet.table !== false
    preparedSheets.push(await prepareStreamSheet(sheet.rows, {
      ...(sheet.rowCount !== undefined ? { rowCount: sheet.rowCount } : {}),
      ...(sheet.columnCount !== undefined ? { columnCount: sheet.columnCount } : {}),
      ...(sheet.columnWidths !== undefined ? { columnWidths: sheet.columnWidths } : {}),
    }, wantsTable))
  }
  const tablePlan = planWorkbookTables(sheets.map((sheet, index) => {
    const prepared = preparedSheets[index]!
    return {
      table: sheet.table,
      header: prepared.header,
      rowCount: prepared.rowCount,
    }
  }))
  const entries: ZipStreamEntry[] = [
    { name: '[Content_Types].xml', chunks: [encoder.encode(buildContentTypesXml(sheets.length, tablePlan.tables.length))] },
    { name: '_rels/.rels', chunks: [encoder.encode(buildRootRelsXml())] },
    { name: 'xl/workbook.xml', chunks: [encoder.encode(buildWorkbookXml(names))] },
    { name: 'xl/_rels/workbook.xml.rels', chunks: [encoder.encode(buildWorkbookRelsXml(sheets.length))] },
    { name: 'xl/styles.xml', chunks: [encoder.encode(styles.xml)] },
  ]
  sheets.forEach((sheet, index) => {
    const prepared = preparedSheets[index]!
    const table = tablePlan.perSheet[index]
    const validations = resolveDataValidations(
      sheet.dataValidations,
      prepared.rowCount ?? 0,
      prepared.columnCount ?? 0,
    )
    const extensions: XlsxWorksheetExtensions = {
      ...(table ? { table } : {}),
      validations,
    }
    entries.push({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      chunks: streamWorksheetXmlPrepared(prepared, {
        ...(sheet.columnWidths !== undefined ? { columnWidths: sheet.columnWidths } : {}),
        styles,
        ...(options.batchChars !== undefined ? { batchChars: options.batchChars } : {}),
      }, extensions),
    })
    if (table) {
      entries.push({
        name: `xl/worksheets/_rels/sheet${index + 1}.xml.rels`,
        chunks: [encoder.encode(buildSheetTableRelsXml(table))],
      })
    }
  })
  for (const table of tablePlan.tables) {
    entries.push({
      name: `xl/tables/table${table.id}.xml`,
      chunks: [encoder.encode(buildTableXml(table))],
    })
  }
  yield* streamZip(entries, {
    compress: options.compress === true,
    ...(options.compressStream ? { compressStream: options.compressStream } : {}),
  })
}

// ---------------------------------------------------------------------------
// 导出前规模估算（路由/UI 可据此提示行数、大小与上限）
// ---------------------------------------------------------------------------

export interface XlsxEstimateSheetInput {
  name: string
  rows: Iterable<ReadonlyArray<XlsxCellValue>>
  columnWidths?: ReadonlyArray<number>
}

export interface XlsxExportEstimate {
  sheetCount: number
  /** 所有工作表的总行数（含表头） */
  rowCount: number
  /** 所有工作表中最大列数 */
  maxColumns: number
  nonEmptyCellCount: number
  textCharacters: number
  /** 未压缩 XML + ZIP 头等粗略估算（字节） */
  estimatedUncompressedBytes: number
  /** 按 XLSX_ESTIMATED_DEFLATE_RATIO 粗略估算的压缩后大小（字节） */
  estimatedCompressedBytes: number
  /** 面向用户的行数/体积/Excel 上限提示；空数组表示无明显风险 */
  warnings: string[]
}

export interface XlsxEstimateOptions {
  /** 是否预计使用 DEFLATE 压缩（当前仅影响提示文案，估算字段始终给出两种口径） */
  compress?: boolean
}

/**
 * 估算导出规模与提示。会遍历每个工作表行一次（不会修改或缓存行数据），
 * 用于路由预检或 UI「导出前提示」；数值为估算值而非精确文件大小。
 */
export function estimateXlsxExport(
  sheets: Iterable<XlsxEstimateSheetInput>,
  _options: XlsxEstimateOptions = {},
): XlsxExportEstimate {
  void _options
  const encoder = new TextEncoder()
  const warnings: string[] = []
  let sheetCount = 0
  let rowCount = 0
  let maxColumns = 0
  let nonEmptyCellCount = 0
  let textCharacters = 0
  let estimatedUncompressedBytes = 4096

  for (const sheet of sheets) {
    sheetCount += 1
    let sheetRows = 0
    let sheetColumns = 0
    let sheetBytes = 640
    for (const row of sheet.rows) {
      sheetRows += 1
      rowCount += 1
      sheetColumns = Math.max(sheetColumns, row.length)
      sheetBytes += 46
      for (const value of row) {
        const cell = normalizeCell(value)
        if (cell.kind === 'empty') continue
        nonEmptyCellCount += 1
        if (cell.kind === 'text') {
          textCharacters += cell.text.length
          sheetBytes += 48 + encoder.encode(escapeXmlText(cell.text)).length
        } else if (cell.kind === 'date') {
          sheetBytes += 72
        } else if (cell.kind === 'number') {
          sheetBytes += 56
        } else {
          sheetBytes += 48
        }
      }
    }
    maxColumns = Math.max(maxColumns, sheetColumns)
    estimatedUncompressedBytes += sheetBytes
    if (sheetRows > XLSX_MAX_SHEET_ROWS) {
      warnings.push(`工作表「${sheet.name}」有 ${sheetRows} 行，超过 Excel 上限 ${XLSX_MAX_SHEET_ROWS} 行`)
    }
    if (sheetColumns > XLSX_MAX_SHEET_COLUMNS) {
      warnings.push(`工作表「${sheet.name}」有 ${sheetColumns} 列，超过 Excel 上限 ${XLSX_MAX_SHEET_COLUMNS} 列`)
    }
  }

  if (rowCount >= XLSX_PREFLIGHT_WARN_ROWS) {
    warnings.push(`导出约 ${rowCount} 行，生成与下载可能需要较长时间`)
  }
  if (nonEmptyCellCount >= XLSX_PREFLIGHT_WARN_CELLS) {
    warnings.push(`导出约 ${nonEmptyCellCount} 个非空单元格，文件可能较大`)
  }
  if (estimatedUncompressedBytes >= XLSX_PREFLIGHT_WARN_BYTES) {
    const mb = (estimatedUncompressedBytes / (1024 * 1024)).toFixed(1)
    warnings.push(`预计工作簿约 ${mb} MB，建议分批导出`)
  }

  const estimatedCompressedBytes = Math.max(512, Math.round(estimatedUncompressedBytes * XLSX_ESTIMATED_DEFLATE_RATIO))
  return {
    sheetCount,
    rowCount,
    maxColumns,
    nonEmptyCellCount,
    textCharacters,
    estimatedUncompressedBytes,
    estimatedCompressedBytes,
    warnings,
  }
}

/** 数组式工作表的估算便捷入口 */
export function estimateXlsx(
  sheets: readonly XlsxSheet[],
  options: XlsxEstimateOptions = {},
): XlsxExportEstimate {
  return estimateXlsxExport(sheets, options)
}

/** 从 .xlsx 文件名中安全移除非法字符（用于 Content-Disposition 与客户端下载） */
export function sanitizeXlsxFilename(raw: string, fallback = 'export.xlsx'): string {
  const cleaned = truncateUtf16(raw
    .replace(/[\/:*?"<>|\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^[-.\s]+/, '')
    .replace(/[-.\s]+$/, ''), 80)
  if (!cleaned) return fallback
  return cleaned.toLowerCase().endsWith('.xlsx') ? cleaned : `${cleaned}.xlsx`
}
