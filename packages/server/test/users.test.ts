import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RoomRegistry } from '../src/room.ts'

/**
 * 回归测试：房间在线人数必须是真实值。
 *
 * 背景（实测发现的 bug）：
 * registry.setUsers() 有定义但从未被调用，/api/rooms 的 users 永远为 0。
 * 另一个更隐蔽的问题：注册表的键是 `room-${code}`，而前端直接用短码作为
 * 文档名，两者对不上，即便调用了 setUsers 也更新不到正确的记录。
 * 现已统一为「文档名 = 短码」。
 */

test('文档名与短码一致（修复前后端标识不一致）', () => {
  const r = new RoomRegistry()
  const room = r.ensure('ABC234')
  assert.ok(room)
  assert.equal(room.name, 'ABC234', '文档名应等于短码')
  assert.equal(room.code, 'ABC234')
})

test('setUsers 用短码作为键可以命中记录', () => {
  const r = new RoomRegistry()
  r.ensure('XYZ789')
  // 服务端回调传来的是文档名，也就是短码本身
  r.setUsers('XYZ789', 3)
  assert.equal(r.list().find(x => x.code === 'XYZ789')?.users, 3)
})

test('人数归零时记录空闲起点（供回收使用）', () => {
  const r = new RoomRegistry()
  const room = r.ensure('QWE567')!
  r.setUsers(room.name, 2)
  assert.equal(r.byRoomName(room.name)?.idleSince, null)
  r.setUsers(room.name, 0)
  assert.notEqual(r.byRoomName(room.name)?.idleSince, null)
})

test('未知文档名不会创建幽灵记录', () => {
  const r = new RoomRegistry()
  const before = r.list().length
  r.setUsers('NOT-EXIST', 5)
  assert.equal(r.list().length, before)
})
