import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { RoomRegistry } from '../src/room.ts'
import { FileRoomStore, RoomPersistenceError, atomicWriteFileSync } from '../src/room-store.ts'

const realRename = fs.renameSync

function workspace(t: TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'colanwrite-rename-retry-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'rooms.json')
  const registry = new RoomRegistry()
  registry.enablePersistence(file)
  registry.ensure('ABC234', '原内容', 'a'.repeat(64), 'b'.repeat(64))
  return { dir, file, registry, original: fs.readFileSync(file, 'utf8') }
}

// Node 的测试文件使用独立进程。通过内置模块同步绑定注入可重复的系统错误，
// 让 Linux CI 也能验证 Windows 分支，避免以随机占用或定时器碰巧通过。
function faults(t: TestContext, platform = 'win32') {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform })
  const rename = t.mock.method(fs, 'renameSync')
  const wait = t.mock.method(Atomics, 'wait', () => 'timed-out' as const)
  syncBuiltinESMExports()
  t.after(() => {
    rename.mock.restore()
    wait.mock.restore()
    Object.defineProperty(process, 'platform', descriptor)
    syncBuiltinESMExports()
  })
  return { rename, wait }
}

function nativeError(code: string) {
  return Object.assign(new Error('测试系统错误'), { code, syscall: 'rename' })
}

function noTemps(dir: string) {
  assert.equal(fs.readdirSync(dir).filter(file => file.endsWith('.tmp')).length, 0)
}

test('Windows 短暂占用消失后保存成功，重试同一临时文件且不提前删除旧注册表', t => {
  const { dir, file, registry, original } = workspace(t)
  const { rename, wait } = faults(t)
  const realFsync = fs.fsyncSync
  const flush = t.mock.method(fs, 'fsyncSync', realFsync)
  syncBuiltinESMExports()
  t.after(() => { flush.mock.restore(); syncBuiltinESMExports() })
  let attempts = 0
  const paths: string[] = []
  rename.mock.mockImplementation((source, target) => {
    paths.push(String(source))
    assert.equal(String(target), file)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
    assert.ok(fs.existsSync(source))
    if (++attempts < 3) throw nativeError('EPERM')
    realRename(source, target)
  })
  registry.setTitle('ABC234', '新内容')
  assert.equal(attempts, 3)
  assert.equal(new Set(paths).size, 1)
  assert.deepEqual(wait.mock.calls.map(call => call.arguments[3]), [10, 20])
  assert.equal(flush.mock.callCount(), 1, '只写入刷盘一次，重试仅替换文件')
  assert.equal(registry.get('ABC234')!.title, '新内容')
  rename.mock.mockImplementation(realRename)
  const restored = new RoomRegistry()
  restored.enablePersistence(file)
  assert.equal(restored.get('ABC234')!.title, '新内容')
  assert.equal(restored.get('ABC234')!.passwordHash, 'a'.repeat(64))
  assert.equal(restored.get('ABC234')!.ownerHash, 'b'.repeat(64))
  noTemps(dir)
})

test('Windows 持续占用仅尝试五次，保留最后原始原因、磁盘与内存并清理临时文件', t => {
  const { dir, file, registry, original } = workspace(t)
  const { rename, wait } = faults(t)
  const failures: Error[] = []
  rename.mock.mockImplementation(() => {
    const error = nativeError('EBUSY')
    failures.push(error)
    throw error
  })
  const record = registry.get('ABC234')!
  assert.throws(() => registry.setTitle('ABC234', '不应生效'), (error: unknown) => {
    assert.ok(error instanceof RoomPersistenceError)
    assert.equal(error.cause, failures.at(-1))
    assert.match(error.message, /EBUSY.*rename/)
    return true
  })
  assert.equal(rename.mock.callCount(), 5)
  assert.deepEqual(wait.mock.calls.map(call => call.arguments[3]), [10, 20, 40, 80])
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.equal(record.title, '原内容')
  assert.equal(registry.get('ABC234'), record)
  noTemps(dir)
})

test('Windows EACCES 在短暂占用消失后可恢复', t => {
  const { dir, registry } = workspace(t)
  const { rename, wait } = faults(t)
  rename.mock.mockImplementationOnce(() => { throw nativeError('EACCES') })
  registry.setTitle('ABC234', '已恢复')
  assert.equal(rename.mock.callCount(), 2)
  assert.equal(wait.mock.callCount(), 1)
  noTemps(dir)
})

test('永久错误和非 Windows 的权限错误立即返回原原因', t => {
  const { dir, file, registry, original } = workspace(t)
  const { rename, wait } = faults(t)
  for (const [platform, code] of [
    ['win32', 'ENOENT'], ['win32', 'ENOTDIR'], ['win32', 'EISDIR'],
    ['win32', 'EXDEV'], ['win32', 'ENOSPC'], ['win32', 'EIO'],
    ['linux', 'EPERM'], ['linux', 'EACCES'], ['darwin', 'EBUSY'],
  ]) {
    Object.defineProperty(process, 'platform', { value: platform })
    const error = nativeError(code!)
    const before = rename.mock.callCount()
    rename.mock.mockImplementationOnce(() => { throw error })
    assert.throws(() => registry.ensure('DEF567'), (failure: unknown) =>
      failure instanceof RoomPersistenceError && failure.cause === error)
    assert.equal(rename.mock.callCount(), before + 1)
    assert.equal(wait.mock.callCount(), 0)
    assert.equal(registry.has('DEF567'), false)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
    noTemps(dir)
  }
})

