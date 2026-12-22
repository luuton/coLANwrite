import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOM_IDLE_TTL_MS, RoomRegistry } from '../src/room.ts'
import { RoomPersistenceError } from '../src/room-store.ts'

const PASSWORD_HASH = 'a'.repeat(64)
const OWNER_HASH = 'b'.repeat(64)

function workspace(t: TestContext): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-room-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, file: join(dir, 'rooms.json') }
}

test('重启恢复标题、口令和创建者归属，在线人数归零且不写入文件', (t) => {
  const { file } = workspace(t)
  const first = new RoomRegistry()
  assert.deepEqual(first.enablePersistence(file), { restored: 0, orphanedDocuments: 0 })
  const room = first.ensure('ABC234', '原标题', PASSWORD_HASH, OWNER_HASH)!
  first.setTitle(room.name, '协作笔记')
  first.setUsers(room.name, 3)

  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.version, 3)
  assert.equal(saved.rooms[0].kind, 'doc')
  assert.equal(saved.rooms[0].unlisted, false)
  assert.equal('users' in saved.rooms[0], false)

  const second = new RoomRegistry()
  assert.equal(second.enablePersistence(file).restored, 1)
  const restored = second.get(room.code)!
  assert.equal(restored.title, '协作笔记')
  assert.equal(restored.passwordHash, PASSWORD_HASH)
  assert.equal(restored.ownerHash, OWNER_HASH)
  assert.equal(restored.createdAt, room.createdAt)
  assert.equal(restored.users, 0)
  assert.ok(restored.idleSince !== null, '重启前在线的房间应重新开始空闲计时')
  assert.equal(second.list()[0]!.hasPassword, true)
})

test('关闭状态在重启后保留，不因 ensure 或人数事件而开放', (t) => {
  const { file } = workspace(t)
  const first = new RoomRegistry()
  first.enablePersistence(file)
  const room = first.ensure('ABC234', '已结束', PASSWORD_HASH, OWNER_HASH)!
  first.close(room.name)
  const closedAt = room.closedAt

  const second = new RoomRegistry()
  second.enablePersistence(file)
  second.ensure(room.code)
  second.setUsers(room.name, 0)
  assert.equal(second.isClosed(room.name), true)
  assert.equal(second.get(room.code)!.closedAt, closedAt)
  assert.equal(second.get(room.code)!.passwordHash, PASSWORD_HASH)
  assert.equal(second.list().length, 0)
})

test('修改口令与删除记录均落盘，删除后不会在重启时复活', (t) => {
  const { file } = workspace(t)
  const first = new RoomRegistry()
  first.enablePersistence(file)
  first.ensure('ABC234', 'A', PASSWORD_HASH, OWNER_HASH)
  first.ensure('DEF567', 'B')
  first.setPassword('ABC234', null)
  first.remove('DEF567')

  const second = new RoomRegistry()
  second.enablePersistence(file)
  assert.equal(second.passwordOf('ABC234'), null)
  assert.equal(second.has('DEF567'), false)
  assert.equal(second.get('ABC234')!.ownerHash, OWNER_HASH)
})

test('空闲回收只移除无文档的房间，有文档的房间保留登记与数据', (t) => {
  const { dir, file } = workspace(t)
  const first = new RoomRegistry()
  first.enablePersistence(file)
  first.ensure('ABC234')
  first.setUsers('ABC234', 0)
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  saved.rooms[0].idleSince = Date.now() - 31 * 60_000
  writeFileSync(file, JSON.stringify(saved))
  writeFileSync(join(dir, 'ABC234.ydoc'), 'legacy-document')

  const second = new RoomRegistry()
  second.enablePersistence(file)
  const empty = second.ensure('DEF234')!
  assert.equal(second.sweep(empty.createdAt + ROOM_IDLE_TTL_MS + 1), 1)
  assert.equal(second.has('DEF234'), false)
  assert.equal(second.has('ABC234'), true)

  const third = new RoomRegistry()
  assert.equal(third.enablePersistence(file).orphanedDocuments, 0)
  assert.equal(third.has('ABC234'), true)
  assert.equal(third.has('DEF234'), false)
  assert.equal(third.hasOrphanedDocument('ABC234'), false)
  assert.equal(readFileSync(join(dir, 'ABC234.ydoc'), 'utf8'), 'legacy-document')
})

test('历史文档无元数据时保留文件并报告数量，不推断口令或自动开放', (t) => {
  const { dir, file } = workspace(t)
  writeFileSync(join(dir, 'ABC234.ydoc'), 'old-content')
  const registry = new RoomRegistry()
  assert.deepEqual(registry.enablePersistence(file), { restored: 0, orphanedDocuments: 1 })
  assert.equal(registry.hasOrphanedDocument('ABC234'), true)
  assert.equal(registry.hasOrphanedDocument('DEF567'), false)
  assert.equal(registry.ensure('ABC234'), null)
  assert.equal(registry.list().length, 0)
  assert.equal(readFileSync(join(dir, 'ABC234.ydoc'), 'utf8'), 'old-content')
})

