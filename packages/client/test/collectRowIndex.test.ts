import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as Y from 'yjs'
import { type CollectColumn } from '@colanwrite/shared/collect'
import { CollectRowIndex } from '../src/ui/Collect/collectRowIndex.ts'
import { createSummaryRefresh } from '../src/ui/Collect/summaryRefresh.ts'

const columns: CollectColumn[] = [
  { id: 'c1', label: '姓名', type: 'text' },
  { id: 'c2', label: '成绩', type: 'number' },
]

function shard(index: number) {
  const doc = new Y.Doc()
  return { doc, index, rows: doc.getArray<Y.Map<unknown>>('rows') }
}

function row(id: string, time: number) {
  return new Y.Map<unknown>([['_id', id], ['_createdAt', time], ['c1', '甲'], ['c2', 70]])
}

test('5000 行跨片表格：一次编辑只重读目标行，其他行与旧快照不变', (t) => {
  const shards = [shard(0), shard(1)]
  const index = new CollectRowIndex()
  let notifications = 0
  for (const part of shards) {
    part.rows.push(Array.from({ length: 2500 }, (_, i) => row(String(i), 2 * i + part.index)))
    const off = index.watch(part.rows, () => notifications++)
    t.after(() => { off(); part.doc.destroy() })
  }
  const first = index.read(shards, columns)
  assert.equal(first.length, 5000)
  assert.equal(index.read(shards, columns), first)
  const target = first[4001]!.rowMap
  notifications = 0
  for (const part of shards) {
    t.mock.method(part.rows, 'toArray', () => assert.fail('普通编辑不应遍历分片'))
  }
  shards[1]!.doc.transact(() => {
    target.set('c2', 98)
    target.set('_author', '乙')
  })
  assert.equal(notifications, 1)
  const next = index.read(shards, columns)
  assert.notEqual(next, first)
  assert.equal(first[4001]!.cells.c2, 70)
  assert.equal(next[4001]!.cells.c2, 98)
  assert.equal(next[4001]!.author, '乙')
  assert.equal(next.filter((view, i) => view !== first[i]).length, 1)
  assert.equal(index.read(shards, columns), next)
})

test('插入、排序键变更、软删除、物理删除和列类型变更均刷新正确的视图', (t) => {
  const part = shard(0)
  const index = new CollectRowIndex()
  const off = index.watch(part.rows, () => {})
  t.after(() => { off(); part.doc.destroy() })
  const read = () => index.read([part], columns)
  const a = row('a', 1)
  const b = row('b', 1)
  const missingId = row('', 0)
  part.rows.push([b, a, missingId])
  const before = read()
  assert.deepEqual(before.map((v) => v.id), ['row-0-2', 'a', 'b'])
  part.doc.transact(() => {
    part.rows.insert(0, [row('c', 1)])
    a.set('c1', '乙')
  })
  const inserted = read()
  assert.deepEqual(inserted.map((v) => v.id), ['row-0-3', 'a', 'b', 'c'])
  assert.equal(inserted[1]!.cells.c1, '乙')
  assert.equal(inserted[2], before[2])
  a.set('_id', 'z')
  assert.deepEqual(read().map((v) => v.id), ['row-0-3', 'b', 'c', 'z'])
  b.set('_createdAt', 2)
  assert.deepEqual(read().map((v) => v.id), ['row-0-3', 'c', 'z', 'b'])
  b.set('_deleted', true)
  const deleted = read()
  assert.equal(deleted.length, 3)
  b.set('c2', 95)
  assert.equal(read(), deleted)
  b.delete('_deleted')
  assert.equal(read()[3]!.cells.c2, 95)
  part.rows.delete(0)
  assert.deepEqual(read().map((v) => v.id), ['row-0-2', 'z', 'b'])
  const updated = index.read([part], [{ id: 'c2', label: '备注', type: 'text' }])
  assert.deepEqual(updated[2]!.cells, { c2: '95' })
})

test('远端事务会更新已加载的分片，切换会话后旧表不再触发通知', (t) => {
  const remote = shard(0)
  const local = shard(0)
  t.after(() => { remote.doc.destroy(); local.doc.destroy() })
  const index = new CollectRowIndex()
  let updates = 0
  const off = index.watch(local.rows, () => updates++)
  const sync = () => Y.applyUpdate(local.doc, Y.encodeStateAsUpdate(remote.doc))
  const a = row('a', 1)
  remote.rows.push([a])
  sync()
  assert.equal(index.read([local], columns)[0]!.cells.c2, 70)
  a.set('c2', 99)
  sync()
  assert.equal(index.read([local], columns)[0]!.cells.c2, 99)
  off()
  index.reset()
  a.set('c2', 100)
  sync()
  assert.equal(updates, 2)
  assert.deepEqual(index.read([], columns), [])
})

test('汇总刷新不会被连续输入无限推迟，慢请求期间的变更合并补刷', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let calls = 0
  let resolve!: () => void
  const refresh = createSummaryRefresh(() => {
    calls++
    return new Promise<void>((done) => { resolve = done })
  }, () => false)
  for (let i = 0; i < 8; i++) {
    refresh.schedule()
    t.mock.timers.tick(100)
  }
  assert.equal(calls, 1)
  refresh.schedule()
  refresh.schedule()
  t.mock.timers.tick(2000)
  assert.equal(calls, 1)
  resolve()
  await Promise.resolve()
  t.mock.timers.tick(800)
  assert.equal(calls, 2)
  resolve()
  refresh.cancel()
})

test('汇总在后台暂停，回到前台后可补刷，手动刷新和退出都会清除计时器', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let hidden = false
  let calls = 0
  const refresh = createSummaryRefresh(async () => { calls++ }, () => hidden)
  refresh.schedule()
  hidden = true
  t.mock.timers.tick(1000)
  assert.equal(calls, 0)
  hidden = false
  refresh.onVisibilityChange()
  t.mock.timers.tick(800)
  assert.equal(calls, 1)
  await Promise.resolve()
  refresh.schedule()
  await refresh.now()
  t.mock.timers.tick(800)
  assert.equal(calls, 2)
  refresh.schedule()
  refresh.cancel()
  t.mock.timers.tick(800)
  assert.equal(calls, 2)
})