test('目标变成目录时不重试，不删除目录或覆盖其内容', t => {
  const { dir, file, registry, original } = workspace(t)
  fs.renameSync(file, join(dir, 'original.json'))
  fs.mkdirSync(file)
  fs.writeFileSync(join(file, 'keep.txt'), '保留')
  const { rename, wait } = faults(t)
  rename.mock.mockImplementationOnce(() => { throw nativeError('EPERM') })
  assert.throws(() => registry.setTitle('ABC234', '不应生效'), RoomPersistenceError)
  assert.equal(rename.mock.callCount(), 1)
  assert.equal(wait.mock.callCount(), 0)
  assert.equal(registry.get('ABC234')!.title, '原内容')
  assert.equal(fs.readFileSync(join(dir, 'original.json'), 'utf8'), original)
  assert.equal(fs.readFileSync(join(file, 'keep.txt'), 'utf8'), '保留')
  noTemps(dir)
})

test('正常保存没有等待，刷盘失败也不进入替换重试', t => {
  const { dir, file, registry } = workspace(t)
  const { rename, wait } = faults(t)
  registry.setTitle('ABC234', '正常保存')
  assert.equal(rename.mock.callCount(), 1)
  assert.equal(wait.mock.callCount(), 0)
  const saved = fs.readFileSync(file, 'utf8')
  const cause = Object.assign(new Error('刷盘失败'), { code: 'EIO', syscall: 'fsync' })
  const flush = t.mock.method(fs, 'fsyncSync', () => { throw cause })
  syncBuiltinESMExports()
  t.after(() => { flush.mock.restore(); syncBuiltinESMExports() })
  assert.throws(() => registry.setTitle('ABC234', '不应生效'), (error: unknown) =>
    error instanceof RoomPersistenceError && error.cause === cause)
  assert.equal(rename.mock.callCount(), 1)
  assert.equal(wait.mock.callCount(), 0)
  assert.equal(fs.readFileSync(file, 'utf8'), saved)
  assert.equal(registry.get('ABC234')!.title, '正常保存')
  noTemps(dir)
})

test('文档原子写复用独占临时文件、fsync 与 Windows 重试语义', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'colanwrite-atomic-write-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'room.ydoc')
  fs.writeFileSync(target, '旧内容')
  const { rename, wait } = faults(t)
  const realFsync = fs.fsyncSync
  const flush = t.mock.method(fs, 'fsyncSync', realFsync)
  syncBuiltinESMExports()
  t.after(() => { flush.mock.restore(); syncBuiltinESMExports() })
  const paths: string[] = []
  let attempts = 0
  rename.mock.mockImplementation((source, dest) => {
    paths.push(String(source))
    assert.notEqual(String(source), target, '必须先写独占临时文件')
    assert.equal(fs.readFileSync(target, 'utf8'), '旧内容')
    if (++attempts < 2) throw nativeError('EPERM')
    realRename(source, dest)
  })
  atomicWriteFileSync(target, new Uint8Array([1, 2, 3]))
  assert.equal(attempts, 2)
  assert.equal(new Set(paths).size, 1, '重试应复用同一临时文件')
  assert.equal(flush.mock.callCount(), 1)
  assert.deepEqual(fs.readFileSync(target), Buffer.from([1, 2, 3]))
  noTemps(dir)

  // 永久替换失败保留旧文件并清理临时文件。
  rename.mock.mockImplementation(() => { throw nativeError('EIO') })
  assert.throws(() => atomicWriteFileSync(target, new Uint8Array([9, 9])),
    (error: unknown) => (error as NodeJS.ErrnoException).code === 'EIO')
  assert.deepEqual(fs.readFileSync(target), Buffer.from([1, 2, 3]))
  assert.equal(wait.mock.callCount(), 1)
  noTemps(dir)
})

test('注册表读取失败不能当作空表，启用持久化不覆盖已有文件', t => {
  const { dir, file, original } = workspace(t)
  const read = t.mock.method(fs, 'readFileSync')
  syncBuiltinESMExports()
  t.after(() => { read.mock.restore(); syncBuiltinESMExports() })
  for (const code of ['EPERM', 'EACCES', 'EIO', 'ENOTDIR']) {
    const cause = Object.assign(new Error('读取失败'), { code, syscall: 'open' })
    read.mock.mockImplementationOnce(() => { throw cause })
    const registry = new RoomRegistry()
    assert.throws(() => registry.enablePersistence(file), (error: unknown) =>
      error instanceof RoomPersistenceError && error.cause === cause)
    assert.equal(fs.readFileSync(file, 'utf8'), original)
    assert.equal(registry.list().length, 0)
    noTemps(dir)
  }
})

test('注册表真正不存在时允许初始化，load 本身不创建文件', t => {
  const { dir } = workspace(t)
  const file = join(dir, 'missing.json')
  assert.deepEqual(new FileRoomStore(file).load(), [])
  assert.equal(fs.existsSync(file), false)
})
