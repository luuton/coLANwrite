import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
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
