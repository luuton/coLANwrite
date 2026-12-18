/**
 * 创建者批量导出：把多个已授权的资源工作簿（.xlsx）或扁平 CSV 明细按顺序下载到浏览器，
 * 再在本地用共享 ZIP 生成器打包成一个归档文件。
 *
 * 这里不新增任何服务端批量接口，也不绕过创建者凭证：每个条目仍调用
 * 对应资源的创建者导出接口，某个条目失败不影响其余条目，失败原因由调用方展示。
 */
import type { OwnedFeature, OwnedFeatureKind } from '@colanwrite/shared/ownedFeatures'
import { buildStoredZip } from '@colanwrite/shared/xlsx'
import { buildFileName } from './download.ts'

export interface BulkExportProgress {
  /** 当前正在导出第几个条目（从 1 开始） */
  index: number
  total: number
  item: OwnedFeature
}

export interface BulkExportEntry {
  id: string
  title: string
  name: string
  bytes: number
}

export interface BulkExportFailure {
  id: string
  title: string
  message: string
}

export interface BulkExportResult {
  fileName: string
  /** 一个条目都没有成功时为 null，调用方不应触发下载 */
  blob: Blob | null
  entries: BulkExportEntry[]
  failures: BulkExportFailure[]
}

export interface BulkExportOptions {
  date?: Date
  /** 归档内条目格式，默认 'xlsx'；'csv' 使用独立的 CSV ZIP 文件名与 .csv 条目名。 */
  format?: BulkExportFormat
  onProgress?: (progress: BulkExportProgress) => void
  errorMessage?: (error: unknown) => string
}

export type BulkExportLoader = (item: OwnedFeature) => Promise<Blob>

/** 批量归档条目格式：xlsx 工作簿（既有默认）或扁平 CSV 明细。 */
export type BulkExportFormat = 'xlsx' | 'csv'

function defaultErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

/**
 * 单资源导出已有的大规模确认阈值：选课已选名单 ≥2000 条、收集表有效数据 ≥5000 行。
 * 批量 CSV 导出沿用同一阈值与确认文案，不能因为走列表批量入口而绕过确认。
 */
export const LARGE_ENROLL_EXPORT_ROSTER_COUNT = 2000
export const LARGE_COLLECT_EXPORT_ROW_COUNT = 5000

export function shouldConfirmLargeExport(kind: OwnedFeatureKind, count: number): boolean {
  return count >= (kind === 'enroll' ? LARGE_ENROLL_EXPORT_ROSTER_COUNT : LARGE_COLLECT_EXPORT_ROW_COUNT)
}

export interface BulkLargeExportItem {
  item: OwnedFeature
  /** 选课为已选名单条数；收集表为有效数据行数 */
  count: number
}

/**
 * 逐个读取所选资源的规模，找出达到单资源大规模确认阈值的条目。
 * 规模读取失败不在这里阻断：对应条目在真正导出时仍会按逐项失败提示，
 * 不会因为预检失败而误报为「大规模」。
 */
export async function findLargeBulkExports(
  kind: OwnedFeatureKind,
  items: readonly OwnedFeature[],
  countOf: (item: OwnedFeature) => Promise<number>,
  onProgress?: (progress: BulkExportProgress) => void,
): Promise<BulkLargeExportItem[]> {
  const large: BulkLargeExportItem[] = []
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    onProgress?.({ index: i + 1, total: items.length, item })
    try {
      const count = await countOf(item)
      if (shouldConfirmLargeExport(kind, count)) large.push({ item, count })
    } catch {
      // 预检只负责确认提示；真正导出时的失败会进入 result.failures 展示给调用方。
    }
  }
  return large
}

export function bulkArchiveFileName(
  kind: OwnedFeatureKind,
  date: Date = new Date(),
  format: BulkExportFormat = 'xlsx',
): string {
  return buildFileName({
    code: format === 'csv' ? 'CSV-ZIP' : 'ZIP',
    title: kind === 'enroll' ? '选课系统' : '收集表',
    extension: 'zip',
    date,
  })
}

export function bulkArchiveEntryName(
  item: Pick<OwnedFeature, 'id' | 'title'>,
  date: Date = new Date(),
  format: BulkExportFormat = 'xlsx',
): string {
  return buildFileName({
    code: item.id,
    title: item.title,
    extension: format,
    date,
  })
}

function uniqueEntryName(name: string, used: Set<string>): string {
  if (!used.has(name)) return name
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''
  for (let index = 2; ; index += 1) {
    const candidate = `${base}-${index}${extension}`
    if (!used.has(candidate)) return candidate
  }
}

/**
 * 顺序导出一组已授权资源并打包为 ZIP。
 * `load` 返回该资源的完整 `.xlsx`（默认）或 `.csv`（`format: 'csv'`）Blob；
 * 所有条目都由调用方提供的创建者凭证请求。
 */
export async function exportOwnedFeaturesZip(
  kind: OwnedFeatureKind,
  items: readonly OwnedFeature[],
  load: BulkExportLoader,
  options: BulkExportOptions = {},
): Promise<BulkExportResult> {
  const date = options.date ?? new Date()
  const format = options.format ?? 'xlsx'
  const fileName = bulkArchiveFileName(kind, date, format)
  const entries: BulkExportEntry[] = []
  const failures: BulkExportFailure[] = []
  const zipEntries: Array<{ name: string; data: Uint8Array }> = []
  const usedNames = new Set<string>()
  const total = items.length

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    options.onProgress?.({ index: i + 1, total, item })
    try {
      const blob = await load(item)
      const data = new Uint8Array(await blob.arrayBuffer())
      if (data.length === 0) throw new Error('导出内容为空')
      const name = uniqueEntryName(bulkArchiveEntryName(item, date, format), usedNames)
      usedNames.add(name)
      zipEntries.push({ name, data })
      entries.push({ id: item.id, title: item.title, name, bytes: data.length })
    } catch (error) {
      failures.push({
        id: item.id,
        title: item.title,
        message: (options.errorMessage ?? defaultErrorMessage)(error),
      })
    }
  }

  if (zipEntries.length === 0) {
    return { fileName, blob: null, entries, failures }
  }
  const bytes = buildStoredZip(zipEntries)
  return {
    fileName,
    blob: new Blob([bytes as unknown as BlobPart], { type: 'application/zip' }),
    entries,
    failures,
  }
}

/** 批量导出 CSV ZIP：与 xlsx 版本共用同一流程，仅归档名与条目扩展名不同。 */
export function exportOwnedFeaturesCsvZip(
  kind: OwnedFeatureKind,
  items: readonly OwnedFeature[],
  load: BulkExportLoader,
  options: Omit<BulkExportOptions, 'format'> = {},
): Promise<BulkExportResult> {
  return exportOwnedFeaturesZip(kind, items, load, { ...options, format: 'csv' })
}
