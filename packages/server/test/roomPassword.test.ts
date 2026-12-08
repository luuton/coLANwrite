import { test } from 'node:test'
import assert from 'node:assert/strict'
import { RoomRegistry } from '../src/room.ts'

/**
 * 回归测试：房间口令必须在注册表中真正保存并可查询。
 *
 * 踩过的坑：ensure() 里把 passwordHash 写死成 null，
 * 导致 allocate(title, hash) 传入的摘要被静默丢弃，
 * 表现为「创建时显示 hasPassword:true 但连接时 stored=null」，
 * 鉴权形同虚设。
 */

test('allocate 传入的口令摘要被保存', () => {
  const r = new RoomRegistry()
  const room = r.allocate('标题', 'hash-abc')
  assert.ok(room)
  assert.equal(room.passwordHash, 'hash-abc')
  assert.equal(r.passwordOf(room.name), 'hash-abc')
})

test('ensure 传入的口令摘要被保存', () => {
  const r = new RoomRegistry()
  const room = r.ensure('ABC234', '标题', 'hash-xyz')
  assert.equal(room?.passwordHash, 'hash-xyz')
})

test('后续 ensure 不覆盖已有口令', () => {
  const r = new RoomRegistry()
  const room = r.allocate('标题', 'original-hash')!
  // 模拟连接建立时的 ensure 调用（不传 hash）
  r.ensure(room.name)
  r.ensure(room.name, '新标题')
  assert.equal(r.passwordOf(room.name), 'original-hash', '口令不应被无参 ensure 清空')
  assert.equal(r.byRoomName(room.name)?.title, '新标题', '标题应可更新')
})

test('公开房间的 passwordOf 返回 null', () => {
  const r = new RoomRegistry()
  const room = r.allocate('公开')
  assert.equal(room?.passwordHash, null)
  assert.equal(r.passwordOf(room!.name), null)
})

test('setPassword 可修改与清除口令', () => {
  const r = new RoomRegistry()
  const room = r.allocate('标题')!
  assert.equal(r.setPassword(room.name, 'new-hash'), true)
  assert.equal(r.passwordOf(room.name), 'new-hash')
  assert.equal(r.setPassword(room.name, null), true)
  assert.equal(r.passwordOf(room.name), null)
})

test('未知房间的 passwordOf 返回 null', () => {
  const r = new RoomRegistry()
  assert.equal(r.passwordOf('NOTEXIST'), null)
})

test('has 正确判断房间是否存在', () => {
  const r = new RoomRegistry()
  const room = r.allocate()!
  assert.equal(r.has(room.name), true)
  assert.equal(r.has('NOTEXIST'), false)
})

test('list 返回 hasPassword 但绝不含摘要', () => {
  const r = new RoomRegistry()
  r.allocate('有口令', 'secret-hash')
  r.allocate('公开')
  const list = r.list()
  const locked = list.find(x => x.hasPassword)
  const open = list.find(x => !x.hasPassword)
  assert.ok(locked, '应有带口令的房间')
  assert.ok(open, '应有公开房间')
  // 序列化后不应出现摘要
  const raw = JSON.stringify(list)
  assert.ok(!raw.includes('secret-hash'), '列表不得泄露口令摘要')
})
