import {
  MAX_ENROLL_ALLOWLIST, normalizeStudentIdCandidate, validateStudentIdPattern,
} from '@colanwrite/shared/enroll'
import { loadXlsxWorkbook } from '../Sheet/xlsxIo.ts'
import { parseCsvRows } from './courseImport.ts'

const headers = new Set(['学号', '学生学号', '学生编号', '学生标识', 'studentid', 'id'])

/** 仅提取学号，不将姓名或其他列写入允许名单。全部检查通过后才能替换草稿。 */
export function parseRosterRows(rows: readonly (readonly unknown[])[], pattern: string) {
  const validated = validateStudentIdPattern(pattern)
  if (!validated.ok) throw new Error(validated.error)
  const rule = new RegExp(`^(?:${validated.value})$`)
  const columns = (rows[0] ?? []).map((cell, col) =>
    headers.has(String(cell ?? '').toLowerCase().replace(/[\s_-]/g, '')) ? col : -1,
  ).filter(col => col >= 0)
  if (columns.length !== 1) throw new Error('首行应有且仅有一个学号列，例如「学号」或「Student ID」。')
  const ids = new Set<string>()
  let duplicates = 0
  let numeric = 0
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]!
    if (!row.some(cell => cell != null && String(cell).trim())) continue
    const value = row[columns[0]!]
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value) || value < 0 || value >= 1e15) {
        throw new Error(`第 ${i + 1} 行的数字学号可能已丢失精度，请改为文本后重试。`)
      }
      numeric++
    }
    const id = normalizeStudentIdCandidate(typeof value === 'number' ? String(value) : value)
    if (!id || /[,，;；\r\n]/.test(id) || !rule.test(id)) {
      throw new Error(`第 ${i + 1} 行学号缺失或不符合当前校验规则，请检查原文件。`)
    }
    if (ids.has(id)) duplicates++
    ids.add(id)
    if (ids.size > MAX_ENROLL_ALLOWLIST) throw new Error(`每份名单最多包含 ${MAX_ENROLL_ALLOWLIST} 个学号。`)
  }
  if (ids.size === 0) throw new Error('名单中没有有效学号，请检查数据行。')
  return { ids: [...ids], duplicates, numeric }
}

export async function readRosterFile(file: File) {
  if (/\.xlsx$/i.test(file.name)) return (await loadXlsxWorkbook(file))[0]?.rows ?? []
  if (!/\.csv$/i.test(file.name)) throw new Error('请选择 .xlsx 或 UTF-8 编码的 .csv 文件。')
  if (file.size > 1024 * 1024) throw new Error('名单 CSV 文件不能超过 1 MB。')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
  return parseCsvRows(text)
}
