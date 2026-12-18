/**
 * 选课课程批量导入（CSV / Excel）的纯解析与校验模块。
 *
 * 设计约定：
 * - 文件只在当前浏览器本地解析，不上传服务器；解析与校验不执行任何脚本或公式。
 * - CSV 支持 UTF-8 BOM、CRLF/LF/CR 行尾、RFC 4180 引号字段（含逗号、换行与双引号转义）；
 *   `.xlsx` 复用电子表格模块的安全预检与本地解析（仅读取第一个工作表）。
 * - 表头第一行必须包含 课程编号/id、课程标题/title、容量/capacity 三列（支持中文别名）；
 *   未知列、重复列、缺失列、空列名都会给出明确中文错误。
 * - 逐行校验并收集所有错误（不因首个错误中断），空白行跳过；重复课程编号、已存在课程、
 *   超出系统课程数量上限都会报告，且只要存在任何错误就应阻止导入。
 * - 课程编号、标题与容量沿用 @colanwrite/shared/enroll 的现有校验函数与常量。
 */

import {
  MAX_COURSES, MAX_COURSE_CAPACITY, MAX_ENROLL_TITLE_LENGTH,
  isValidCapacity, isValidCourseId, normalizeEnrollTitle,
  type EnrollCourseSeed,
} from '@colanwrite/shared/enroll'
import { loadXlsxWorkbook, MAX_XLSX_IMPORT_BYTES } from '../Sheet/xlsxIo.ts'

/** CSV 导入文件大小上限：1 MB（课程数量上限 100，正常课表远小于此值） */
export const MAX_COURSE_CSV_BYTES = 1 * 1024 * 1024
/** Excel 导入文件大小上限：沿用电子表格模块的 5 MB */
export const MAX_COURSE_XLSX_BYTES = MAX_XLSX_IMPORT_BYTES

export type CourseImportField = 'id' | 'title' | 'capacity'

export interface CourseImportError {
  /** 源文件行号（表头也是 1 起始行号）；0 表示文件级/整表级错误 */
  row: number
  /** 出错的字段；整行或文件级错误时省略 */
  field?: CourseImportField
  message: string
}

export interface CourseImportResult {
  /** 校验通过、可直接传给 addEnrollCourse 的课程（已去除首尾空白并规范化） */
  courses: EnrollCourseSeed[]
  /** 与 courses 一一对应的源文件行号，用于部分失败时精确报告行号 */
  courseRows: number[]
  /** 逐行错误或文件级错误；非空时不得开始导入 */
  errors: CourseImportError[]
  /** 非空数据行数量（不含表头与空白行，含校验失败与超限行） */
  rawRowCount: number
}

export interface CourseImportOptions {
  /** 当前选课系统已有课程编号，用于检测重复 */
  existingCourseIds?: Iterable<string>
  /** 当前选课系统已有课程数量；省略时取 existingCourseIds 的去重数量 */
  existingCourseCount?: number
  /** 导入后课程总数上限；省略为 MAX_COURSES，最多不超过 MAX_COURSES */
  maxCourses?: number
}

const FIELD_ORDER: readonly CourseImportField[] = ['id', 'title', 'capacity']
const FIELD_LABELS: Record<CourseImportField, string> = {
  id: '课程编号',
  title: '课程标题',
  capacity: '容量',
}
/** 归一化后的表头别名（去空白、转小写） */
const FIELD_ALIASES: Record<CourseImportField, readonly string[]> = {
  id: ['课程编号', '课程id', 'id'],
  title: ['课程标题', '课程名称', 'title'],
  capacity: ['容量', 'capacity'],
}
/** 展示用别名（帮助文案与缺失列提示） */
const FIELD_ALIAS_DISPLAY: Record<CourseImportField, string> = {
  id: '课程编号、课程ID、id',
  title: '课程标题、课程名称、title',
  capacity: '容量、capacity',
}

const ALIAS_TO_FIELD = new Map<string, CourseImportField>()
for (const field of FIELD_ORDER) {
  for (const alias of FIELD_ALIASES[field]) ALIAS_TO_FIELD.set(alias, field)
}

const UTF8_ENCODER = new TextEncoder()
const EMPTY_RESULT = (errors: CourseImportError[], rawRowCount = 0): CourseImportResult => ({
  courses: [],
  courseRows: [],
  errors,
  rawRowCount,
})

function normalizeHeaderName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, '')
}

function previewValue(value: string, maxLength = 40): string {
  const singleLine = value.replace(/[\u0000-\u001F\u007F]+/g, ' ')
  return singleLine.length <= maxLength ? singleLine : `${singleLine.slice(0, maxLength)}…`
}

