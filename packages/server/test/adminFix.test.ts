import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RoomRegistry } from '../src/room.ts'

/**
 * 代码审计发现的两个漏洞的回归测试。
 *
 * 漏洞 1：GET /api/rooms/:code 用 ensure() 会创建房间。
 *   管理员删除房间后，任何人 GET 该短码就能重建出无主房间
 *   （无创建者凭证、无法关闭），成为无法管理的孤儿记录。
 *   修复：改为只查询（registry.get），不存在返回 404。
 *
 * 漏洞 2：删除房间只清注册表，磁盘 .ydoc 残留。
 *   既悄悄占满磁盘，又有「短码复用时旧内容复活」的隐患。
 *   修复：删除时同步 unlink 文件（见 http-api.ts 的 removeRoomFile）。
 */

test('get 不创建房间（只查询）', () => {
  const r = new RoomRegistry()
  assert.equal(r.get('ABC234'), undefined, '未知短码应返回 undefined')
  assert.equal(r.has('ABC234'), false, '不应因此创建房间')
  assert.equal(r.list().length, 0)
})

test('已关闭房间仍可被 get 查到（用于返回 410 而非 404）', () => {
  const r = new RoomRegistry()
  const room = r.allocate('标题', null, 'h')!
  r.close(room.name)
  assert.ok(r.get(room.code), '关闭后记录应保留，便于给出明确提示')
  assert.equal(r.isClosed(room.name), true)
})

test('remove 后 get 返回 undefined（不复用短码身份）', () => {
  const r = new RoomRegistry()
  const room = r.allocate()!
  r.remove(room.name)
  assert.equal(r.get(room.code), undefined)
})

test('remove 后同短码可被重新 allocate（短码池复用）', () => {
  const r = new RoomRegistry()
  const first = r.allocate()!
  const code = first.code
  r.remove(first.name)
  // 直接 ensure 同一短码，应得到一个全新的空房间，而非旧记录
  const again = r.ensure(code)
  assert.ok(again)
  assert.equal(again.passwordHash, null, '新记录不应继承旧口令')
  assert.equal(again.ownerHash, null, '新记录不应继承旧归属')
  assert.equal(again.closed, false, '新记录不应继承关闭状态')
})
