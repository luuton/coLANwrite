import * as Y from 'yjs'
import {
  COLLECT_ROW_AUTHOR, COLLECT_ROW_CREATED_AT, COLLECT_ROW_DELETED, COLLECT_ROW_ID,
  sanitizeCollectCellValue, sortCollectRows, type CollectColumn,
} from '@colanwrite/shared/collect'

type RowMap = Y.Map<unknown>
interface Shard {
  index: number
  rows: Y.Array<RowMap>
}

export interface CollectRowView {
  key: string
  shardIndex: number
  rowMap: RowMap
  id: string
  createdAt: number
  author: string
  cells: Record<string, string | number | null>
}

function projectRow(rowMap: RowMap, shardIndex: number, id: string, columns: readonly CollectColumn[]): CollectRowView {
  const time = rowMap.get(COLLECT_ROW_CREATED_AT)
  const author = rowMap.get(COLLECT_ROW_AUTHOR)
  const cells: CollectRowView['cells'] = {}
  for (const column of columns) {
    cells[column.id] = sanitizeCollectCellValue(column, rowMap.get(column.id))
  }
  return {
    key: `${shardIndex}:${id}`,
    shardIndex,
    rowMap,
    id,
    createdAt: typeof time === 'number' && Number.isFinite(time) ? time : 0,
    author: typeof author === 'string' ? author : '',
    cells,
  }
}

/** 每个管理会话一份索引。Y.Map 对象是行的身份，跨片同 ID 也能分别更新。 */
export class CollectRowIndex {
  private views: CollectRowView[] = []
  private positions = new Map<RowMap, number>()
  private dirty = new Set<RowMap>()
  private columns: readonly CollectColumn[] | undefined
  private reorder = true

  reset(): void {
    this.views = []
    this.positions.clear()
    this.dirty.clear()
    this.columns = undefined
    this.reorder = true
  }

  watch(rows: Y.Array<RowMap>, notify: () => void): () => void {
    const onRows = (events: Y.YEvent<RowMap | Y.Array<RowMap>>[]) => {
      this.invalidate(events)
      notify()
    }
    rows.observeDeep(onRows)
    if (rows.length) {
      this.reorder = true
      notify()
    }
    return () => rows.unobserveDeep(onRows)
  }

  private invalidate(events: Y.YEvent<RowMap | Y.Array<RowMap>>[]): void {
    for (const event of events) {
      if (!(event instanceof Y.YMapEvent)) {
        // 分片内插入/移除行。新增行的初始值已在 Y.Map 中，无需逐列通知。
        this.reorder = true
        continue
      }
      this.dirty.add(event.target)
      const keys = event.keysChanged
      if (keys.has(COLLECT_ROW_ID) || keys.has(COLLECT_ROW_CREATED_AT) || keys.has(COLLECT_ROW_DELETED)) {
        this.reorder = true
      }
    }
  }

  read(shards: Iterable<Shard>, columns: readonly CollectColumn[]): CollectRowView[] {
    if (this.reorder || this.columns !== columns) {
      const active: CollectRowView[] = []
      for (const { index, rows } of [...shards].sort((a, b) => a.index - b.index)) {
        rows.toArray().forEach((row, i) => {
          if (!(row instanceof Y.Map) || row.get(COLLECT_ROW_DELETED) === true) return
          const rawId = row.get(COLLECT_ROW_ID)
          const id = typeof rawId === 'string' && rawId ? rawId : `row-${index}-${i}`
          const position = this.positions.get(row)
          const old = position === undefined ? undefined : this.views[position]
          const reusable = this.columns === columns && old?.id === id && !this.dirty.has(row)
          active.push(reusable ? old : projectRow(row, index, id, columns))
        })
      }
      this.views = sortCollectRows(active)
      this.positions.clear()
      this.views.forEach((view, i) => this.positions.set(view.rowMap, i))
      this.columns = columns
      this.reorder = false
    } else if (this.dirty.size > 0) {
      // 普通单元格或作者变更无需遍历 Y.Array、排序或重新清洗整表。
      // 新建数组保留上一次 React 渲染持有的快照，同一事务只复制一次。
      let next: CollectRowView[] | undefined
      for (const row of this.dirty) {
        const position = this.positions.get(row)
        if (position === undefined) continue // 已软删除的行
        const { shardIndex, id } = this.views[position]!
        next ??= this.views.slice()
        next[position] = projectRow(row, shardIndex, id, columns)
      }
      if (next) this.views = next
    }
    this.dirty.clear()
    return this.views
  }
}
