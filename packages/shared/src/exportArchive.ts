/**
 * 服务端跨资源批量归档共享契约。
 *
 * 归档仅限资源创建者：调用方为每个资源分别提供该资源自己的 ownerToken，
 * 服务端逐个校验（不会接受管理员令牌代替创建者凭证），校验通过后在流式 ZIP 中
 * 依次打包对应格式的完整导出文件。请求体与日志均不保存令牌。
 */

export const EXPORT_ARCHIVE_FORMATS = ['xlsx', 'csv'] as const
export type ExportArchiveFormat = (typeof EXPORT_ARCHIVE_FORMATS)[number]

export const EXPORT_ARCHIVE_KINDS = ['enroll', 'collect'] as const
export type ExportArchiveKind = (typeof EXPORT_ARCHIVE_KINDS)[number]

export const EXPORT_ARCHIVE_MAX_RESOURCES = 50
export const EXPORT_ARCHIVE_MAX_TOKEN_LENGTH = 128

export interface ExportArchiveRequestResource {
  kind: ExportArchiveKind
  id: string
  ownerToken: string
}

export interface ExportArchiveRequest {
  format: ExportArchiveFormat
  resources: ExportArchiveRequestResource[]
}

export function isExportArchiveFormat(value: unknown): value is ExportArchiveFormat {
  return typeof value === 'string' && (EXPORT_ARCHIVE_FORMATS as readonly string[]).includes(value)
}

export function isExportArchiveKind(value: unknown): value is ExportArchiveKind {
  return typeof value === 'string' && (EXPORT_ARCHIVE_KINDS as readonly string[]).includes(value)
}

/** 生成归档下载文件名（日期取服务器本地日期，YYYYMMDD） */
export function exportArchiveFilename(format: ExportArchiveFormat, date: Date = new Date()): {
  filename: string
  asciiFilename: string
} {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
  return {
    filename: `资源归档-${format.toUpperCase()}-${stamp}.zip`,
    asciiFilename: `colanwrite-archive-${format}-${stamp}.zip`,
  }
}