function cellText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return ''
}

function asRow(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? (value as readonly unknown[]) : []
}

function isBlankRow(row: readonly unknown[]): boolean {
  for (const cell of row) {
    if (cellText(cell).trim() !== '') return false
  }
  return true
}

function countNonBlankRows(rows: readonly (readonly unknown[])[], start: number): number {
  let count = 0
  for (let i = start; i < rows.length; i++) {
    if (!isBlankRow(asRow(rows[i]))) count += 1
  }
  return count
}

/** 严格解析容量：只接受纯十进制非负整数文本，避免 Number('')/Infinity/科学计数法/小数误差 */
function parseCapacity(raw: string): number | null {
  if (!/^[0-9]+$/.test(raw)) return null
  const value = Number(raw)
  return isValidCapacity(value) ? value : null
}

/**
 * 把 CSV 文本解析为二维字符串数组（RFC 4180 风格，宽容处理畸形引号，不抛异常）。
 * 自动去除开头 UTF-8 BOM；支持 CRLF、LF 与单独 CR 行尾；保留空白行（由上层跳过）。
 */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = []
  if (typeof text !== 'string' || text.length === 0) return rows
  const start = text.charCodeAt(0) === 0xFEFF ? 1 : 0
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let atFieldStart = true
  let hasPendingRow = false
  let i = start

  const endField = (): void => {
    row.push(field)
    field = ''
    atFieldStart = true
  }
  const endRow = (): void => {
    endField()
    rows.push(row)
    row = []
  }

  while (i < text.length) {
    const ch = text[i]!
    hasPendingRow = true
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i += 1
        continue
      }
      field += ch
      i += 1
      continue
    }
    if (ch === '"' && atFieldStart) {
      inQuotes = true
      atFieldStart = false
      i += 1
      continue
    }
    if (ch === ',') {
      endField()
      i += 1
      continue
    }
    if (ch === '\r' || ch === '\n') {
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1
      endRow()
      hasPendingRow = false
      continue
    }
    field += ch
    atFieldStart = false
    i += 1
  }

  // 收尾：最后一行没有行尾符时仍保留（包括仅含空引号字段的 `""`）；以行尾符结束时不会产生多余空行
  if (hasPendingRow) endRow()
  return rows
}

function resolveLimits(options: CourseImportOptions): {
  existingIds: Set<string>
  existingCount: number
  maxCourses: number
  availableSlots: number
} {
  const existingIds = new Set<string>()
  if (options.existingCourseIds) {
    for (const id of options.existingCourseIds) {
      if (typeof id === 'string') existingIds.add(id)
    }
  }
  const rawMax = options.maxCourses
  const maxCourses = typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax >= 0
    ? Math.min(rawMax, MAX_COURSES)
    : MAX_COURSES
  const rawExisting = options.existingCourseCount
  const existingCount = typeof rawExisting === 'number' && Number.isFinite(rawExisting) && rawExisting >= 0
    ? Math.floor(rawExisting)
    : existingIds.size
  return {
    existingIds,
    existingCount,
    maxCourses,
    availableSlots: Math.max(0, maxCourses - existingCount),
  }
}

/**
 * 从二维行数据（CSV 解析结果或 .xlsx 第一个工作表）构建导入结果。
 * 行号按数组下标 + 1 计算；表头之前或数据之间的空白行会被跳过但不影响后续行号。
 */
