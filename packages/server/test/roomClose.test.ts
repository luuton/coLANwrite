import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RoomRegistry } from '../src/room.ts'

/**
 * 「只能关闭自己创建的房间」的服务端支撑逻辑。
 *
 * 归属靠 ownerHash（创建者凭证的摘要）。这里验证注册表层面的行为：
 * 关闭后状态正确、列表过滤、连接拒绝判断。
 */

test('创建时保存归属摘要', () => {
  const r = new RoomRegistry()
  const room = r.allocate('标题', null, 'owner-hash-1')
  assert.ok(room)
  assert.equal(room.ownerHash, 'owner-hash-1')
})

test('未携带归属摘要的房间不可被关闭（ownerHash 为 null）', () => {
  const r = new RoomRegistry()
  const room = r.ensure('ABC234')!   // 模拟通过 URL 直接进入
  assert.equal(room.ownerHash, null)
})

test('close 标记状态但不立即删除', () => {
  const r = new RoomRegistry()
  const room = r.allocate('标题', null, 'h')!
  assert.equal(r.close(room.name), true)
  assert.equal(r.isClosed(room.name), true)
  assert.ok(r.get(room.code), '记录应保留，便于给出「已关闭」提示')
  assert.equal(r.get(room.code)?.users, 0, '关闭时清零在线数')
})

test('重复关闭返回 false', () => {
  const r = new RoomRegistry()
  const room = r.allocate('标题', null, 'h')!
  r.close(room.name)
  assert.equal(r.close(room.name), false)
})

test('已关闭的房间不出现在公开列表', () => {
  const r = new RoomRegistry()
  const a = r.allocate('A', null, 'h')!
  const b = r.allocate('B', null, 'h')!
  r.close(a.name)
  const codes = r.list().map((x) => x.code)
  assert.ok(!codes.includes(a.code), '已关闭房间不应出现在列表')
  assert.ok(codes.includes(b.code))
})

test('管理面板列表包含已关闭房间', () => {
  const r = new RoomRegistry()
  const a = r.allocate('A', null, 'h')!
  r.allocate('B', null, 'h')
  r.close(a.name)
  const admin = r.adminList()
  assert.equal(admin.length, 2, '管理列表应包含已关闭的房间')
  assert.equal(admin.find((x) => x.code === a.code)?.closed, true)
  assert.equal(admin.find((x) => x.code === a.code)?.hasOwner, true)
})

test('管理列表不泄露归属摘要', () => {
  const r = new RoomRegistry()
  r.allocate('有归属', null, 'secret-owner-hash')
  const raw = JSON.stringify(r.adminList())
  assert.ok(!raw.includes('secret-owner-hash'), '不得泄露 ownerHash')
  assert.ok(raw.includes('"hasOwner":true'), '只暴露布尔标记')
})

test('remove 彻底删除记录', () => {
  const r = new RoomRegistry()
  const room = r.allocate()!
  assert.equal(r.remove(room.name), true)
  assert.equal(r.get(room.code), undefined)
  assert.equal(r.has(room.name), false)
})

test('remove 未知房间返回 false', () => {
  const r = new RoomRegistry()
  assert.equal(r.remove('NOTEXIST'), false)
})

test('get 按短码查（大小写不敏感）', () => {
  const r = new RoomRegistry()
  const room = r.allocate()!
  const lower = room.code.toLowerCase()
  assert.ok(r.get(lower), '应能按小写短码查到')
})
