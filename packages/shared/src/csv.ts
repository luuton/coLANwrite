/**
 * 零依赖、公式安全的 CSV 生成器（与 .xlsx 导出相互独立，绝不把 CSV 当成 xlsx）。
 *
 * 约定：
 * - RFC 4180 风格转义：字段含逗号、双引号、CR 或 LF 时用双引号包裹，内部双引号写成两个；
 *   行结束符固定为 CRLF（`\r\n`），包括最后一行。
 * - 默认在文件开头写入 UTF-8 BOM（U+FEFF），便于 Excel/WPS 正确识别中文；可通过 `bom: false` 关闭。
 * - 数值（number 类型）原样输出，例如 -3 保持 -3；布尔输出 true/false；null/undefined 输出空字段。
 * - 公式注入防护：仅针对文本（string）单元格，若首个非空格字符是 `=`、`+`、`-`、`@`、
 *   Tab、CR 或 LF（包括前面带 ASCII 空格的情况），则在整个文本前加一个单引号 `'`，
 *   让表格软件按文本处理而不是当作公式执行。数字类型不受影响。
 *   注意这是纵深防御：不同表格软件（Excel/WPS/LibreOffice/在线表格）对前导空白、制表符、
 *   全角字符等的解释并不完全一致，且导入其他系统时仍应校验来源；这里不修改原始数据内容，
 *   只改变导出文件中的文本表示。
 * - 流式 API（csvChunks）按行累积到阈值后产出 UTF-8 字节块，不要求一次性拼出完整大文件。
 * - 同步 buildCsv/buildCsvBytes 适合测试或小数据量；相同输入与流式输出逐字节一致。
 */

export const CSV_MIME = 'text/csv; charset=utf-8'

export type CsvCellValue = string | number | boolean | null | undefined
export type CsvRow = ReadonlyArray<CsvCellValue>
export type CsvRowIterable = Iterable<CsvRow> | AsyncIterable<CsvRow>

export interface CsvOptions {
  /** 是否写入 UTF-8 BOM（U+FEFF）；默认 true，传 false 关闭 */
  bom?: boolean
  /** 流式分块阈值（按 UTF-16 字符数估算，默认 8192，最小 512） */
  batchChars?: number
}

const UTF8_BOM = String.fromCharCode(0xfeff)
const DEFAULT_STREAM_BATCH_CHARS = 8192
const MIN_STREAM_BATCH_CHARS = 512
const FORMULA_TRIGGER_CHARS = new Set(['=', '+', '-', '@', '\t', '\r', '\n'])

function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value
  if (max <= 0) return ''
  let end = max
  const last = value.charCodeAt(end - 1)
  if (last >= 0xD800 && last <= 0xDBFF) end -= 1
  return value.slice(0, end)
}

/**
 * 文本公式注入防护：返回需要在表格软件中按文本处理的字符串。
 * 只在确实命中时添加单引号前缀，普通中文、学号、编号等保持原样。
 */
export function neutralizeCsvFormula(value: string): string {
  let index = 0
  while (index < value.length && value[index] === ' ') index += 1
  if (index >= value.length) return value
  const first = value.charAt(index)
  if (FORMULA_TRIGGER_CHARS.has(first)) return `'${value}`
  return value
}

/** 把单个单元格值序列化为 RFC 4180 字段（不含分隔符与行结束符） */
export function escapeCsvField(value: CsvCellValue): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  const safe = neutralizeCsvFormula(value)
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`
  }
  return safe
}

/** 把一行单元格序列化为一行 CSV（含结尾 CRLF） */
export function formatCsvRow(row: CsvRow): string {
  const fields: string[] = []
  for (let index = 0; index < row.length; index++) {
    fields.push(escapeCsvField(row[index]))
  }
  return `${fields.join(',')}\r\n`
}

/**
 * 同步构建完整 CSV 文本（含可选 BOM）。仅建议用于测试或小数据量；
 * 大数据量请使用 csvChunks 流式输出。
 */
export function buildCsv(rows: Iterable<CsvRow>, options: CsvOptions = {}): string {
  const parts: string[] = []
  if (options.bom !== false) parts.push(UTF8_BOM)
  for (const row of rows) parts.push(formatCsvRow(row))
  return parts.join('')
}

/** 同步构建 UTF-8 CSV 字节（与 csvChunks 输出逐字节一致） */
export function buildCsvBytes(rows: Iterable<CsvRow>, options: CsvOptions = {}): Uint8Array {
  return new TextEncoder().encode(buildCsv(rows, options))
}

/**
 * 流式生成 CSV UTF-8 字节块：逐行序列化，累积到约 batchChars 后 yield 一块。
 * 默认首块包含 UTF-8 BOM；空输入且启用 BOM 时仍会产出仅含 BOM 的一块。
 */
export async function* csvChunks(
  rows: CsvRowIterable,
  options: CsvOptions = {},
): AsyncGenerator<Uint8Array, void, void> {
  const encoder = new TextEncoder()
  const batchChars = Math.max(MIN_STREAM_BATCH_CHARS, Math.floor(options.batchChars ?? DEFAULT_STREAM_BATCH_CHARS))
  let buffer = options.bom === false ? '' : UTF8_BOM
  for await (const row of rows as CsvRowIterable) {
    buffer += formatCsvRow(row)
    if (buffer.length >= batchChars) {
      yield encoder.encode(buffer)
      buffer = ''
    }
  }
  if (buffer.length > 0) yield encoder.encode(buffer)
}

/**
 * 从 .csv 文件名中安全移除非法字符（用于 Content-Disposition 与客户端下载）。
 * 保留已有的 .csv 扩展名；没有则补上。
 */
export function sanitizeCsvFilename(raw: string, fallback = 'export.csv'): string {
  const cleaned = truncateUtf16(raw
    .replace(/[\\/:*?"<>|\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^[-.\s]+/, '')
    .replace(/[-.\s]+$/, ''), 80)
  if (!cleaned) return fallback
  return cleaned.toLowerCase().endsWith('.csv') ? cleaned : `${cleaned}.csv`
}
