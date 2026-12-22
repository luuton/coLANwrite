import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ROOM_IDLE_TTL_MS, RoomRegistry } from '../src/room.ts'

test('ensure 创建房间并可重复获取', () => {
  const r = new RoomRegistry()
  const a = r.ensure('ABC234', '我的房间')
  assert.ok(a)
  assert.equal(a.code, 'ABC234')
  assert.equal(a.title, '我的房间')
  assert.equal(a.kind, 'doc')

  const b = r.ensure('abc-234')   // 归一化后应命中同一个
  assert.equal(b?.code, 'ABC234')
})

test('allocate 支持指定房间类型且默认 doc', () => {
  const r = new RoomRegistry()
  const doc = r.allocate()
  assert.ok(doc)
  assert.equal(doc.kind, 'doc')

  const sheet = r.allocate(undefined, null, null, undefined, 'sheet')
  assert.ok(sheet)
  assert.equal(sheet.kind, 'sheet')
  assert.equal(r.get(sheet.code)?.kind, 'sheet')
})

test('不公开房间不出现在公开列表，但可按短码获取并进入管理列表', () => {
  const r = new RoomRegistry()
  const hidden = r.allocate('隐藏房间', null, 'h', undefined, 'doc', true)!
  const visible = r.allocate('公开房间')!
  assert.equal(hidden.unlisted, true)
  assert.equal(visible.unlisted, false)
  const listed = r.list().map((room) => room.code)
  assert.ok(!listed.includes(hidden.code), '不公开房间不应出现在公开列表')
  assert.ok(listed.includes(visible.code))
  assert.equal(r.get(hidden.code)?.unlisted, true)
  assert.equal(r.adminList().find((room) => room.code === hidden.code)?.unlisted, true)
  assert.equal(r.adminList().find((room) => room.code === visible.code)?.unlisted, false)
  // 后续 ensure（连接建立）不得把它变回公开
  assert.equal(r.ensure(hidden.code)?.unlisted, true)
  assert.ok(!r.list().some((room) => room.code === hidden.code))
})

test('ensure 拒绝非法短码', () => {
  const r = new RoomRegistry()
  assert.equal(r.ensure('ABC23'), null)
  assert.equal(r.ensure('ABC23O'), null)
  assert.equal(r.ensure(''), null)
})

test('文档名等于短码（与前端标识统一）', () => {
  const r = new RoomRegistry()
  const room = r.ensure('XYZ789')
  assert.ok(room)
  assert.equal(room.name, 'XYZ789')
  assert.equal(r.codeOf(room.name), 'XYZ789')
  assert.equal(r.byRoomName(room.name)?.code, 'XYZ789')
})

test('allocate 生成未被占用的短码', () => {
  const r = new RoomRegistry()
  const used = new Set<string>()
  for (let i = 0; i < 50; i++) {
    const room = r.allocate()
    assert.ok(room)
    assert.equal(used.has(room.code), false, '短码不应重复')
    used.add(room.code)
  }
})

test('setUsers 维护在线人数与空闲时间', () => {
  const r = new RoomRegistry()
  const room = r.ensure('RST456')!
  r.setUsers(room.name, 3)
  assert.equal(r.byRoomName(room.name)?.users, 3)
  assert.equal(r.byRoomName(room.name)?.idleSince, null)

  r.setUsers(room.name, 0)
  assert.equal(r.byRoomName(room.name)?.users, 0)
  assert.notEqual(r.byRoomName(room.name)?.idleSince, null)
})

test('list 按更新时间倒序', () => {
  const r = new RoomRegistry()
  const a = r.ensure('AAA222')!
  const b = r.ensure('BBB333')!
  // 人为调整更新时间，验证排序
  b.updatedAt = a.updatedAt + 1000
  const list = r.list()
  assert.equal(list[0]!.code, 'BBB333')
  assert.equal(list[1]!.code, 'AAA222')
})

test('sweep 回收长时间空闲的房间', () => {
  const r = new RoomRegistry()
  const room = r.ensure('CCC444')!
  r.setUsers(room.name, 0)
  // 把空闲起点调到很久以前
  r.byRoomName(room.name)!.idleSince = Date.now() - 31 * 60 * 1000
  const removed = r.sweep()
  assert.equal(removed, 1)
  assert.equal(r.byRoomName(room.name), undefined)
})

test('sweep 不回收仍在使用的房间', () => {
  const r = new RoomRegistry()
  const room = r.ensure('DDD555')!
  r.setUsers(room.name, 2)
  assert.equal(r.sweep(), 0)
  assert.ok(r.byRoomName(room.name))
})

test('新建但从未连接的未使用房间从创建时间起计空闲，超时后可被 sweep 回收', () => {
  const r = new RoomRegistry()
  const room = r.ensure('EEE666')!
  assert.equal(room.users, 0)
  assert.equal(room.idleSince, null)
  // 未超过 TTL 不回收；在线房间即使 createdAt 很旧也不回收。
  assert.equal(r.sweep(room.createdAt + ROOM_IDLE_TTL_MS), 0)
  assert.ok(r.byRoomName(room.name))
  // 从未使用房间超时后释放注册表名额。
  assert.equal(r.sweep(room.createdAt + ROOM_IDLE_TTL_MS + 1), 1)
  assert.equal(r.has(room.name), false)
  assert.equal(r.get(room.code), undefined)
})

test('在线房间不按创建时间回收，断开后的空闲时间才决定回收', () => {
  const r = new RoomRegistry()
  const room = r.ensure('FFF777')!
  r.setUsers(room.name, 2)
  assert.equal(r.sweep(room.createdAt + ROOM_IDLE_TTL_MS + 1), 0)
  r.setUsers(room.name, 0)
  const disconnectedAt = room.idleSince!
  assert.equal(r.sweep(disconnectedAt + ROOM_IDLE_TTL_MS), 0)
  assert.equal(r.sweep(disconnectedAt + ROOM_IDLE_TTL_MS + 1), 1)
  assert.equal(r.has(room.name), false)
})
