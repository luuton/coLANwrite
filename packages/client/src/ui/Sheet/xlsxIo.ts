/**
 * 电子表格 xlsx 导入导出。
 *
 * - 导入前先读取 ZIP 中央目录做大小与条目预检，不解压、不执行宏或公式；
 *   真正解析时动态加载浏览器端解析库，避免进入首屏包。
 * - 导出复用共享的零依赖 xlsx 生成器，字符串按文本写入，数字/布尔按原生类型写入。
 */

import type * as Y from 'yjs'
import {
  listSheets,
  normalizeSheetCell,
  readSheetSnapshot,
  uniqueSheetName,
  type SheetCell,
  type SheetImportInput,
} from '@colanwrite/shared/sheet'
import { buildXlsx, type XlsxSheet } from '@colanwrite/shared/xlsx'

/** 单个导入文件大小上限：5 MB */
export const MAX_XLSX_IMPORT_BYTES = 5 * 1024 * 1024

const MAX_ZIP_ENTRIES = 500
const MAX_ZIP_UNCOMPRESSED_BYTES = 20 * 1024 * 1024
const ZIP_BOMB_MIN_UNCOMPRESSED_BYTES = 10 * 1024 * 1024
const ZIP_BOMB_RATIO = 100
const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50
const ZIP64_SENTINEL = 0xffffffff
const MAX_ZIP_COMMENT_BYTES = 0xffff

const MSG_INVALID_ZIP = '文件不是有效的 Excel 工作簿，可能已损坏'
const MSG_UNSUPPORTED_ZIP = '该文件格式暂不支持，请在 Excel/WPS 中重新保存为 .xlsx 后再导入'
const MSG_TOO_MANY_ENTRIES = '文件内部条目过多，无法导入'
const MSG_ZIP_TOO_LARGE = '文件解压后超过 20 MB 上限，无法导入'
const MSG_ZIP_BOMB = '文件压缩内容异常，已拒绝导入'
const MSG_EMPTY_FILE = '文件为空，无法导入'
const MSG_TOO_LARGE_FILE = '文件超过 5 MB 上限，请压缩或拆分后再导入'
const MSG_READ_FAILED = '读取 Excel 文件失败，请确认文件未损坏并能在 Excel/WPS 中正常打开'
const MSG_LEGACY_XLS = '暂不支持旧版 .xls，请在 Excel/WPS 中另存为 .xlsx 后再导入'
const MSG_XLSM = '暂不支持 .xlsm 文件，仅支持 .xlsx，请在 Excel/WPS 中另存为 .xlsx 后再导入'
const MSG_ONLY_XLSX = '仅支持 .xlsx 文件，请在 Excel/WPS 中另存为 .xlsx 后再导入'

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * 把解析库返回的 Date 转成可读文本。
 * 表格里的日期没有时区，解析库统一按 UTC 返回；这里也按 UTC 取值，避免跨时区偏移。
 */