export function parseCourseRows(
  rawRows: readonly (readonly unknown[])[],
  options: CourseImportOptions = {},
): CourseImportResult {
  const rows: readonly (readonly unknown[])[] = Array.isArray(rawRows) ? rawRows : []
  const limits = resolveLimits(options)

  let headerIndex = -1
  for (let i = 0; i < rows.length; i++) {
    if (!isBlankRow(asRow(rows[i]))) {
      headerIndex = i
      break
    }
  }
  if (headerIndex < 0) {
    return EMPTY_RESULT([{
      row: 0,
      message: '缺少表头行：请在首行填写 课程编号、课程标题、容量',
    }])
  }

  const headerRow = asRow(rows[headerIndex])
  const headerRowNumber = headerIndex + 1
  const rawRowCount = countNonBlankRows(rows, headerIndex + 1)

  let lastHeaderCol = headerRow.length - 1
  while (lastHeaderCol >= 0 && cellText(headerRow[lastHeaderCol]).trim() === '') lastHeaderCol -= 1
  if (lastHeaderCol < 0) {
    return EMPTY_RESULT([{
      row: headerRowNumber,
      message: '表头行为空，请填写 课程编号、课程标题、容量',
    }], rawRowCount)
  }

  const columns: Partial<Record<CourseImportField, number>> = {}
  const headerErrors: CourseImportError[] = []
  for (let col = 0; col <= lastHeaderCol; col++) {
    const rawName = cellText(headerRow[col]).trim()
    if (!rawName) {
      headerErrors.push({
        row: headerRowNumber,
        message: `表头第 ${col + 1} 列为空，请填写课程编号、课程标题或容量`,
      })
      continue
    }
    const field = ALIAS_TO_FIELD.get(normalizeHeaderName(rawName))
    if (!field) {
      headerErrors.push({
        row: headerRowNumber,
        message: `无法识别的表头列「${previewValue(rawName)}」，仅支持：${FIELD_ALIAS_DISPLAY.id}、${FIELD_ALIAS_DISPLAY.title}、${FIELD_ALIAS_DISPLAY.capacity}`,
      })
      continue
    }
    const existingCol = columns[field]
    if (existingCol !== undefined) {
      headerErrors.push({
        row: headerRowNumber,
        message: `表头中「${FIELD_LABELS[field]}」列重复（第 ${existingCol + 1} 列与第 ${col + 1} 列）`,
      })
      continue
    }
    columns[field] = col
  }
  for (const field of FIELD_ORDER) {
    if (columns[field] === undefined) {
      headerErrors.push({
        row: headerRowNumber,
        message: `缺少必需表头列「${FIELD_LABELS[field]}」（可用列名：${FIELD_ALIAS_DISPLAY[field]}）`,
      })
    }
  }
  if (headerErrors.length > 0) return EMPTY_RESULT(headerErrors, rawRowCount)

  const idCol = columns.id!
  const titleCol = columns.title!
  const capacityCol = columns.capacity!
  const headerWidth = lastHeaderCol + 1

  const courses: EnrollCourseSeed[] = []
  const courseRows: number[] = []
  const errors: CourseImportError[] = []
  const seenIds = new Map<string, number>()
  let dataRowCount = 0
  let overflowCount = 0
  let firstOverflowRow: number | null = null

  for (let i = headerIndex + 1; i < rows.length; i++) {
    const row = asRow(rows[i])
    if (isBlankRow(row)) continue
    dataRowCount += 1
    const rowNumber = i + 1

    if (dataRowCount > limits.availableSlots) {
      if (firstOverflowRow === null) firstOverflowRow = rowNumber
      overflowCount += 1
      continue
    }

    const rowErrors: CourseImportError[] = []
    const rawId = cellText(row[idCol]).trim()
    const rawTitle = cellText(row[titleCol]).trim()
    const rawCapacity = cellText(row[capacityCol]).trim()

    for (let col = headerWidth; col < row.length; col++) {
      if (cellText(row[col]).trim() !== '') {
        rowErrors.push({
          row: rowNumber,
          message: `该行在表头之外还有内容（第 ${col + 1} 列），请检查列数或删除多余列`,
        })
        break
      }
    }

    let idValid = false
    if (!rawId) {
      rowErrors.push({ row: rowNumber, field: 'id', message: '缺少课程编号' })
    } else if (!isValidCourseId(rawId)) {
      rowErrors.push({
        row: rowNumber,
        field: 'id',
        message: `课程编号「${previewValue(rawId)}」格式不正确：需以小写字母或数字开头，只含小写字母、数字、_、-，最长 32 位`,
      })
    } else {
      idValid = true
      const firstRow = seenIds.get(rawId)
      if (firstRow !== undefined) {
        rowErrors.push({
          row: rowNumber,
          field: 'id',
          message: `课程编号「${rawId}」在文件中重复（首次出现在第 ${firstRow} 行）`,
        })
      } else {
        seenIds.set(rawId, rowNumber)
      }
      if (limits.existingIds.has(rawId)) {
        rowErrors.push({
          row: rowNumber,
          field: 'id',
          message: `课程编号「${rawId}」已存在于当前选课系统`,
        })
      }
    }

    const normalizedTitle = normalizeEnrollTitle(rawTitle)
    if (!rawTitle) {
      rowErrors.push({ row: rowNumber, field: 'title', message: '缺少课程标题' })
    } else if (normalizedTitle === null) {
      rowErrors.push({
        row: rowNumber,
        field: 'title',
        message: `课程标题最多 ${MAX_ENROLL_TITLE_LENGTH} 个字符（当前 ${rawTitle.length} 个）`,
      })
    }

    let capacity: number | null = null
    if (!rawCapacity) {
      rowErrors.push({ row: rowNumber, field: 'capacity', message: '缺少容量' })
    } else {
      capacity = parseCapacity(rawCapacity)
      if (capacity === null) {
        rowErrors.push({
          row: rowNumber,
          field: 'capacity',
          message: `容量「${previewValue(rawCapacity)}」需为 1-${MAX_COURSE_CAPACITY} 的整数`,
        })
      }
    }

    if (rowErrors.length === 0 && idValid && normalizedTitle !== null && capacity !== null) {
      courses.push({ id: rawId, title: normalizedTitle, capacity })
      courseRows.push(rowNumber)
    } else {
      errors.push(...rowErrors)
    }
  }

  if (dataRowCount === 0) {
    errors.push({ row: 0, message: '文件中没有可导入的课程数据行' })
  }
  if (overflowCount > 0) {
    const message = limits.availableSlots === 0
      ? `当前选课系统已有 ${limits.existingCount} 门课程，达到上限 ${limits.maxCourses} 门，无法再导入（文件共有 ${dataRowCount} 行数据）`
      : `最多还可导入 ${limits.availableSlots} 门课程（当前已有 ${limits.existingCount} 门，上限 ${limits.maxCourses} 门），文件共有 ${dataRowCount} 行数据，超出 ${overflowCount} 行`
    errors.push({ row: firstOverflowRow ?? 0, message })
  }

  return { courses, courseRows, errors, rawRowCount: dataRowCount }
}

