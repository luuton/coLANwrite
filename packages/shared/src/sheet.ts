import * as Y from 'yjs'

/**
 * 电子表格共享数据模型与纯工具函数（客户端 Sheet UI 与 xlsx 导入/导出复用）。
 *
 * Yjs 结构（不把 Y.Doc JSON 化后整体写回）：
 *   doc
 *     └─ Y.Array('sheets')
 *          └─ Y.Map  (id: string, name: string, colCount: number, rows: Y.Array<Y.Map>)
 *               └─ rows 的每一项是行 Y.Map，key 为列序号字符串（'0'、'1'…），
 *                  value 为 SheetEntry，空单元格直接不存 key。
 *
 * 取舍说明：
 * - 行用 Y.Array，行内用 Y.Map：改一个单元格只写该行 Y.Map 的一个 key，
 *   不会重写整张表；并发改不同行/同一行不同列自然合并。
 * - 列用 sheet 上的 colCount 计数，插入/删除列需要平移各行 Y.Map 的列 key。
 *   这类结构操作是 O(行数) 的局部写入，且 Y.Map 的 key 赋值在 CRDT 上仍会收敛。
 * - 新输入的公式用 { formula: '=…' } 保存，计算结果不入文档。旧版和导入的等号文本仍为普通字符串。
 * - 每列的下拉验证规则独立保存在工作表的 list:<列序号> 键上。
 */

export type SheetCell = string | number | boolean | null
export type SheetGrid = SheetCell[][]
export type SheetEntry = SheetCell | { formula: string }
export interface SheetListRule {
  /** 行号从 0 开始，区间两端都包含。 */
  start: number
  end: number
  options: string[]
}

export const SHEET_ARRAY_KEY = 'sheets'
export const SHEET_DEFAULT_ROWS = 200
export const SHEET_DEFAULT_COLS = 26
export const SHEET_MAX_SHEETS = 20
export const SHEET_MAX_ROWS = 2000
export const SHEET_MAX_COLS = 100
export const SHEET_MAX_CELLS = 20000
export const SHEET_MAX_CELL_TEXT_LENGTH = 32767
export const SHEET_MAX_NAME_LENGTH = 31

export interface SheetInfo {
  id: string
  name: string
  rowCount: number
  colCount: number
}

export interface SheetImportInput {
  /** 工作表名；非法字符会被清洗，重名自动加序号 */
  name?: unknown
  /** 二维原始数据（边长会按上限校验并归一化单元格） */
  rows: ReadonlyArray<ReadonlyArray<unknown>>
}

const SHEET_KEY_ID = 'id'
const SHEET_KEY_NAME = 'name'
const SHEET_KEY_COL_COUNT = 'colCount'
const SHEET_KEY_ROWS = 'rows'
const DEFAULT_SHEET_NAME = 'Sheet'
const DEFAULT_FIRST_SHEET_NAME = 'Sheet1'

type SheetRowMap = Y.Map<SheetEntry>
const INVALID_CELL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g
const ILLEGAL_SHEET_NAME_RE = /[\\/?*\[\]:]/g

/** 截断到最多 max 个 UTF-16 码元，但不拆开代理对 */
function truncateUtf16(value: string, max: number): string {
  if (value.length <= max) return value
  if (max <= 0) return ''
  let end = max
  const code = value.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return value.slice(0, end)
}

/**
 * 单元格归一化（纯函数）：
 * - null/undefined 及其他对象/函数/symbol 等一律转 null
 * - number 必须是有限数，否则转 null
 * - string 去掉 XML 不允许的控制字符并截断到 32767
 * - 以 '=' 开头的字符串按普通字符串保留，不做公式求值
 */
export function normalizeSheetCell(value: unknown): SheetCell {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    return truncateUtf16(value.replace(INVALID_CELL_CHARS_RE, ''), SHEET_MAX_CELL_TEXT_LENGTH)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return value === 0 ? 0 : value
  }
  if (typeof value === 'boolean') return value
  return null
}

/** 运行时判断是否已是合法 SheetCell */
export function isSheetCell(value: unknown): value is SheetCell {
  return value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
}

/** 清洗工作表名（纯函数）：去控制字符/Excel 非法字符/首尾单引号，截断 31，空名回退 */
export function sanitizeSheetName(raw: unknown, fallback: unknown = DEFAULT_SHEET_NAME): string {
  const clean = (text: string): string => {
    const withoutInvalid = text.replace(CONTROL_CHARS_RE, '').replace(ILLEGAL_SHEET_NAME_RE, '')
    return withoutInvalid.trim().replace(/^'+/, '').replace(/'+$/, '').trim()
  }

  let cleaned = clean(typeof raw === 'string' ? raw : '')
  if (cleaned.length > SHEET_MAX_NAME_LENGTH) cleaned = truncateUtf16(cleaned, SHEET_MAX_NAME_LENGTH)
  // 截断后再次去掉边缘单引号/空白，防止截断位置留下非法边缘字符
  cleaned = cleaned.replace(/^'+/, '').replace(/'+$/, '').trim()
  if (cleaned) return cleaned

  const fallbackCleaned = clean(typeof fallback === 'string' ? fallback : '')
  const fallbackTruncated = truncateUtf16(fallbackCleaned, SHEET_MAX_NAME_LENGTH)
  return fallbackTruncated || DEFAULT_SHEET_NAME
}

