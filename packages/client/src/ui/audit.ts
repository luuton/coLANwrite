import type { AuditEntry, AuditKind, AuditLevel } from '../api/audit.ts'

export const AUDIT_KIND_LABELS: Record<AuditKind, string> = {
  room: '房间',
  collect: '收集表',
  enroll: '选课',
  system: '系统',
}

export const AUDIT_LEVEL_LABELS: Record<AuditLevel, string> = {
  info: '信息',
  warn: '警告',
  error: '错误',
}

const SECRET_KEY = /(password|passwd|pwd|token|secret|authorization|cookie|密码|口令|令牌)/i
const PRIVATE_KEY = /(student|roster|allowlist|credential|identity|body|payload|answer|学号|姓名|名单|身份|正文)/i
const MAX_SUMMARY_VALUE_LENGTH = 160

export interface AuditFilter {
  kind?: AuditKind | 'all' | ''
  query?: string
}

function sanitizeForDisplay(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]'
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForDisplay(item, depth + 1))
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (PRIVATE_KEY.test(key) || (SECRET_KEY.test(key) && typeof item !== 'boolean')) {
        out[key] = '[redacted]'
      } else {
        out[key] = sanitizeForDisplay(item, depth + 1)
      }
    }
    return out
  }
  return value
}

function formatValue(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string') {
    return value.length > MAX_SUMMARY_VALUE_LENGTH
      ? value.slice(0, MAX_SUMMARY_VALUE_LENGTH) + '…'
      : value
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  if (Array.isArray(value)) {
    const parts = value.map((item) => formatValue(item))
    const joined = parts.join(', ')
    return joined.length > MAX_SUMMARY_VALUE_LENGTH
      ? joined.slice(0, MAX_SUMMARY_VALUE_LENGTH) + '…'
      : joined
  }
  if (typeof value === 'object') {
    try {
      const text = JSON.stringify(value)
      if (!text) return '—'
      return text.length > MAX_SUMMARY_VALUE_LENGTH
        ? text.slice(0, MAX_SUMMARY_VALUE_LENGTH) + '…'
        : text
    } catch {
      return '[无法显示]'
    }
  }
  return String(value)
}

/** 生成关键字段摘要；即使服务端已脱敏，客户端仍对敏感键做递归防御性隐藏。 */
export function formatAuditFieldsSummary(entry: AuditEntry): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(entry.fields ?? {})) {
    if (value === undefined) continue
    if (PRIVATE_KEY.test(key) || (SECRET_KEY.test(key) && typeof value !== 'boolean')) {
      parts.push(`${key}=[redacted]`)
      continue
    }
    parts.push(`${key}=${formatValue(sanitizeForDisplay(value))}`)
  }
  return parts.length > 0 ? parts.join(' · ') : '—'
}

/** 按分类与关键字（事件名/级别/短码/字段值，大小写不敏感）过滤已加载记录。 */
export function filterAuditEntries(entries: readonly AuditEntry[], filter: AuditFilter = {}): AuditEntry[] {
  const kind = filter.kind && filter.kind !== 'all' ? filter.kind : null
  const query = (filter.query ?? '').trim().toLowerCase()
  return entries.filter((entry) => {
    if (kind && entry.kind !== kind) return false
    if (!query) return true
    if (entry.event.toLowerCase().includes(query)) return true
    if (entry.kind.toLowerCase().includes(query)) return true
    if (entry.level.toLowerCase().includes(query)) return true
    if (entry.ts.toLowerCase().includes(query)) return true
    if (String(entry.seq).includes(query)) return true
    if ((AUDIT_KIND_LABELS[entry.kind] ?? '').toLowerCase().includes(query)) return true
    for (const [key, value] of Object.entries(entry.fields ?? {})) {
      if (key.toLowerCase().includes(query)) return true
      if (PRIVATE_KEY.test(key) || (SECRET_KEY.test(key) && typeof value !== 'boolean')) continue
      if (formatValue(sanitizeForDisplay(value)).toLowerCase().includes(query)) return true
    }
    return false
  })
}

/** 展示时间：本地 `YYYY-MM-DD HH:mm:ss`；无法解析时原样返回。 */
export function formatAuditTime(ts: string): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return ts || '—'
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