function formatImportedDate(date: Date): string | null {
  if (Number.isNaN(date.getTime())) return null
  const datePart = `${String(date.getUTCFullYear()).padStart(4, '0')}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
  const hours = date.getUTCHours()
  const minutes = date.getUTCMinutes()
  const seconds = date.getUTCSeconds()
  const milliseconds = date.getUTCMilliseconds()
  if (hours === 0 && minutes === 0 && seconds === 0 && milliseconds === 0) return datePart
  return `${datePart} ${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`
}

/** 递归复制成安全的普通 JSON 结构：跳过访问器/函数/symbol，过滤危险键并断环 */
function toSafeJsonValue(value: unknown, seen: Set<object>, depth: number): unknown {
  if (value === null) return null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'function' || typeof value === 'symbol' || value === undefined) return undefined
  if (value instanceof Date) return formatImportedDate(value) ?? null
  if (typeof value !== 'object') return null
  if (depth >= 20 || seen.has(value)) return null
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const items: unknown[] = []
      for (let index = 0; index < value.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        const item = descriptor && 'value' in descriptor
          ? toSafeJsonValue(descriptor.value, seen, depth + 1)
          : undefined
        items.push(item === undefined ? null : item)
      }
      return items
    }
    const out = Object.create(null) as Record<string, unknown>
    const keys = Object.keys(value)
    for (const key of keys) {
      if (UNSAFE_OBJECT_KEYS.has(key)) continue
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !('value' in descriptor)) continue
      const item = toSafeJsonValue(descriptor.value, seen, depth + 1)
      if (item !== undefined) out[key] = item
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/** 安全地把意外出现的对象转成字符串：忽略函数/symbol，避开原型相关键，循环引用返回 null */
function objectToImportedText(value: object): string | null {
  try {
    const safe = toSafeJsonValue(value, new Set<object>(), 0)
    if (safe === undefined) return null
    const json = JSON.stringify(safe)
    return typeof json === 'string' ? json : null
  } catch {
    return null
  }
}

function normalizeImportedCell(value: unknown): SheetCell {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return normalizeSheetCell(value)
  if (typeof value === 'number') return normalizeSheetCell(value)
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return normalizeSheetCell(value.toString())
  if (typeof value === 'function' || typeof value === 'symbol') return null
  if (value instanceof Date) {
    const text = formatImportedDate(value)
    return text === null ? null : normalizeSheetCell(text)
  }
  if (typeof value === 'object') {
    const text = objectToImportedText(value)
    return text === null ? null : normalizeSheetCell(text)
  }
  return null
}

/**
 * 归一化导入的二维数据（纯函数）：
 * 空值 null；Date 转可读日期文本；对象安全转字符串；
 * 函数/symbol/非有限数字转 null；文本按单元格规则去除非法字符并截断。
 */
export function normalizeImportedRows(rows: unknown[][]): SheetCell[][] {
  const out: SheetCell[][] = []
  if (!Array.isArray(rows)) return out
  for (let r = 0; r < rows.length; r++) {
    const rawRow = rows[r]
    if (!Array.isArray(rawRow)) {
      out.push([])
      continue
    }
    const row: SheetCell[] = []
    for (let c = 0; c < rawRow.length; c++) {
      row.push(normalizeImportedCell(rawRow[c]))
    }
    out.push(row)
  }
  return out
}

/**
 * 读取 ZIP 中央目录并做导入前的安全预检（纯函数，不发网络请求、不解压）。
 * 拒绝非 ZIP/损坏/截断文件、条目数 > 500、解压总量 > 20 MB 以及高压缩比的异常文件。
 */
export function preflightXlsxZip(data: Uint8Array): void {
  if (!(data instanceof Uint8Array) || data.byteLength < 22) throw new Error(MSG_INVALID_ZIP)
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const length = data.byteLength
  if (view.getUint32(0, true) !== LOCAL_SIGNATURE) throw new Error(MSG_INVALID_ZIP)

  const minEocdOffset = Math.max(0, length - 22 - MAX_ZIP_COMMENT_BYTES)
  let eocd = -1
  for (let offset = length - 22; offset >= minEocdOffset; offset--) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE) {
      eocd = offset
      break
    }
  }
  if (eocd < 0) throw new Error(MSG_INVALID_ZIP)

  const commentLength = view.getUint16(eocd + 20, true)
  if (eocd + 22 + commentLength > length) throw new Error(MSG_INVALID_ZIP)

  const diskNumber = view.getUint16(eocd + 4, true)
  const centralDisk = view.getUint16(eocd + 6, true)
  const entriesOnDisk = view.getUint16(eocd + 8, true)
  const totalEntries = view.getUint16(eocd + 10, true)
  const centralSize = view.getUint32(eocd + 12, true)
  const centralOffset = view.getUint32(eocd + 16, true)

  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new Error(MSG_UNSUPPORTED_ZIP)
  }
  if (totalEntries === 0xffff || centralSize === ZIP64_SENTINEL || centralOffset === ZIP64_SENTINEL) {
    throw new Error(MSG_UNSUPPORTED_ZIP)
  }
  if (totalEntries === 0) throw new Error(MSG_INVALID_ZIP)
  if (totalEntries > MAX_ZIP_ENTRIES) throw new Error(MSG_TOO_MANY_ENTRIES)
  if (centralOffset + centralSize > eocd) throw new Error(MSG_INVALID_ZIP)

  const centralEnd = centralOffset + centralSize
  let cursor = centralOffset
  let totalCompressed = 0
  let totalUncompressed = 0

  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > centralEnd) throw new Error(MSG_INVALID_ZIP)
    if (view.getUint32(cursor, true) !== CENTRAL_SIGNATURE) throw new Error(MSG_INVALID_ZIP)

    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLength = view.getUint16(cursor + 28, true)
    const extraLength = view.getUint16(cursor + 30, true)
    const entryCommentLength = view.getUint16(cursor + 32, true)
    if (compressedSize === ZIP64_SENTINEL || uncompressedSize === ZIP64_SENTINEL) {
      throw new Error(MSG_UNSUPPORTED_ZIP)
    }

    const next = cursor + 46 + nameLength + extraLength + entryCommentLength
    if (next > centralEnd) throw new Error(MSG_INVALID_ZIP)
    totalCompressed += compressedSize
    totalUncompressed += uncompressedSize
    cursor = next
  }

  if (totalUncompressed > MAX_ZIP_UNCOMPRESSED_BYTES) throw new Error(MSG_ZIP_TOO_LARGE)
  if (totalUncompressed > ZIP_BOMB_MIN_UNCOMPRESSED_BYTES) {
    const ratio = totalCompressed > 0 ? totalUncompressed / totalCompressed : Number.POSITIVE_INFINITY
    if (ratio > ZIP_BOMB_RATIO) throw new Error(MSG_ZIP_BOMB)
  }
}

function validateXlsxFileName(fileName: string): void {
  const lower = typeof fileName === 'string' ? fileName.trim().toLowerCase() : ''
  if (lower.endsWith('.xlsx')) return
  if (lower.endsWith('.xls')) throw new Error(MSG_LEGACY_XLS)
  if (lower.endsWith('.xlsm')) throw new Error(MSG_XLSM)
  throw new Error(MSG_ONLY_XLSX)
}

/**
 * 读取用户选择的 .xlsx 文件并转为可导入的工作表数据。
 * 仅接受 .xlsx，最大 5 MB；解析前先做 ZIP 预检，解析库按需动态加载。
 */
export async function loadXlsxWorkbook(file: File): Promise<SheetImportInput[]> {
  validateXlsxFileName(file.name)
  if (!Number.isFinite(file.size) || file.size <= 0) throw new Error(MSG_EMPTY_FILE)
  if (file.size > MAX_XLSX_IMPORT_BYTES) throw new Error(MSG_TOO_LARGE_FILE)

  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await file.arrayBuffer())
  } catch {
    throw new Error(MSG_READ_FAILED)
  }
  preflightXlsxZip(bytes)

  let rawSheets: unknown
  try {
    const module = await import('read-excel-file/browser')
    rawSheets = await module.default(file)
  } catch {
    throw new Error(MSG_READ_FAILED)
  }
  if (!Array.isArray(rawSheets)) throw new Error(MSG_READ_FAILED)

  const sheets: SheetImportInput[] = []
  for (const raw of rawSheets) {
    if (!raw || typeof raw !== 'object') continue
    const record = raw as { sheet?: unknown; data?: unknown }
    const name = typeof record.sheet === 'string' ? record.sheet : undefined
    const rows = Array.isArray(record.data) ? normalizeImportedRows(record.data as unknown[][]) : []
    sheets.push({ name, rows })
  }
  return sheets
}

/** 读取单个工作表用于导出的二维快照（全空返回 []） */
export function sheetExportRows(doc: Y.Doc, sheetId: string): SheetCell[][] {
  return readSheetSnapshot(doc, sheetId)
}

/**
 * 把文档中的全部工作表组装成 .xlsx 二进制内容。
 * 没有工作表时输出一个最小工作表；空工作表也保留表名并输出最小表结构。
 */
export function buildWorkbookXlsx(doc: Y.Doc): Uint8Array {
  const infos = listSheets(doc)
  const usedNames = new Set<string>()
  const sheets: XlsxSheet[] = []

  if (infos.length === 0) {
    sheets.push({ name: 'Sheet1', rows: [[null]] })
  } else {
    for (let index = 0; index < infos.length; index++) {
      const info = infos[index]!
      const name = uniqueSheetName(info.name, usedNames, `Sheet${index + 1}`)
      usedNames.add(name)
      const snapshot = sheetExportRows(doc, info.id)
      const rows: SheetCell[][] = snapshot.length > 0 ? snapshot : [[null]]
      sheets.push({ name, rows })
    }
  }

  return buildXlsx(sheets)
}