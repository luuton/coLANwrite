/**
 * 选课结束后一键归档：把创建者已取得的两份导出快照（完整 .xlsx 工作簿与扁平 .csv 名单）
 * 与一份不含学生学号的 manifest.json 在浏览器本地打包为一个 ZIP。
 *
 * 这里只是纯编排：不请求任何服务端接口，也不读写 localStorage；xlsx / csv 必须由调用方
 * 使用当前资源自己的创建者 ownerToken 调用既有导出接口取得。归档仅针对 phase === 'closed'
 * 的系统，是明确的结束全量快照（不做增量/差异）。
 */
import type { EnrollAdminState, EnrollPhase, EnrollSystem } from '@colanwrite/shared/enroll'
import { buildStoredZip } from '@colanwrite/shared/xlsx'
import { buildFileName } from './download.ts'

export const ENROLL_ARCHIVE_SCHEMA = 'colanwrite.enroll-archive'
export const ENROLL_ARCHIVE_VERSION = 1
export const ENROLL_ARCHIVE_MANIFEST_NAME = 'manifest.json'

export type EnrollArchiveErrorCode = 'INVALID_STATE' | 'NOT_CLOSED' | 'EMPTY_XLSX' | 'EMPTY_CSV'

/** 归档前置条件 / 导出内容缺失时抛出；message 可直接展示给创建者 */
export class EnrollArchiveError extends Error {
  readonly code: EnrollArchiveErrorCode

  constructor(code: EnrollArchiveErrorCode, message: string) {
    super(message)
    this.name = 'EnrollArchiveError'
    this.code = code
  }
}

/** manifest 中的课程摘要：刻意不包含 roster（学生学号只存在于 xlsx / csv 快照中） */
export interface EnrollArchiveManifestCourse {
  id: string
  title: string
  capacity: number
  used: number
  remaining: number
  version: number
  /** ISO 8601；缺失或非法时间为 null */
  updatedAt: string | null
}

export interface EnrollArchiveManifestFiles {
  xlsx: string
  csv: string
  manifest: string
}

export interface EnrollArchiveManifest {
  schema: typeof ENROLL_ARCHIVE_SCHEMA
  version: typeof ENROLL_ARCHIVE_VERSION
  generatedAt: string
  systemId: string
  title: string
  phase: EnrollPhase
  createdAt: string | null
  updatedAt: string | null
  startAt: string | null
  startedAt: string | null
  closeAt: string | null
  closedAt: string | null
  stateVersion: number
  stateUpdatedAt: string | null
  courseCount: number
  enrolledCount: number
  courses: EnrollArchiveManifestCourse[]
  files: EnrollArchiveManifestFiles
}

export interface EnrollArchiveEntryNames {
  xlsx: string
  csv: string
  manifest: string
}

export interface EnrollArchiveSources {
  /** exportEnrollExcel 返回的完整工作簿 Blob */
  xlsx: Blob
  /** exportEnrollCsv 返回的扁平名单 Blob */
  csv: Blob
}

export interface EnrollArchiveOptions {
  /** 归档生成时间（同时用作 manifest.generatedAt 与文件名日期），默认当前时间 */
  date?: Date
}

export interface EnrollArchiveResult {
  fileName: string
  blob: Blob
  manifest: EnrollArchiveManifest
  manifestText: string
  entries: EnrollArchiveEntryNames
}

