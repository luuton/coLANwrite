import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RoomRegistry } from '../src/room.ts'

test('setTitle 修改标题并更新时间', async () => {
  const r = new RoomRegistry()
  const room = r.allocate('原标题')!
  const before = room.updatedAt
  await new Promise((res) => setTimeout(res, 5))
  assert.equal(r.setTitle(room.name, '新标题'), true)
  assert.equal(r.get(room.code)?.title, '新标题')
  assert.ok(r.get(room.code)!.updatedAt >= before, '更新时间应刷新')
})

test('setTitle 截断超长标题', () => {
  const r = new RoomRegistry()
  const room = r.allocate('短')!
  r.setTitle(room.name, 'x'.repeat(200))
  assert.equal(r.get(room.code)?.title.length, 80)
})

test('setTitle 对未知房间返回 false', () => {
  const r = new RoomRegistry()
  assert.equal(r.setTitle('NOTEXIST', '标题'), false)
})

test('setTitle 不影响口令与归属', () => {
  const r = new RoomRegistry()
  const room = r.allocate('标题', 'pw-hash', 'owner-hash')!
  r.setTitle(room.name, '改过的')
  const after = r.get(room.code)!
  assert.equal(after.passwordHash, 'pw-hash')
  assert.equal(after.ownerHash, 'owner-hash')
})

test('setTitle 不改动其他房间', () => {
  const r = new RoomRegistry()
  const a = r.allocate('A')!
  const b = r.allocate('B')!
  r.setTitle(a.name, 'A改')
  assert.equal(r.get(b.code)?.title, 'B', '未操作房间的标题不应变化')
})
