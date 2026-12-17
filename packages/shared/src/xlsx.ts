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
 * 这里只使用 ZIP 的 STORED（不压缩）方式，避免引入第三方依赖或压缩库差异；
 * 对选课 / 收集表这种数 MB 以内的导出足够，且服务端与测试都能稳定解析。
 * 字符串统一走 inlineStr，并转义 XML；数字写为数值单元格，便于后续在 Excel 里统计。
 */

export type XlsxCellValue = string | number | boolean | null | undefined

export interface XlsxSheet {
  name: string
  rows: ReadonlyArray<ReadonlyArray<XlsxCellValue>>
  /** 可选：按列指定显示宽度（字符数）；省略时按内容自动估算 */
  columnWidths?: ReadonlyArray<number>
}

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
export const XLSX_MAX_CELL_TEXT_LENGTH = 32767
const MAX_SHEET_NAME_LENGTH = 31
const MAX_COLUMN_WIDTH = 60
const MIN_COLUMN_WIDTH = 8

function escapeXmlText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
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

function normalizeCell(value: XlsxCellValue): { kind: 'empty' | 'number' | 'boolean' | 'text'; text: string } {
  if (value === null || value === undefined) return { kind: 'empty', text: '' }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return { kind: 'number', text: String(value) }
    return { kind: 'text', text: '' }
  }
  if (typeof value === 'boolean') return { kind: 'boolean', text: value ? '1' : '0' }
  const cleaned = truncateUtf16(value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, ''), XLSX_MAX_CELL_TEXT_LENGTH)
  return { kind: 'text', text: cleaned }
}

function displayWidth(text: string): number {
  let width = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    width += code > 0x2e7f ? 2 : 1
  }
  return width
}

function buildStylesXml(): string {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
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
    '<cellXfs count="2">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>'
}

function buildWorksheetXml(sheet: XlsxSheet): string {
  const rows = sheet.rows
  const columnCount = rows.reduce((max, row) => Math.max(max, row.length), 0)
  const lastRow = Math.max(1, rows.length)
  const lastCol = Math.max(1, columnCount)
  const dimension = `A1:${xlsxColumnName(lastCol - 1)}${lastRow}`

  const widths: number[] = []
  for (let col = 0; col < columnCount; col++) {
    const explicit = sheet.columnWidths?.[col]
    if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
      widths.push(Math.min(MAX_COLUMN_WIDTH * 2, Math.max(MIN_COLUMN_WIDTH, explicit)))
      continue
    }
    let max = 0
    for (const row of rows) {
      const cell = normalizeCell(row[col])
      if (cell.kind === 'empty') continue
      max = Math.max(max, displayWidth(cell.text))
    }
    widths.push(Math.min(MAX_COLUMN_WIDTH, Math.max(MIN_COLUMN_WIDTH, max + 2)))
  }

  const colsXml = widths.length > 0
    ? '<cols>' + widths.map((width, index) =>
        `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`).join('') + '</cols>'
    : ''

  const dataRows: string[] = []
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!
    const cells: string[] = []
    for (let c = 0; c < row.length; c++) {
      const cell = normalizeCell(row[c])
      if (cell.kind === 'empty') continue
      const ref = `${xlsxColumnName(c)}${r + 1}`
      const style = r === 0 ? ' s="1"' : ''
      if (cell.kind === 'number') {
        cells.push(`<c r="${ref}"${style}><v>${cell.text}</v></c>`)
      } else if (cell.kind === 'boolean') {
        cells.push(`<c r="${ref}"${style} t="b"><v>${cell.text}</v></c>`)
      } else {
        cells.push(`<c r="${ref}"${style} t="inlineStr"><is><t xml:space="preserve">${escapeXmlText(cell.text)}</t></is></c>`)
      }
    }
    dataRows.push(`<row r="${r + 1}">${cells.join('')}</row>`)
  }

  const freeze = rows.length > 1
    ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
    : '<sheetViews><sheetView workbookViewId="0"/></sheetViews>'

  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="${dimension}"/>` +
    freeze +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    colsXml +
    `<sheetData>${dataRows.join('')}</sheetData>` +
    '</worksheet>'
}

function buildContentTypesXml(sheetCount: number): string {
  let overrides = ''
  overrides += '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
  overrides += '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
  for (let i = 0; i < sheetCount; i++) {
    overrides += `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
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

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