/** 在已有名称集合（大小写不敏感）下生成唯一工作表名；重名自动追加 " (2)"、" (3)"… */
export function uniqueSheetName(
  rawName: unknown,
  existingNames: Iterable<string>,
  fallback: unknown = DEFAULT_SHEET_NAME
): string {
  const base = sanitizeSheetName(rawName, fallback)
  const taken = new Set<string>()
  for (const name of existingNames) {
    if (typeof name === 'string') taken.add(name.trim().toLowerCase())
  }
  if (!taken.has(base.toLowerCase())) return base

  for (let n = 2; n < 100000; n++) {
    const suffix = ` (${n})`
    const maxBase = SHEET_MAX_NAME_LENGTH - suffix.length
    if (maxBase < 1) continue
    const candidate = truncateUtf16(base, maxBase).trimEnd() + suffix
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  // 极端情况下（几乎不可能）退化为截断后的基础名
  return truncateUtf16(base, SHEET_MAX_NAME_LENGTH)
}

/** 列索引（0 起）转 Excel 列字母：0→A、25→Z、26→AA */
export function sheetColumnName(index: number): string {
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

/** Excel 列字母转列索引（0 起）：A→0、AA→26；大小写不敏感 */
export function sheetColumnIndex(name: string): number {
  const upper = name.trim().toUpperCase()
  if (!/^[A-Z]+$/.test(upper)) throw new Error('列名不合法')
  let index = 0
  for (const ch of upper) {
    index = index * 26 + (ch.charCodeAt(0) - 64)
  }
  return index - 1
}

/** 生成一个稳定的工作表唯一 id */
export function createSheetId(): string {
  const cryptoApi = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return `s-${cryptoApi.randomUUID()}`
  }
  const random = Math.random().toString(36).slice(2)
  return `s-${Date.now().toString(36)}-${random}`
}

function allocateSheetId(usedIds: Set<string>): string {
  for (let i = 0; i < 16; i++) {
    const id = createSheetId()
    if (!usedIds.has(id)) {
      usedIds.add(id)
      return id
    }
  }
  let fallback = ''
  do {
    fallback = `s-fallback-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  } while (usedIds.has(fallback))
  usedIds.add(fallback)
  return fallback
}

/** 获取文档中的工作表 Y.Array（key 固定为 'sheets'） */
export function getSheetsArray(doc: Y.Doc): Y.Array<Y.Map<unknown>> {
  return doc.getArray<Y.Map<unknown>>(SHEET_ARRAY_KEY)
}

function getRowsArray(sheet: Y.Map<unknown>): Y.Array<SheetRowMap> | null {
  const rows = sheet.get(SHEET_KEY_ROWS)
  if (!(rows instanceof Y.Array)) return null
  return rows as Y.Array<SheetRowMap>
}

function requireRowsArray(sheet: Y.Map<unknown>): Y.Array<SheetRowMap> {
  const rows = getRowsArray(sheet)
  if (!rows) throw new Error('工作表行结构损坏')
  return rows
}

function getSheetColCount(sheet: Y.Map<unknown>): number {
  const raw = sheet.get(SHEET_KEY_COL_COUNT)
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return raw
  return SHEET_DEFAULT_COLS
}

function sheetInfoFromMap(sheet: Y.Map<unknown>): SheetInfo | null {
  const id = sheet.get(SHEET_KEY_ID)
  if (typeof id !== 'string' || !id) return null
  const name = sheet.get(SHEET_KEY_NAME)
  const rows = getRowsArray(sheet)
  return {
    id,
    name: typeof name === 'string' ? name : DEFAULT_SHEET_NAME,
    rowCount: rows ? rows.length : 0,
    colCount: getSheetColCount(sheet),
  }
}

function findSheetIndex(sheets: Y.Array<Y.Map<unknown>>, sheetId: string): number {
  for (let i = 0; i < sheets.length; i++) {
    const item = sheets.get(i)
    if (item instanceof Y.Map && item.get(SHEET_KEY_ID) === sheetId) return i
  }
  return -1
}

/** 按 id 取单个工作表 Y.Map；找不到返回 null */
export function getSheetMap(doc: Y.Doc, sheetId: string): Y.Map<unknown> | null {
  if (typeof sheetId !== 'string' || !sheetId) return null
  const sheets = getSheetsArray(doc)
  for (let i = 0; i < sheets.length; i++) {
    const item = sheets.get(i)
    if (item instanceof Y.Map && item.get(SHEET_KEY_ID) === sheetId) return item
  }
  return null
}

function requireSheetMap(doc: Y.Doc, sheetId: string): Y.Map<unknown> {
  const map = getSheetMap(doc, sheetId)
  if (!map) throw new Error('工作表不存在')
  return map
}

/** 列出全部工作表信息（按 Y.Array 中的顺序，跳过结构不合法的项） */
export function listSheets(doc: Y.Doc): SheetInfo[] {
  const sheets = getSheetsArray(doc)
  const out: SheetInfo[] = []
  for (let i = 0; i < sheets.length; i++) {
    const item = sheets.get(i)
    if (!(item instanceof Y.Map)) continue
    const info = sheetInfoFromMap(item)
    if (info) out.push(info)
  }
  return out
}

/** 获取单个工作表信息（id、name、行/列数）；不存在返回 null */
export function getSheetInfo(doc: Y.Doc, sheetId: string): SheetInfo | null {
  const sheet = getSheetMap(doc, sheetId)
  return sheet ? sheetInfoFromMap(sheet) : null
}

function parseColKey(key: string): number | null {
  if (!/^(0|[1-9]\d*)$/.test(key)) return null
  const value = Number(key)
  return Number.isSafeInteger(value) ? value : null
}

function normalizeEntry(value: unknown): SheetEntry {
  if (value && typeof value === 'object' && 'formula' in value &&
      typeof value.formula === 'string' && value.formula.startsWith('=')) {
    return { formula: normalizeSheetCell(value.formula) as string }
  }
  return normalizeSheetCell(value)
}

function cellSource(value: SheetEntry): SheetCell {
  return value && typeof value === 'object' ? value.formula : value
}

/** 读取单元格；越界、非法坐标或工作表不存在均返回 null */
export function readCell(doc: Y.Doc, sheetId: string, row: number, col: number): SheetCell {
  if (!Number.isInteger(row) || row < 0 || !Number.isInteger(col) || col < 0) return null
  if (row >= SHEET_MAX_ROWS || col >= SHEET_MAX_COLS) return null
  const sheet = getSheetMap(doc, sheetId)
  if (!sheet) return null
  if (col >= getSheetColCount(sheet)) return null
  const rows = getRowsArray(sheet)
  if (!rows || row >= rows.length) return null
  const rowMap = rows.get(row)
  if (!(rowMap instanceof Y.Map)) return null
  return cellSource(normalizeEntry(rowMap.get(String(col))))
}

/** 读取完整逻辑 grid（rowCount × colCount），空白位置补 null；工作表不存在返回 [] */
export function readSheetEntries(doc: Y.Doc, sheetId: string): SheetEntry[][] {
  const sheet = getSheetMap(doc, sheetId)
  if (!sheet) return []
  const rows = getRowsArray(sheet)
  if (!rows) return []
  const colCount = getSheetColCount(sheet)
  const rowCount = rows.length
  const grid: SheetEntry[][] = []
  for (let r = 0; r < rowCount; r++) {
    const cells = new Array<SheetEntry>(colCount).fill(null)
    const rowMap = rows.get(r)
    if (rowMap instanceof Y.Map) {
      rowMap.forEach((value, key) => {
        const col = parseColKey(key)
        if (col === null || col >= colCount) return
        const cell = normalizeEntry(value)
        if (cell !== null) cells[col] = cell
      })
    }
    grid.push(cells)
  }
  return grid
}

/** 兼容旧的标量读取 API，公式给出原始表达式。 */
export function readSheetGrid(doc: Y.Doc, sheetId: string): SheetGrid {
  return readSheetEntries(doc, sheetId).map(row => row.map(cellSource))
}

/** 读取二维快照：只保留到最后一个非空行/列（全空返回 []），适合展示与导出 */
export function readSheetSnapshot(doc: Y.Doc, sheetId: string): SheetGrid {
  return trimSheetGrid(readSheetGrid(doc, sheetId))
}

export function trimSheetGrid(grid: SheetGrid): SheetGrid {
  let lastRow = -1
  let lastCol = -1
  for (let r = 0; r < grid.length; r++) {
    const row = grid[r]!
    for (let c = 0; c < row.length; c++) {
      if (row[c] !== null) {
        if (r > lastRow) lastRow = r
        if (c > lastCol) lastCol = c
      }
    }
  }
  if (lastRow < 0) return []
  const out: SheetGrid = []
  for (let r = 0; r <= lastRow; r++) out.push(grid[r]!.slice(0, lastCol + 1))
  return out
}

/** 统计整个工作簿的非空单元格数量（存储中只要存在 key 即视为非空） */
export function countNonEmptyCells(doc: Y.Doc): number {
  const sheets = getSheetsArray(doc)
  let count = 0
  for (let s = 0; s < sheets.length; s++) {
    const sheet = sheets.get(s)
    if (!(sheet instanceof Y.Map)) continue
    const rows = getRowsArray(sheet)
    if (!rows) continue
    for (let r = 0; r < rows.length; r++) {
      const rowMap = rows.get(r)
      if (!(rowMap instanceof Y.Map)) continue
      rowMap.forEach((value) => {
        if (value !== null && value !== undefined) count += 1
      })
    }
  }
  return count
}

function createSheetMap(
  id: string,
  name: string,
  rowCount: number,
  colCount: number
): Y.Map<unknown> {
  const rowMaps: SheetRowMap[] = []
  for (let r = 0; r < rowCount; r++) rowMaps.push(new Y.Map<SheetEntry>())
  const rows = new Y.Array<SheetRowMap>()
  rows.push(rowMaps)

  const sheet = new Y.Map<unknown>()
  sheet.set(SHEET_KEY_ID, id)
  sheet.set(SHEET_KEY_NAME, name)
  sheet.set(SHEET_KEY_COL_COUNT, colCount)
  sheet.set(SHEET_KEY_ROWS, rows)
  return sheet
}

function assertRowIndex(row: number): void {
  if (!Number.isInteger(row) || row < 0) throw new Error('行索引不合法')
  if (row >= SHEET_MAX_ROWS) throw new Error(`行索引超出上限（最多 ${SHEET_MAX_ROWS} 行）`)
}

function assertColIndex(col: number): void {
  if (!Number.isInteger(col) || col < 0) throw new Error('列索引不合法')
  if (col >= SHEET_MAX_COLS) throw new Error(`列索引超出上限（最多 ${SHEET_MAX_COLS} 列）`)
}

function checkedRule(input: SheetListRule, rowCount: number): SheetListRule {
  const { start, end, options } = input
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end >= rowCount || end < start) {
    throw new Error(`起止行需在 1 到 ${rowCount} 之间，结束行不能早于起始行`)
  }
  if (!Array.isArray(options) || !options.length || options.length > 128 ||
      options.some(s => typeof s !== 'string' || s.length > 255 || !s.trim() ||
        /[,\u0000-\u001f\ufffe\uffff]/.test(s))) {
    throw new Error('请每行填写一个选项，不能包含英文逗号或控制字符')
  }
  const values = [...new Set(options.map(s => s.trim()))]
  if (values.join(',').replace(/"/g, '""').length > 255) {
    throw new Error('选项及分隔符总长不能超过 255 个字符')
  }
  return { start, end, options: values }
}

function readRules(sheet: Y.Map<unknown>): Map<number, SheetListRule> {
  const result = new Map<number, SheetListRule>()
  const rows = requireRowsArray(sheet)
  sheet.forEach((raw, key) => {
    if (!key.startsWith('list:')) return
    const col = parseColKey(key.slice(5))
    if (col === null || col >= getSheetColCount(sheet)) return
    try {
      result.set(col, checkedRule(raw as SheetListRule, rows.length))
    } catch { /* 忽略格式错误的远端规则，保持工作表可读 */ }
  })
  return result
}

export function readSheetRules(doc: Y.Doc, sheetId: string): Map<number, SheetListRule> {
  return readRules(requireSheetMap(doc, sheetId))
}

export function listOptions(rule: SheetListRule | undefined, row: number): string[] | undefined {
  return rule && row >= rule.start && row <= rule.end ? rule.options : undefined
}

function validateEntry(value: SheetEntry, rule: SheetListRule | undefined, row: number, col: number): void {
  const options = listOptions(rule, row)
  if (!options || value === null || value === '') return
  const text = typeof value === 'boolean' ? String(value).toUpperCase() : String(value)
  if (typeof value === 'object' || !options.includes(text)) {
    throw new Error(`${sheetColumnName(col)}${row + 1} 的内容不在下拉列表中，请选择已有选项或清空单元格`)
  }
}

/** 每列一个连续区间，先检查已有数据。传 null 只删除验证规则。 */
export function setSheetRule(doc: Y.Doc, sheetId: string, col: number, input: SheetListRule | null): void {
  const sheet = requireSheetMap(doc, sheetId)
  assertColIndex(col)
  if (col >= getSheetColCount(sheet)) throw new Error('该列不存在')
  const key = `list:${col}`
  if (input === null) {
    sheet.delete(key)
    return
  }
  const rows = requireRowsArray(sheet)
  const rule = checkedRule(input, rows.length)
  for (let r = rule.start; r <= rule.end; r++) {
    validateEntry(normalizeEntry(rows.get(r)?.get(String(col))), rule, r, col)
  }
  sheet.set(key, rule)
}

/** 单格和粘贴共用预检。Yjs 事务异常不会撤销已执行的操作，必须先验证完整区域。 */
export function writeSheetRange(
  doc: Y.Doc, sheetId: string, row: number, col: number, input: SheetEntry[][],
): void {
  const sheet = requireSheetMap(doc, sheetId)
  const rows = requireRowsArray(sheet)
  assertRowIndex(row)
  assertColIndex(col)
  if (!input.length) return
  assertRowIndex(row + input.length - 1)
  const rules = readRules(sheet)
  let delta = 0
  let width = 0
  const entries = input.map((line, r) => {
    if (line.length) assertColIndex(col + line.length - 1)
    width = Math.max(width, line.length)
    const current = rows.get(row + r)
    if (row + r < rows.length && !(current instanceof Y.Map)) throw new Error('工作表行结构损坏')
    return line.map((raw, c) => {
      const value = normalizeEntry(raw)
      validateEntry(value, rules.get(col + c), row + r, col + c)
      const old = current?.get(String(col + c))
      delta += Number(value !== null) - Number(old != null)
      return value
    })
  })
  if (!width) return
  if (delta > 0 && countNonEmptyCells(doc) + delta > SHEET_MAX_CELLS) {
    throw new Error(`工作簿非空单元格数量不能超过 ${SHEET_MAX_CELLS} 个`)
  }
  doc.transact(() => {
    ensureSheetSize(doc, sheetId, row + entries.length, col + width)
    entries.forEach((line, r) => {
      const target = rows.get(row + r)
      line.forEach((value, c) => {
        const key = String(col + c)
        if (value === null) target.delete(key)
        else if (target.get(key) !== value) target.set(key, value)
      })
    })
  })
}

/** 标量写入始终按字面值保存，等号开头的字符串也不自动升级为公式。 */
export function setCell(
  doc: Y.Doc, sheetId: string, row: number, col: number, value: unknown,
): SheetCell {
  const normalized = normalizeSheetCell(value)
  writeSheetRange(doc, sheetId, row, col, [[normalized]])
  return normalized
}

/** 确保工作表至少有 rowCount 行、colCount 列（只扩展，不缩小；受上限约束） */
export function ensureSheetSize(
  doc: Y.Doc,
  sheetId: string,
  rowCount: number,
  colCount: number
): SheetInfo {
  if (!Number.isInteger(rowCount) || rowCount < 0 || rowCount > SHEET_MAX_ROWS) {
    throw new Error(`行数需在 0 到 ${SHEET_MAX_ROWS} 之间`)
  }
  if (!Number.isInteger(colCount) || colCount < 0 || colCount > SHEET_MAX_COLS) {
    throw new Error(`列数需在 0 到 ${SHEET_MAX_COLS} 之间`)
  }
  return doc.transact(() => {
    const sheet = requireSheetMap(doc, sheetId)
    const rows = requireRowsArray(sheet)
    if (rowCount > rows.length) {
      const newRows: SheetRowMap[] = []
      for (let r = rows.length; r < rowCount; r++) newRows.push(new Y.Map<SheetEntry>())
      rows.push(newRows)
    }
    if (colCount > getSheetColCount(sheet)) sheet.set(SHEET_KEY_COL_COUNT, colCount)
    return sheetInfoFromMap(sheet)!
  })
}

function ensureDefaultSheetInternal(doc: Y.Doc, name: unknown): SheetInfo {
  const existing = listSheets(doc)
  const first = existing[0]
  if (first) return first

  const sheets = getSheetsArray(doc)
  if (sheets.length >= SHEET_MAX_SHEETS) {
    throw new Error(`工作表数量不能超过 ${SHEET_MAX_SHEETS} 个`)
  }
  const finalName = uniqueSheetName(name, existing.map((s) => s.name), DEFAULT_FIRST_SHEET_NAME)
  const id = allocateSheetId(new Set(existing.map((s) => s.id)))
  const sheet = createSheetMap(id, finalName, SHEET_DEFAULT_ROWS, SHEET_DEFAULT_COLS)
  sheets.push([sheet])
  return { id, name: finalName, rowCount: SHEET_DEFAULT_ROWS, colCount: SHEET_DEFAULT_COLS }
}

/** 确保工作簿至少有一个默认工作表；已有工作表时返回第一个 */
export function ensureDefaultSheet(doc: Y.Doc, name: unknown = DEFAULT_FIRST_SHEET_NAME): SheetInfo {
  return doc.transact(() => ensureDefaultSheetInternal(doc, name))
}

/** 创建空工作簿（若文档为空则建立默认 200×26 工作表；已有工作表则保持不动） */
export function createEmptyWorkbook(doc: Y.Doc, sheetName: unknown = DEFAULT_FIRST_SHEET_NAME): SheetInfo {
  return ensureDefaultSheet(doc, sheetName)
}

/** 新增工作表（默认 200×26，名称清洗并自动去重，超过 20 个抛中文错误） */
export function addSheet(doc: Y.Doc, name?: unknown): SheetInfo {
  return doc.transact(() => {
    const existing = listSheets(doc)
    if (existing.length >= SHEET_MAX_SHEETS) {
      throw new Error(`工作表数量不能超过 ${SHEET_MAX_SHEETS} 个`)
    }
    const finalName = uniqueSheetName(name, existing.map((s) => s.name), DEFAULT_SHEET_NAME)
    const id = allocateSheetId(new Set(existing.map((s) => s.id)))
    const sheet = createSheetMap(id, finalName, SHEET_DEFAULT_ROWS, SHEET_DEFAULT_COLS)
    getSheetsArray(doc).push([sheet])
    return { id, name: finalName, rowCount: SHEET_DEFAULT_ROWS, colCount: SHEET_DEFAULT_COLS }
  })
}

/** 重命名工作表（名称清洗与去重；工作表不存在抛中文错误） */
export function renameSheet(doc: Y.Doc, sheetId: string, name: unknown): SheetInfo {
  return doc.transact(() => {
    const sheet = requireSheetMap(doc, sheetId)
    const otherNames = listSheets(doc).filter((s) => s.id !== sheetId).map((s) => s.name)
    const finalName = uniqueSheetName(name, otherNames, DEFAULT_SHEET_NAME)
    sheet.set(SHEET_KEY_NAME, finalName)
    return sheetInfoFromMap(sheet)!
  })
}

/** 删除工作表；至少保留一个工作表，不存在或删最后一个时抛中文错误 */
export function deleteSheet(doc: Y.Doc, sheetId: string): void {
  doc.transact(() => {
    const sheets = getSheetsArray(doc)
    if (sheets.length <= 1) throw new Error('至少保留一个工作表')
    const index = findSheetIndex(sheets, sheetId)
    if (index < 0) throw new Error('工作表不存在')
    sheets.delete(index, 1)
  })
}

/** 插入/删除行列后移动引用和验证范围。返回 null 表示整个区间被删掉。 */
function shiftRange(start: number, end: number, at: number, delta: number): [number, number] | null {
  if (end < at) return [start, end]
  if (delta > 0) return [start < at ? start : start + delta, end + delta]
  const first = start < at ? start : Math.max(at, start + delta)
  const last = Math.max(at - 1, end + delta)
  return first <= last ? [first, last] : null
}

function shiftReferences(sheet: Y.Map<unknown>, axis: 'row' | 'col', at: number, delta: number): void {
  const rows = requireRowsArray(sheet)
  const rules = readRules(sheet)
  if (axis === 'col') {
    for (const col of rules.keys()) if (col >= at) sheet.delete(`list:${col}`)
  }
  for (const [col, rule] of rules) {
    if (axis === 'col') {
      if (col < at) continue
      const moved = shiftRange(col, col, at, delta)
      if (moved) sheet.set(`list:${moved[0]}`, rule)
    } else if (rule.end >= at) {
      const moved = shiftRange(rule.start, rule.end, at, delta)
      if (moved) sheet.set(`list:${col}`, { ...rule, start: moved[0], end: moved[1] })
      else sheet.delete(`list:${col}`)
    }
  }

  // 只匹配独立 A1 地址，避免把科学计数法或普通等号文本当作引用。
  const address = /\b([a-z]{1,3})([1-9]\d{0,3})(?:\s*:\s*([a-z]{1,3})([1-9]\d{0,3}))?\b/gi
  for (const row of rows) {
    row.forEach((cell, key) => {
      if (!cell || typeof cell !== 'object' || typeof cell.formula !== 'string') return
      const formula = cell.formula.replace(address, (old, a: string, b: string, c?: string, d?: string) => {
        const first = axis === 'row' ? Number(b) - 1 : sheetColumnIndex(a)
        const last = axis === 'row' ? Number(d ?? b) - 1 : sheetColumnIndex(c ?? a)
        if (Math.max(first, last) < at) return old
        const moved = shiftRange(Math.min(first, last), Math.max(first, last), at, delta)
        if (!moved || moved[1] >= (axis === 'row' ? SHEET_MAX_ROWS : SHEET_MAX_COLS)) return '#REF!'
        if (first > last) moved.reverse()
        const ref = axis === 'row' ? a + (moved[0] + 1) : sheetColumnName(moved[0]) + b
        if (!c || !d) return ref
        return ref + ':' + (axis === 'row' ? c + (moved[1] + 1) : sheetColumnName(moved[1]) + d)
      })
      if (formula !== cell.formula) row.set(key, { formula })
    })
  }
}

function insertRowsInternal(sheet: Y.Map<unknown>, at: number, count: number): SheetInfo {
  const rows = requireRowsArray(sheet)
  if (!Number.isInteger(at) || at < 0 || at > rows.length) throw new Error('插入行位置不合法')
  if (!Number.isInteger(count) || count <= 0) throw new Error('插入行数必须为正整数')
  if (rows.length + count > SHEET_MAX_ROWS) throw new Error(`行数不能超过 ${SHEET_MAX_ROWS}`)

  const newRows: SheetRowMap[] = []
  for (let i = 0; i < count; i++) newRows.push(new Y.Map<SheetEntry>())
  if (at < rows.length) shiftReferences(sheet, 'row', at, count)
  rows.insert(at, newRows)
  return sheetInfoFromMap(sheet)!
}

/** 在指定行位置前插入 count 个空行（at 可为 rowCount 表示末尾追加） */
export function insertRows(doc: Y.Doc, sheetId: string, at: number, count = 1): SheetInfo {
  return doc.transact(() => insertRowsInternal(requireSheetMap(doc, sheetId), at, count))
}

/** 在末尾追加 count 个空行 */
export function appendRows(doc: Y.Doc, sheetId: string, count = 1): SheetInfo {
  return doc.transact(() => {
    const sheet = requireSheetMap(doc, sheetId)
    const rows = requireRowsArray(sheet)
    return insertRowsInternal(sheet, rows.length, count)
  })
}

/** 从 at 起删除 count 行；范围非法或会删光最后一行时抛中文错误 */
export function deleteRows(doc: Y.Doc, sheetId: string, at: number, count = 1): SheetInfo {
  return doc.transact(() => {
    const sheet = requireSheetMap(doc, sheetId)
    const rows = requireRowsArray(sheet)
    if (!Number.isInteger(at) || at < 0 || at >= rows.length) throw new Error('删除行位置不合法')
    if (!Number.isInteger(count) || count <= 0) throw new Error('删除行数必须为正整数')
    if (at + count > rows.length) throw new Error('删除行范围超出当前行数')
    if (rows.length - count < 1) throw new Error('至少保留一行')
    shiftReferences(sheet, 'row', at, -count)
    rows.delete(at, count)
    return sheetInfoFromMap(sheet)!
  })
}

function shiftColumnsRight(rowMap: SheetRowMap, at: number, count: number): void {
  const moving: Array<{ from: number; value: SheetEntry }> = []
  rowMap.forEach((value, key) => {
    const index = parseColKey(key)
    if (index === null || index < at) return
    moving.push({ from: index, value })
  })
  if (moving.length === 0) return
  for (const item of moving) rowMap.delete(String(item.from))
  for (const item of moving) rowMap.set(String(item.from + count), item.value)
}

function shiftColumnsLeft(rowMap: SheetRowMap, at: number, count: number): void {
  const entries: Array<{ index: number; value: SheetEntry }> = []
  rowMap.forEach((value, key) => {
    const index = parseColKey(key)
    if (index !== null) entries.push({ index, value })
  })
  if (entries.length === 0) return

  const toRemove: number[] = []
  const toMove: Array<{ to: number; value: SheetEntry }> = []
  for (const entry of entries) {
    if (entry.index >= at && entry.index < at + count) {
      toRemove.push(entry.index)
    } else if (entry.index >= at + count) {
      toRemove.push(entry.index)
      toMove.push({ to: entry.index - count, value: entry.value })
    }
  }
  for (const index of toRemove) rowMap.delete(String(index))
  for (const item of toMove) rowMap.set(String(item.to), item.value)
}

function insertColumnsInternal(sheet: Y.Map<unknown>, at: number, count: number): SheetInfo {
  const rows = requireRowsArray(sheet)
  const currentCols = getSheetColCount(sheet)
  if (!Number.isInteger(at) || at < 0 || at > currentCols) throw new Error('插入列位置不合法')
  if (!Number.isInteger(count) || count <= 0) throw new Error('插入列数必须为正整数')
  if (currentCols + count > SHEET_MAX_COLS) throw new Error(`列数不能超过 ${SHEET_MAX_COLS}`)

  if (at < currentCols) shiftReferences(sheet, 'col', at, count)
  for (let r = 0; r < rows.length; r++) {
    const rowMap = rows.get(r)
    if (rowMap instanceof Y.Map) shiftColumnsRight(rowMap, at, count)
  }
  sheet.set(SHEET_KEY_COL_COUNT, currentCols + count)
  return sheetInfoFromMap(sheet)!
}

/** 在指定列位置前插入 count 个空列（at 可为 colCount 表示末尾追加）；已有数据右移 */
export function insertColumns(doc: Y.Doc, sheetId: string, at: number, count = 1): SheetInfo {
  return doc.transact(() => insertColumnsInternal(requireSheetMap(doc, sheetId), at, count))
}

/** 在末尾追加 count 个空列 */
export function appendColumns(doc: Y.Doc, sheetId: string, count = 1): SheetInfo {
  return doc.transact(() => {
    const sheet = requireSheetMap(doc, sheetId)
    return insertColumnsInternal(sheet, getSheetColCount(sheet), count)
  })
}

/** 从 at 起删除 count 列；已有数据左移，范围非法或删光最后一列时抛中文错误 */
export function deleteColumns(doc: Y.Doc, sheetId: string, at: number, count = 1): SheetInfo {
  return doc.transact(() => {
    const sheet = requireSheetMap(doc, sheetId)
    const rows = requireRowsArray(sheet)
    const currentCols = getSheetColCount(sheet)
    if (!Number.isInteger(at) || at < 0 || at >= currentCols) throw new Error('删除列位置不合法')
    if (!Number.isInteger(count) || count <= 0) throw new Error('删除列数必须为正整数')
    if (at + count > currentCols) throw new Error('删除列范围超出当前列数')
    if (currentCols - count < 1) throw new Error('至少保留一列')

    shiftReferences(sheet, 'col', at, -count)
    for (let r = 0; r < rows.length; r++) {
      const rowMap = rows.get(r)
      if (rowMap instanceof Y.Map) shiftColumnsLeft(rowMap, at, count)
    }
    sheet.set(SHEET_KEY_COL_COUNT, currentCols - count)
    return sheetInfoFromMap(sheet)!
  })
}

interface PreparedSheetImport {
  sourceName: unknown
  name: string
  rows: SheetCell[][]
  rowCount: number
  colCount: number
  nonEmptyCells: number
}

function prepareSheetImport(input: SheetImportInput): Omit<PreparedSheetImport, 'name'> {
  const candidate = input as unknown
  if (!candidate || typeof candidate !== 'object') throw new Error('导入的工作表数据格式不正确')
  const record = candidate as { name?: unknown; rows?: unknown }
  const rawRows = record.rows
  if (!Array.isArray(rawRows)) throw new Error('导入的工作表数据格式不正确')
  if (rawRows.length > SHEET_MAX_ROWS) {
    throw new Error(`单个工作表行数不能超过 ${SHEET_MAX_ROWS}`)
  }

  let maxCols = 0
  for (let r = 0; r < rawRows.length; r++) {
    const rawRow = rawRows[r]
    if (!Array.isArray(rawRow)) throw new Error('导入的工作表数据格式不正确')
    if (rawRow.length > SHEET_MAX_COLS) {
      throw new Error(`单个工作表列数不能超过 ${SHEET_MAX_COLS}`)
    }
    if (rawRow.length > maxCols) maxCols = rawRow.length
  }

  const rows: SheetCell[][] = []
  let nonEmptyCells = 0
  for (let r = 0; r < rawRows.length; r++) {
    const rawRow = rawRows[r] as unknown[]
    const cells: SheetCell[] = []
    for (let c = 0; c < rawRow.length; c++) {
      const cell = normalizeSheetCell(rawRow[c])
      if (cell !== null) nonEmptyCells += 1
      cells.push(cell)
    }
    rows.push(cells)
  }

  return {
    sourceName: record.name,
    rows,
    rowCount: Math.max(SHEET_DEFAULT_ROWS, rawRows.length),
    colCount: Math.max(SHEET_DEFAULT_COLS, maxCols),
    nonEmptyCells,
  }
}

function prepareImportBatch(
  inputs: readonly SheetImportInput[],
  existingNames: readonly string[]
): PreparedSheetImport[] {
  if (!Array.isArray(inputs)) throw new Error('导入的工作表数据格式不正确')
  const usedNames = [...existingNames]
  const prepared: PreparedSheetImport[] = []
  for (const input of inputs) {
    const item = prepareSheetImport(input)
    const name = uniqueSheetName(item.sourceName, usedNames, DEFAULT_SHEET_NAME)
    usedNames.push(name)
    prepared.push({ ...item, name })
  }
  return prepared
}

function createSheetFromPrepared(
  prepared: PreparedSheetImport,
  id: string,
  name: string
): Y.Map<unknown> {
  const rowMaps: SheetRowMap[] = []
  for (let r = 0; r < prepared.rowCount; r++) {
    const rowMap = new Y.Map<SheetEntry>()
    const sourceRow = prepared.rows[r]
    if (sourceRow) {
      for (let c = 0; c < sourceRow.length; c++) {
        const cell = sourceRow[c]
        if (cell !== null && cell !== undefined) rowMap.set(String(c), cell)
      }
    }
    rowMaps.push(rowMap)
  }
  const rows = new Y.Array<SheetRowMap>()
  rows.push(rowMaps)

  const sheet = new Y.Map<unknown>()
  sheet.set(SHEET_KEY_ID, id)
  sheet.set(SHEET_KEY_NAME, name)
  sheet.set(SHEET_KEY_COL_COUNT, prepared.colCount)
  sheet.set(SHEET_KEY_ROWS, rows)
  return sheet
}

/**
 * 用导入的二维数据整体替换工作簿中的全部工作表。
 * 约束：至少 1 个、最多 20 个；单表 2000×100；全工作簿非空单元格 ≤ 20000；
 * 名称清洗并去重；失败时在写入前抛中文错误。
 */
export function replaceSheets(doc: Y.Doc, inputs: readonly SheetImportInput[]): SheetInfo[] {
  if (!Array.isArray(inputs)) throw new Error('导入的工作表数据格式不正确')
  if (inputs.length === 0) throw new Error('至少需要一个工作表')
  if (inputs.length > SHEET_MAX_SHEETS) {
    throw new Error(`工作表数量不能超过 ${SHEET_MAX_SHEETS} 个`)
  }
  const prepared = prepareImportBatch(inputs, [])
  const totalCells = prepared.reduce((sum, item) => sum + item.nonEmptyCells, 0)
  if (totalCells > SHEET_MAX_CELLS) {
    throw new Error(`工作簿非空单元格数量不能超过 ${SHEET_MAX_CELLS} 个`)
  }

  return doc.transact(() => {
    const sheets = getSheetsArray(doc)
    if (sheets.length > 0) sheets.delete(0, sheets.length)
    const usedIds = new Set<string>()
    const newMaps: Y.Map<unknown>[] = []
    const infos: SheetInfo[] = []
    for (const item of prepared) {
      const id = allocateSheetId(usedIds)
      newMaps.push(createSheetFromPrepared(item, id, item.name))
      infos.push({ id, name: item.name, rowCount: item.rowCount, colCount: item.colCount })
    }
    sheets.push(newMaps)
    return infos
  })
}

/**
 * 追加导入的工作表到现有工作簿末尾。
 * 与替换共用上限与清洗规则；名称同时与现有工作表及本批次去重。
 */
export function appendSheets(doc: Y.Doc, inputs: readonly SheetImportInput[]): SheetInfo[] {
  if (!Array.isArray(inputs)) throw new Error('导入的工作表数据格式不正确')
  return doc.transact(() => {
    if (inputs.length === 0) {
      if (listSheets(doc).length === 0) ensureDefaultSheetInternal(doc, DEFAULT_FIRST_SHEET_NAME)
      return listSheets(doc)
    }
    const existing = listSheets(doc)
    if (existing.length + inputs.length > SHEET_MAX_SHEETS) {
      throw new Error(`工作表数量不能超过 ${SHEET_MAX_SHEETS} 个`)
    }
    const prepared = prepareImportBatch(inputs, existing.map((s) => s.name))
    const addedCells = prepared.reduce((sum, item) => sum + item.nonEmptyCells, 0)
    if (countNonEmptyCells(doc) + addedCells > SHEET_MAX_CELLS) {
      throw new Error(`工作簿非空单元格数量不能超过 ${SHEET_MAX_CELLS} 个`)
    }

    const usedIds = new Set(existing.map((s) => s.id))
    const newMaps: Y.Map<unknown>[] = []
    for (const item of prepared) {
      const id = allocateSheetId(usedIds)
      newMaps.push(createSheetFromPrepared(item, id, item.name))
    }
    getSheetsArray(doc).push(newMaps)
    return listSheets(doc)
  })
}
