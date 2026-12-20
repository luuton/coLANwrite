import { createRequire } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  COLLECT_ROW_AUTHOR, COLLECT_ROW_CREATED_AT, COLLECT_ROW_DELETED, COLLECT_ROW_ID,
  type CollectRowData,
} from '@colanwrite/shared/collect'
import { DATA_DIR } from './data-dir.ts'
import { replaceFileSync } from './enroll-store.ts'
import { CollectPersistenceError } from './forms-store.ts'
import { logger } from './logger.ts'

const log = logger.child('collect-rows')
const require = createRequire(import.meta.url)
// 与 Hocuspocus 共用 CJS Yjs 实例
const Y = require('yjs') as typeof import('yjs')

const DISK_SNAPSHOT_CACHE_MAX = 64
/** 按文档名缓存最近一次解析成功的磁盘行快照；键为版本（mtimeMs:size），避免统计时重复解析 .ydoc */
const diskSnapshotCache = new Map<string, { version: string; rows: CollectRowData[] }>()
const activeSnapshotCache = new WeakMap<object, CollectRowsSnapshot>()
let activeRevision = 0

/** 先刷盘再同目录原子替换。失败时保留上一版，并沿用 Windows 短暂占用重试。 */
export function storeCollectDocument(docName: string, doc: InstanceType<typeof Y.Doc>): void {
  const file = join(DATA_DIR, `${encodeURIComponent(docName)}.ydoc`)
  const temp = `${file}.${randomUUID()}.tmp`
  let ownsTemp = false
  try {
    const bytes = Y.encodeStateAsUpdate(doc)
    const fd = openSync(temp, 'wx', 0o600)
    ownsTemp = true
    try {
      writeFileSync(fd, bytes)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    replaceFileSync(temp, file)
    ownsTemp = false
    diskSnapshotCache.delete(docName)
  } catch (cause) {
    throw new CollectPersistenceError('收集表分片写入失败', { cause })
  } finally {
    if (ownsTemp) {
      try { unlinkSync(temp) } catch { /* 保留原始错误 */ }
    }
  }
}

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
 * 纯删除（例如清空可选列）不会递增 Yjs 状态向量。按 update 失效，
 * 并给新快照附加进程内序号，让上层汇总也能识别这种变更。
 */
function readActiveSnapshot(
  activeDoc: { getArray(name: string): unknown },
): CollectRowsSnapshot {
  if (!(activeDoc instanceof Y.Doc)) {
    const rows = readCollectRowsFromDoc(activeDoc)
    return { rows, version: `rows:${fingerprintRows(rows)}` }
  }
  const cached = activeSnapshotCache.get(activeDoc)
  if (cached) return cached
  const stateVector = Y.encodeStateVector(activeDoc)
  const version = `sv:${Buffer.from(stateVector).toString('base64url')}:${++activeRevision}`
  const snapshot = { rows: readCollectRowsFromDoc(activeDoc), version }
  activeSnapshotCache.set(activeDoc, snapshot)
  activeDoc.once('update', () => activeSnapshotCache.delete(activeDoc))
  return snapshot
}

/**
 * 读取分片行快照并附带便宜可比较的版本号，供 CollectService 按版本缓存行与汇总统计：
 * - 活跃文档：状态向量和快照序号，未变化时可跳过重新汇总。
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
    diskSnapshotCache.delete(docName)
    return { rows: [], version: 'error:stat' }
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