test('新房间与恢复的已知房间不会被误认为孤立文档', (t) => {
  const { dir, file } = workspace(t)
  const first = new RoomRegistry()
  first.enablePersistence(file)
  first.ensure('ABC234', '有元数据', PASSWORD_HASH, OWNER_HASH)
  writeFileSync(join(dir, 'ABC234.ydoc'), 'existing-content')
  writeFileSync(join(dir, 'room-DEF567.ydoc'), 'old-name-content')
  const second = new RoomRegistry()
  second.enablePersistence(file)
  assert.equal(second.hasOrphanedDocument('ABC234'), false)
  assert.equal(second.hasOrphanedDocument('room-DEF567'), true, '旧版文档名也不能匿名开放')
  assert.equal(second.ensure('DEF567')?.name, 'DEF567', '没有同名历史文档的新短码仍可创建')
})

test('损坏、未知版本和字段缺失均拒绝启动，绝不覆盖原注册表', (t) => {
  const { file } = workspace(t)
  const validLegacyRoom = {
    code: 'ABC234', name: 'ABC234', title: '合法记录',
    createdAt: 1000, updatedAt: 2000, idleSince: null,
    passwordHash: null, ownerHash: null, closed: false, closedAt: null,
  }
  const invalid = [
    '{broken-json',
    JSON.stringify({ version: 4, rooms: [] }),
    JSON.stringify({ version: 1, rooms: [{ code: 'ABC234' }] }),
    JSON.stringify({ version: 2, rooms: [validLegacyRoom] }),
    JSON.stringify({ version: 3, rooms: [validLegacyRoom] }),
    JSON.stringify({ version: 1, rooms: [{ ...validLegacyRoom, kind: 'slides' }] }),
    JSON.stringify({ version: 2, rooms: [{ ...validLegacyRoom, kind: 'slides' }] }),
    JSON.stringify({ version: 2, rooms: [{ ...validLegacyRoom, kind: null }] }),
    JSON.stringify({ version: 3, rooms: [{ ...validLegacyRoom, kind: 'doc' }] }),
    JSON.stringify({ version: 3, rooms: [{ ...validLegacyRoom, kind: 'doc', unlisted: 'yes' }] }),
  ]
  for (const content of invalid) {
    writeFileSync(file, content)
    const registry = new RoomRegistry()
    assert.throws(() => registry.enablePersistence(file), RoomPersistenceError)
    assert.equal(registry.list().length, 0)
    assert.equal(readFileSync(file, 'utf8'), content)
  }
})

test('版本 1 缺少 kind 的记录加载为 doc，并按版本 3 写回', (t) => {
  const { file } = workspace(t)
  const legacyRoom = {
    code: 'ABC234', name: 'ABC234', title: '旧版房间',
    createdAt: 1000, updatedAt: 2000, idleSince: null,
    passwordHash: null, ownerHash: null, closed: false, closedAt: null,
  }
  writeFileSync(file, JSON.stringify({ version: 1, rooms: [legacyRoom] }))
  const registry = new RoomRegistry()
  assert.equal(registry.enablePersistence(file).restored, 1)
  assert.equal(registry.get('ABC234')!.kind, 'doc')
  assert.equal(registry.get('ABC234')!.unlisted, false)
  assert.equal(registry.list()[0]!.kind, 'doc')

  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.version, 3)
  assert.equal(saved.rooms[0].kind, 'doc')
  assert.equal(saved.rooms[0].unlisted, false)
})

test('版本 2 缺少 unlisted 的记录按公开在列表加载，并按版本 3 写回', (t) => {
  const { file } = workspace(t)
  const v2Room = {
    code: 'ABC234', name: 'ABC234', title: 'v2 房间', kind: 'doc',
    createdAt: 1000, updatedAt: 2000, idleSince: null,
    passwordHash: null, ownerHash: null, closed: false, closedAt: null,
  }
  writeFileSync(file, JSON.stringify({ version: 2, rooms: [v2Room] }))
  const registry = new RoomRegistry()
  assert.equal(registry.enablePersistence(file).restored, 1)
  assert.equal(registry.get('ABC234')!.unlisted, false)
  assert.equal(registry.list().length, 1)

  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.version, 3)
  assert.equal(saved.rooms[0].unlisted, false)
})