interface ZipEntryInput {
  name: string
  data: Uint8Array
}

/** 生成 ZIP（STORED，不压缩）；文件名必须为 ASCII，Excel 内部路径均满足 */
export function buildStoredZip(entries: readonly ZipEntryInput[]): Uint8Array {
  if (entries.length === 0) throw new Error('ZIP 至少需要一个文件')
  if (entries.length > 65535) throw new Error('ZIP 文件数量超过上限')
  const encoder = new TextEncoder()
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0
  // 固定时间戳，输出可复现，便于测试与缓存比较（DOS 1980-01-01 00:00:00）
  const dosTime = 0
  const dosDate = (0 << 9) | (1 << 5) | 1

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    if (nameBytes.length > 0xffff) throw new Error('ZIP 文件名过长')
    if (entry.data.length > 0xffffffff) throw new Error('ZIP 单个文件过大')
    const crc = crc32(entry.data)

    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0, true)
    lv.setUint16(8, 0, true)
    lv.setUint16(10, dosTime, true)
    lv.setUint16(12, dosDate, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, entry.data.length, true)
    lv.setUint32(22, entry.data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lv.setUint16(28, 0, true)
    local.set(nameBytes, 30)
    localParts.push(local, entry.data)

    const central = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0, true)
    cv.setUint16(10, 0, true)
    cv.setUint16(12, dosTime, true)
    cv.setUint16(14, dosDate, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, entry.data.length, true)
    cv.setUint32(24, entry.data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, 0, true)
    cv.setUint16(32, 0, true)
    cv.setUint16(34, 0, true)
    cv.setUint16(36, 0, true)
    cv.setUint32(38, 0, true)
    cv.setUint32(42, offset, true)
    central.set(nameBytes, 46)
    centralParts.push(central)

    offset += local.length + entry.data.length
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, offset, true)
  ev.setUint16(20, 0, true)

  const total = offset + centralSize + eocd.length
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of localParts) { out.set(part, cursor); cursor += part.length }
  for (const part of centralParts) { out.set(part, cursor); cursor += part.length }
  out.set(eocd, cursor)
  return out
}

/** 生成一个包含多工作表的 .xlsx 文件内容 */
export function buildXlsx(sheets: readonly XlsxSheet[]): Uint8Array {
  if (!Array.isArray(sheets) || sheets.length === 0) throw new Error('至少需要一个工作表')
  if (sheets.length > 255) throw new Error('工作表数量超过上限')
  const seen = new Set<string>()
  const names = sheets.map((sheet, index) => {
    const name = normalizeSheetName(sheet.name, index)
    const key = name.toLowerCase()
    if (seen.has(key)) throw new Error(`工作表名称重复：${name}`)
    seen.add(key)
    return name
  })

  const encoder = new TextEncoder()
  const entries: ZipEntryInput[] = [
    { name: '[Content_Types].xml', data: encoder.encode(buildContentTypesXml(sheets.length)) },
    { name: '_rels/.rels', data: encoder.encode(buildRootRelsXml()) },
    { name: 'xl/workbook.xml', data: encoder.encode(buildWorkbookXml(names)) },
    { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(buildWorkbookRelsXml(sheets.length)) },
    { name: 'xl/styles.xml', data: encoder.encode(buildStylesXml()) },
  ]
  sheets.forEach((sheet, index) => {
    entries.push({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      data: encoder.encode(buildWorksheetXml(sheet)),
    })
  })
  return buildStoredZip(entries)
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