function isoTime(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function assertValidDate(date: Date): void {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new EnrollArchiveError('INVALID_STATE', '归档生成时间无效，无法生成结束归档')
  }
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

/** 外层归档文件名：选课归档-<标题>-<短码>-<YYYYMMDD>.zip（标题经 buildFileName 清理/截断） */
export function enrollArchiveFileName(
  system: Pick<EnrollSystem, 'id' | 'title'>,
  date: Date = new Date(),
): string {
  return buildFileName({
    title: `选课归档-${system.title}`,
    code: system.id,
    extension: 'zip',
    date,
  })
}

/** 三个条目的文件名：xlsx / csv 沿用单资源导出命名，manifest 固定为 manifest.json；防御性去重 */
export function enrollArchiveEntryNames(
  system: Pick<EnrollSystem, 'id' | 'title'>,
  date: Date = new Date(),
): EnrollArchiveEntryNames {
  const used = new Set<string>()
  const xlsx = uniqueEntryName(buildFileName({ code: system.id, title: system.title, extension: 'xlsx', date }), used)
  used.add(xlsx)
  const csv = uniqueEntryName(buildFileName({ code: system.id, title: system.title, extension: 'csv', date }), used)
  used.add(csv)
  const manifest = uniqueEntryName(ENROLL_ARCHIVE_MANIFEST_NAME, used)
  used.add(manifest)
  return { xlsx, csv, manifest }
}

/**
 * 由当前管理快照生成 manifest 对象。
 * 所有时间字段均为 ISO 8601 字符串（原值为 null / 缺失 / 非法时为 null）；不含任何学生学号。
 */
export function buildEnrollArchiveManifest(
  state: EnrollAdminState,
  date: Date = new Date(),
): EnrollArchiveManifest {
  assertValidDate(date)
  const system = state.system
  return {
    schema: ENROLL_ARCHIVE_SCHEMA,
    version: ENROLL_ARCHIVE_VERSION,
    generatedAt: date.toISOString(),
    systemId: system.id,
    title: system.title,
    phase: system.phase,
    createdAt: isoTime(system.createdAt),
    updatedAt: isoTime(system.updatedAt),
    startAt: isoTime(system.startAt),
    startedAt: isoTime(system.startedAt),
    closeAt: isoTime(system.closeAt),
    closedAt: isoTime(system.closedAt),
    stateVersion: state.version,
    stateUpdatedAt: isoTime(state.updatedAt),
    courseCount: state.courses.length,
    enrolledCount: state.courses.reduce((sum, course) => sum + course.used, 0),
    courses: state.courses.map((course) => ({
      id: course.id,
      title: course.title,
      capacity: course.capacity,
      used: course.used,
      remaining: course.remaining,
      version: course.version,
      updatedAt: isoTime(course.updatedAt),
    })),
    files: enrollArchiveEntryNames(system, date),
  }
}

function assertClosedState(state: EnrollAdminState): void {
  if (
    !state || typeof state !== 'object' || !state.system ||
    typeof state.system.id !== 'string' || typeof state.system.title !== 'string' ||
    !Array.isArray(state.courses)
  ) {
    throw new EnrollArchiveError('INVALID_STATE', '选课状态数据不完整，无法生成结束归档')
  }
  if (state.system.phase !== 'closed') {
    throw new EnrollArchiveError('NOT_CLOSED', '只有已结束的选课系统可以生成结束归档')
  }
}

async function readExportBytes(blob: Blob | null | undefined, kind: 'xlsx' | 'csv'): Promise<Uint8Array> {
  if (!blob) {
    throw new EnrollArchiveError(
      kind === 'xlsx' ? 'EMPTY_XLSX' : 'EMPTY_CSV',
      kind === 'xlsx' ? '缺少 Excel 工作簿导出内容，无法生成结束归档' : '缺少 CSV 名单导出内容，无法生成结束归档',
    )
  }
  const data = new Uint8Array(await blob.arrayBuffer())
  if (data.length === 0) {
    throw new EnrollArchiveError(
      kind === 'xlsx' ? 'EMPTY_XLSX' : 'EMPTY_CSV',
      kind === 'xlsx' ? 'Excel 工作簿导出内容为空，无法生成结束归档' : 'CSV 名单导出内容为空，无法生成结束归档',
    )
  }
  return data
}

/**
 * 生成选课结束归档 ZIP：<xlsx 完整工作簿> + <csv 扁平名单> + manifest.json。
 * 仅接受 phase === 'closed' 的当前快照；任一导出缺失/为空即抛 EnrollArchiveError，不生成半成品归档。
 * xlsx / csv 字节原样写入条目（外层 method 0，不二次压缩）；manifest 为不带 BOM 的 UTF-8 JSON。
 */
export async function buildEnrollArchive(
  state: EnrollAdminState,
  sources: EnrollArchiveSources,
  options: EnrollArchiveOptions = {},
): Promise<EnrollArchiveResult> {
  assertClosedState(state)
  const date = options.date ?? new Date()
  const manifest = buildEnrollArchiveManifest(state, date)
  const xlsx = await readExportBytes(sources?.xlsx, 'xlsx')
  const csv = await readExportBytes(sources?.csv, 'csv')
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`
  const manifestBytes = new TextEncoder().encode(manifestText)
  const zipEntries = [
    { name: manifest.files.xlsx, data: xlsx },
    { name: manifest.files.csv, data: csv },
    { name: manifest.files.manifest, data: manifestBytes },
  ]
  const bytes = buildStoredZip(zipEntries)
  return {
    fileName: enrollArchiveFileName(state.system, date),
    blob: new Blob([bytes as unknown as BlobPart], { type: 'application/zip' }),
    manifest,
    manifestText,
    entries: manifest.files,
  }
}