test('房间类型写入后可往返恢复，已有房间不因 ensure 改变类型', (t) => {
  const { file } = workspace(t)
  const first = new RoomRegistry()
  first.enablePersistence(file)
  const sheet = first.ensure('SHT234', '表格', null, null, 'sheet')!
  assert.equal(sheet.kind, 'sheet')
  // 对已有房间再次 ensure 指定其他类型不得生效
  assert.equal(first.ensure('SHT234', undefined, null, null, 'doc')!.kind, 'sheet')

  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.version, 3)
  assert.equal(saved.rooms[0].kind, 'sheet')
  assert.equal(saved.rooms[0].unlisted, false)

  const second = new RoomRegistry()
  second.enablePersistence(file)
  assert.equal(second.get('SHT234')!.kind, 'sheet')
  assert.equal(second.list()[0]!.kind, 'sheet')
  assert.equal(second.adminList()[0]!.kind, 'sheet')
})

test('未使用房间重启后从重启时开始计空闲，仍可被 sweep 回收', (t) => {
  const { file } = workspace(t)
  const first = new RoomRegistry()
  first.enablePersistence(file)
  const room = first.ensure('UNU234', '未使用')!
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).rooms[0].idleSince, null)

  const second = new RoomRegistry()
  assert.equal(second.enablePersistence(file).restored, 1)
  const restored = second.get(room.code)!
  assert.ok(restored.idleSince !== null, '重启后从未使用房间不应继续保持在线标记')
  assert.equal(second.sweep(restored.idleSince! + ROOM_IDLE_TTL_MS), 0)
  assert.equal(second.sweep(restored.idleSince! + ROOM_IDLE_TTL_MS + 1), 1)
  assert.equal(second.has(room.name), false)
})

test('不公开设置往返恢复，重启后仍不出现在公开列表且管理列表可见', (t) => {
  const { file } = workspace(t)
  const first = new RoomRegistry()
  first.enablePersistence(file)
  const hidden = first.ensure('HND234', '不公开房间', null, OWNER_HASH, 'sheet', true)!
  assert.equal(hidden.unlisted, true)
  // 对已有房间 ensure 不得改变不公开设置
  assert.equal(first.ensure('HND234')!.unlisted, true)
  assert.equal(first.list().length, 0)
  assert.equal(first.adminList()[0]!.unlisted, true)

  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.version, 3)
  assert.equal(saved.rooms[0].unlisted, true)

  const second = new RoomRegistry()
  second.enablePersistence(file)
  assert.equal(second.get('HND234')!.unlisted, true)
  assert.equal(second.get('HND234')!.kind, 'sheet')
  assert.equal(second.list().length, 0)
  assert.equal(second.adminList()[0]!.unlisted, true)
})

test('原子替换失败时回滚内存，清理临时文件且不报告修改成功', (t) => {
  const { dir, file } = workspace(t)
  const registry = new RoomRegistry()
  registry.enablePersistence(file)
  const room = registry.ensure('ABC234', '原内容', PASSWORD_HASH, OWNER_HASH)!
  const original = readFileSync(file, 'utf8')
  const backup = join(dir, 'saved.json')
  renameSync(file, backup)
  mkdirSync(file) // 让最终 rename 失败，Windows 与 POSIX 均不依赖权限行为。

  assert.throws(() => registry.setTitle(room.name, '未提交的修改'), RoomPersistenceError)
  assert.equal(room.title, '原内容', '之前拿到的记录引用也应回滚')
  assert.throws(() => registry.close(room.name), RoomPersistenceError)
  assert.equal(room.closed, false)
  assert.throws(() => registry.remove(room.name), RoomPersistenceError)
  assert.equal(registry.has(room.name), true)
  assert.throws(() => registry.ensure('DEF567'), RoomPersistenceError)
  assert.equal(registry.has('DEF567'), false)
  assert.doesNotThrow(() => registry.ensure(room.name), '重连不应等待磁盘写入')
  assert.doesNotThrow(() => {
    for (let users = 10; users >= 0; users--) registry.setUsers(room.name, users)
  }, '人数变化与断开回调不应受磁盘失败影响')
  assert.equal(room.users, 0)
  assert.equal(readFileSync(backup, 'utf8'), original)
  assert.equal(readdirSync(dir).some((name) => name.endsWith('.tmp')), false)
})

test('两个显式数据目录互不影响，默认内存实例不改变持久化状态', (t) => {
  const a = workspace(t)
  const b = workspace(t)
  const first = new RoomRegistry()
  const second = new RoomRegistry()
  first.enablePersistence(a.file)
  second.enablePersistence(b.file)
  first.ensure('ABC234', 'A')
  second.ensure('DEF567', 'B')
  const before = readFileSync(a.file, 'utf8')
  const memoryOnly = new RoomRegistry()
  memoryOnly.ensure('XYZ789', '测试房间')
  assert.equal(readFileSync(a.file, 'utf8'), before)
  const restored = new RoomRegistry()
  restored.enablePersistence(a.file)
  assert.equal(restored.has('ABC234'), true)
  assert.equal(restored.has('DEF567'), false)
  assert.equal(restored.has('XYZ789'), false)
})
