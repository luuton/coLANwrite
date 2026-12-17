import { buildXlsx, sanitizeXlsxFilename, type XlsxCellValue } from '@colanwrite/shared/xlsx'
import { enrollPhaseText, type EnrollAdminState } from '@colanwrite/shared/enroll'
import {
  collectColumnTypeLabel, sortCollectRows, summarizeCollectValues,
  type CollectColumn, type CollectForm, type CollectRowData, type CollectSummary,
} from '@colanwrite/shared/collect'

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

export interface ExportWorkbook {
  bytes: Uint8Array
  filename: string
  /** 仅含 ASCII 的 Content-Disposition 回退文件名 */
  asciiFilename: string
}

/** 选课结果工作簿：系统信息、课程汇总、完整选课名单（仅创建者导出） */
export function buildEnrollWorkbook(state: EnrollAdminState, exportedAt = Date.now()): ExportWorkbook {
  const system = state.system
  const infoRows: XlsxCellValue[][] = [
    ['项目', '内容'],
    ['系统标题', system.title],
    ['系统短码', system.id],
    ['选课状态', enrollPhaseText(system.phase)],
    ['创建时间', formatDateTime(system.createdAt)],
    ['定时开始时间', formatDateTime(system.startAt)],
    ['开始时间', formatDateTime(system.startedAt)],
    ['关闭时间', formatDateTime(system.closedAt)],
    ['学生标识规则', system.studentIdPattern],
    ['学生标识提示', system.studentIdHint],
    ['导出时间', formatDateTime(exportedAt)],
  ]
  const summaryRows: XlsxCellValue[][] = [
    ['课程ID', '课程标题', '容量', '已选人数', '剩余名额', '状态版本', '更新时间'],
    ...state.courses.map((course) => [
      course.id,
      course.title,
      course.capacity,
      course.used,
      course.remaining,
      course.version,
      formatDateTime(course.updatedAt),
    ] as XlsxCellValue[]),
  ]
  const rosterRows: XlsxCellValue[][] = [
    ['课程ID', '课程标题', '座位', '学生标识', '名额版本'],
    ...state.courses.flatMap((course) => course.roster.map((studentId, index) => [
      course.id,
      course.title,
      index + 1,
      studentId,
      course.version,
    ] as XlsxCellValue[])),
  ]
  const bytes = buildXlsx([
    { name: '系统信息', rows: infoRows, columnWidths: [16, 36] },
    { name: '课程汇总', rows: summaryRows, columnWidths: [14, 32, 10, 12, 12, 10, 20] },
    { name: '选课名单', rows: rosterRows, columnWidths: [14, 32, 8, 24, 10] },
  ])
  return {
    bytes,
    filename: sanitizeXlsxFilename(`选课结果-${system.id}.xlsx`, `enroll-${system.id}.xlsx`),
    asciiFilename: `enroll-${system.id}.xlsx`,
  }
}

export function collectCellForExport(column: CollectColumn, value: string | number | null): XlsxCellValue {
  if (value === null || value === undefined) return null
  if (column.type === 'number') {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }
  if (column.type === 'select' || column.type === 'time') {
    return typeof value === 'string' ? value : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : null
  return typeof value === 'string' ? value : null
}

/** 收集表结果工作簿：全部未删除行 + 跨分片统计 + 选项计数 */
export function buildCollectWorkbook(
  form: CollectForm,
  inputRows: readonly CollectRowData[],
  options: { summary?: CollectSummary; exportedAt?: number } = {},
): ExportWorkbook {
  const rows = sortCollectRows(inputRows)
  const summary = options.summary ?? {
    formId: form.id,
    totalRows: rows.length,
    authors: new Set(rows.map((row) => row.author).filter((name) => name.length > 0)).size,
    shards: [],
    columns: summarizeCollectValues(form.columns, rows.map((row) => ({ cells: row.cells }))),
    generatedAt: options.exportedAt ?? Date.now(),
  }

  const dataRows: XlsxCellValue[][] = [
    ['序号', '响应ID', '提交时间', '填写人', ...form.columns.map((column) => column.label)],
    ...rows.map((row, index) => [
      index + 1,
      row.id,
      formatDateTime(row.createdAt),
      row.author || '匿名填写者',
      ...form.columns.map((column) => collectCellForExport(column, row.cells[column.id] ?? null)),
    ] as XlsxCellValue[]),
  ]

  const summaryRows: XlsxCellValue[][] = [
    ['列ID', '列标题', '类型', '非空填写数', '数字个数', '合计', '平均', '最小值', '最大值', '时间范围'],
    ...summary.columns.map((column) => {
      const typeLabel = collectColumnTypeLabel(column.type)
      if (column.type === 'number') {
        return [
          column.id, column.label, typeLabel, column.filled, column.count ?? 0,
          column.sum ?? 0, column.avg ?? null, column.min ?? null, column.max ?? null, null,
        ] as XlsxCellValue[]
      }
      if (column.type === 'time') {
        return [
          column.id, column.label, typeLabel, column.filled, null, null, null, null, null,
          column.earliest || column.latest ? `${column.earliest ?? '—'} ~ ${column.latest ?? '—'}` : null,
        ] as XlsxCellValue[]
      }
      return [column.id, column.label, typeLabel, column.filled, null, null, null, null, null, null] as XlsxCellValue[]
    }),
  ]

  const optionRows: XlsxCellValue[][] = [['列ID', '列标题', '选项', '计数']]
  for (const column of summary.columns) {
    if (column.type !== 'select') continue
    for (const [option, count] of Object.entries(column.counts ?? {})) {
      optionRows.push([column.id, column.label, option, count])
    }
  }

  const bytes = buildXlsx([
    {
      name: '填写数据',
      rows: dataRows,
      columnWidths: [8, 40, 20, 16, ...form.columns.map(() => 18)],
    },
    { name: '统计汇总', rows: summaryRows, columnWidths: [10, 20, 10, 12, 10, 12, 12, 12, 12, 32] },
    { name: '选项统计', rows: optionRows, columnWidths: [10, 20, 24, 10] },
  ])
  return {
    bytes,
    filename: sanitizeXlsxFilename(`收集表-${form.id}-${form.title}.xlsx`, `collect-${form.id}.xlsx`),
    asciiFilename: `collect-${form.id}.xlsx`,
  }
}
