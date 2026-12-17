/**
 * 创建者批量导出：把多个已授权的资源工作簿按顺序下载到浏览器，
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
  onProgress?: (progress: BulkExportProgress) => void
  errorMessage?: (error: unknown) => string
}

export type BulkExportLoader = (item: OwnedFeature) => Promise<Blob>

function defaultErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

export function bulkArchiveFileName(kind: OwnedFeatureKind, date: Date = new Date()): string {
  return buildFileName({
    code: 'ZIP',
    title: kind === 'enroll' ? '选课系统' : '收集表',
    extension: 'zip',
    date,
  })
}

export function bulkArchiveEntryName(
  item: Pick<OwnedFeature, 'id' | 'title'>,
  date: Date = new Date(),
): string {
  return buildFileName({
    code: item.id,
    title: item.title,
    extension: 'xlsx',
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
 * `load` 返回该资源的完整 `.xlsx` Blob；所有条目都由调用方提供的创建者凭证请求。
 */
export async function exportOwnedFeaturesZip(
  kind: OwnedFeatureKind,
  items: readonly OwnedFeature[],
  load: BulkExportLoader,
  options: BulkExportOptions = {},
): Promise<BulkExportResult> {
  const date = options.date ?? new Date()
  const fileName = bulkArchiveFileName(kind, date)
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
      const name = uniqueEntryName(bulkArchiveEntryName(item, date), usedNames)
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
