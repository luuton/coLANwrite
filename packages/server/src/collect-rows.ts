import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  COLLECT_ROW_AUTHOR, COLLECT_ROW_CREATED_AT, COLLECT_ROW_DELETED, COLLECT_ROW_ID,
  type CollectRowData,
} from '@colanwrite/shared/collect'
import { DATA_DIR } from './data-dir.ts'
import { logger } from './logger.ts'

const log = logger.child('collect-rows')
const require = createRequire(import.meta.url)
// 与 Hocuspocus 共用 CJS Yjs 实例；仅用于统计/汇总读取，不写回文档
const Y = require('yjs') as typeof import('yjs')

const DISK_SNAPSHOT_CACHE_MAX = 64
/** 按文档名缓存最近一次解析成功的磁盘行快照；键为版本（mtimeMs:size），避免统计时重复解析 .ydoc */
const diskSnapshotCache = new Map<string, { version: string; rows: CollectRowData[] }>()
/** 按活跃 Y.Doc 对象缓存最近一次状态向量对应的行；状态向量不变时跳过重新遍历 Y.Array */
const activeSnapshotCache = new WeakMap<object, { version: string; rows: CollectRowData[] }>()

interface YMapLike {
  get(key: string): unknown
  forEach(fn: (value: unknown, key: string) => void): void
}

/** 从任意兼容 Y.Doc 的对象读取未删除的行；列值只接受标量，复杂值忽略 */
export function readCollectRowsFromDoc(doc: { getArray(name: string): unknown }): CollectRowData[] {
  let rawRows: unknown
  try {
    rawRows = doc.getArray('rows')
  } catch {
    return []
  }
  const array = rawRows as { toArray?: () => unknown[] }
  if (typeof array?.toArray !== 'function') return []
  let items: unknown[]
  try {
    items = array.toArray()
  } catch {
    return []
  }
  const out: CollectRowData[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const row = item as YMapLike
    if (typeof row.get !== 'function' || typeof row.forEach !== 'function') continue
    if (row.get(COLLECT_ROW_DELETED) === true) continue
    const idValue = row.get(COLLECT_ROW_ID)
    const createdAtValue = row.get(COLLECT_ROW_CREATED_AT)
    const authorValue = row.get(COLLECT_ROW_AUTHOR)
    const cells: Record<string, string | number | null> = {}
    row.forEach((value, key) => {
      if (key.startsWith('_')) return
      if (value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) {
        cells[key] = value
      }
    })
    out.push({
      id: typeof idValue === 'string' ? idValue : '',
      createdAt: typeof createdAtValue === 'number' && Number.isFinite(createdAtValue) ? createdAtValue : 0,
      author: typeof authorValue === 'string' ? authorValue : '',
      cells,
    })
  }
  return out
}

/**
 * 读取分片行数据：分片正被 Hocuspocus 持有内存文档时直接用活跃文档（实时），
 * 否则回退到 DATA_DIR 下的 <encodeURIComponent(docName)>.ydoc（可能有防抖延迟）。
 */
export function readCollectRows(docName: string, activeDoc?: { getArray(name: string): unknown } | null): CollectRowData[] {
  if (activeDoc) return readCollectRowsFromDoc(activeDoc)
  const file = join(DATA_DIR, `${encodeURIComponent(docName)}.ydoc`)
  if (!existsSync(file)) return []
  let doc: InstanceType<typeof Y.Doc> | null = null
  try {
    doc = new Y.Doc()
    Y.applyUpdate(doc, new Uint8Array(readFileSync(file)))
    return readCollectRowsFromDoc(doc)
  } catch (error) {
    log.warn('read-failed', { doc: docName, error })
    return []
  } finally {
    try { doc?.destroy() } catch { /* 清理失败不影响读取结果 */ }
  }
}

export interface CollectRowsSnapshot {
  rows: CollectRowData[]
  version: string
}

function fingerprintRows(rows: readonly CollectRowData[]): string {
  return createHash('sha256').update(JSON.stringify(rows)).digest('base64url')
}

/**
 * 活跃文档版本：基于 Yjs 状态向量（文档每次变更都会改变），避免服务层重复解析行。
 * 若传入对象不是标准 Y.Doc（如测试替身），回退到行内容指纹。
 */
function readActiveSnapshot(
  activeDoc: { getArray(name: string): unknown },
): CollectRowsSnapshot {
  try {
    const stateVector = Y.encodeStateVector(activeDoc as InstanceType<typeof Y.Doc>)
    const version = `sv:${Buffer.from(stateVector).toString('base64url')}`
    const cached = activeSnapshotCache.get(activeDoc as object)
    if (cached && cached.version === version) return { rows: cached.rows, version }
    const rows = readCollectRowsFromDoc(activeDoc)
    activeSnapshotCache.set(activeDoc as object, { rows, version })
    return { rows, version }
  } catch (error) {
    log.warn('state-vector-failed', { error })
    const rows = readCollectRowsFromDoc(activeDoc)
    return { rows, version: `rows:${fingerprintRows(rows)}` }
  }
}

/**
 * 读取分片行快照并附带便宜可比较的版本号，供 CollectService 按版本缓存行与汇总统计：
 * - 活跃文档：状态向量 base64url；未变化时可跳过重新汇总。
 * - 磁盘 .ydoc：文件 stat 的 `mtimeMs:size`；按版本缓存解析后的行，stat 不变不重复读盘/解析。
 * - 文件不存在：rows 为空、版本 'missing'。
 * - 读取/解析异常：记录告警并返回安全空快照；版本带 `error:` 前缀，服务层据此不缓存失败结果。
 */
export function readCollectRowsSnapshot(
  docName: string,
  activeDoc?: { getArray(name: string): unknown } | null,
): CollectRowsSnapshot {
  if (activeDoc) return readActiveSnapshot(activeDoc)
  const file = join(DATA_DIR, `${encodeURIComponent(docName)}.ydoc`)
  let stat: ReturnType<typeof statSync> | undefined
  try {
    stat = statSync(file, { throwIfNoEntry: false })
  } catch (error) {
    log.warn('stat-failed', { doc: docName, error })
  }
  if (!stat) {
    diskSnapshotCache.delete(docName)
    return { rows: [], version: 'missing' }
  }
  const version = `${stat.mtimeMs}:${stat.size}`
  const cached = diskSnapshotCache.get(docName)
  if (cached && cached.version === version) {
    // 刷新 LRU 次序
    diskSnapshotCache.delete(docName)
    diskSnapshotCache.set(docName, cached)
    return { rows: cached.rows, version }
  }
  let doc: InstanceType<typeof Y.Doc> | null = null
  try {
    doc = new Y.Doc()
    Y.applyUpdate(doc, new Uint8Array(readFileSync(file)))
    const rows = readCollectRowsFromDoc(doc)
    if (!diskSnapshotCache.has(docName) && diskSnapshotCache.size >= DISK_SNAPSHOT_CACHE_MAX) {
      const oldest = diskSnapshotCache.keys().next().value
      if (oldest !== undefined) diskSnapshotCache.delete(oldest)
    }
    diskSnapshotCache.delete(docName)
    diskSnapshotCache.set(docName, { version, rows })
    return { rows, version }
  } catch (error) {
    log.warn('snapshot-read-failed', { doc: docName, error })
    diskSnapshotCache.delete(docName)
    return { rows: [], version: `error:${version}` }
  } finally {
    try { doc?.destroy() } catch { /* 清理失败不影响读取结果 */ }
  }
}