/**
 * 解析 CSV 文本。先检查 UTF-8 字节数上限（防止超大输入），再沿用与 .xlsx 相同的表头/行校验。
 * 超出上限时返回 row=0 的文件级错误而不是抛出异常。
 */
export function parseCourseCsv(text: string, options: CourseImportOptions = {}): CourseImportResult {
  if (typeof text !== 'string') {
    return EMPTY_RESULT([{ row: 0, message: 'CSV 文件内容格式不正确' }])
  }
  const withoutBom = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
  if (
    withoutBom.length > MAX_COURSE_CSV_BYTES ||
    UTF8_ENCODER.encode(withoutBom).byteLength > MAX_COURSE_CSV_BYTES
  ) {
    return EMPTY_RESULT([{
      row: 0,
      message: 'CSV 文件超过 1 MB 上限，请拆分后再导入',
    }])
  }
  return parseCourseRows(parseCsvRows(withoutBom), options)
}

/**
 * 读取用户在本机选择的 CSV 或 .xlsx 文件并解析为课程导入结果。
 * 文件类型、大小与工作簿安全预检不通过时抛出带中文说明的 Error；
 * 行级校验问题则通过返回值的 errors 报告。
 */
export async function readCourseImportFile(
  file: File,
  options: CourseImportOptions = {},
): Promise<CourseImportResult> {
  if (!file || typeof file.name !== 'string') throw new Error('未选择有效的导入文件')
  const lower = file.name.trim().toLowerCase()

  if (lower.endsWith('.csv')) {
    if (!Number.isFinite(file.size) || file.size <= 0) throw new Error('文件为空，无法导入')
    if (file.size > MAX_COURSE_CSV_BYTES) throw new Error('CSV 文件超过 1 MB 上限，请拆分后再导入')
    let text: string
    try {
      text = await file.text()
    } catch {
      throw new Error('读取 CSV 文件失败，请确认文件为 UTF-8 编码且未损坏')
    }
    return parseCourseCsv(text, options)
  }

  if (lower.endsWith('.xlsx')) {
    if (!Number.isFinite(file.size) || file.size <= 0) throw new Error('文件为空，无法导入')
    if (file.size > MAX_COURSE_XLSX_BYTES) throw new Error('文件超过 5 MB 上限，请压缩或拆分后再导入')
    const sheets = await loadXlsxWorkbook(file)
    const first = sheets[0]
    if (!first || first.rows.length === 0) throw new Error('第一个工作表中没有可导入的数据')
    return parseCourseRows(first.rows, options)
  }

  if (lower.endsWith('.xls')) {
    throw new Error('暂不支持旧版 .xls，请在 Excel/WPS 中另存为 .xlsx 或 .csv 后再导入')
  }
  if (lower.endsWith('.xlsm')) {
    throw new Error('暂不支持 .xlsm 文件，仅支持 .csv 或 .xlsx，请在 Excel/WPS 中另存为 .xlsx 或 .csv 后再导入')
  }
  throw new Error('仅支持 .csv 或 .xlsx 文件，请在 Excel/WPS 中另存为对应格式后再导入')
}
