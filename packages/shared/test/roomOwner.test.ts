import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  generateOwnerToken,
  isValidOwnerToken,
  loadOwnedRooms,
  rememberOwnedRoom,
  getOwnerToken,
  forgetOwnedRoom,
} from '../src/roomOwner.ts'

/** 用内存 Map 模拟 localStorage */
function mockStorage(): void {
  const store = new Map<string, string>()
  ;(globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
  }
}

test('generateOwnerToken 生成 64 位 hex', () => {
  const t = generateOwnerToken()
  assert.equal(t.length, 64)
  assert.match(t, /^[0-9a-f]{64}$/)
  assert.ok(isValidOwnerToken(t))
})

test('每次生成都不同', () => {
  const a = generateOwnerToken()
  const b = generateOwnerToken()
  assert.notEqual(a, b)
})

test('isValidOwnerToken 拒绝非法格式', () => {
  assert.equal(isValidOwnerToken(''), false)
  assert.equal(isValidOwnerToken('abc'), false)
  assert.equal(isValidOwnerToken('z'.repeat(64)), false)  // 非 hex
  assert.equal(isValidOwnerToken('a'.repeat(63)), false)
})

test('rememberOwnedRoom 与 getOwnerToken 往返', () => {
  mockStorage()
  const t = generateOwnerToken()
  rememberOwnedRoom('ABC234', t)
  assert.equal(getOwnerToken('ABC234'), t)
})

test('同一房间重复记录不会产生重复条目', () => {
  mockStorage()
  rememberOwnedRoom('ABC234', generateOwnerToken())
  const t2 = generateOwnerToken()
  rememberOwnedRoom('ABC234', t2)
  const list = loadOwnedRooms()
  assert.equal(list.filter((r) => r.code === 'ABC234').length, 1)
  assert.equal(getOwnerToken('ABC234'), t2, '应更新为最新 token')
})

test('forgetOwnedRoom 移除记录', () => {
  mockStorage()
  rememberOwnedRoom('ABC234', generateOwnerToken())
  forgetOwnedRoom('ABC234')
  assert.equal(getOwnerToken('ABC234'), null)
  assert.equal(loadOwnedRooms().length, 0)
})

test('loadOwnedRooms 对损坏数据容错', () => {
  mockStorage()
  ;(globalThis as any).localStorage.setItem('colanwrite:ownedRooms', '不是JSON')
  assert.deepEqual(loadOwnedRooms(), [])
})

test('loadOwnedRooms 过滤掉字段不全的条目', () => {
  mockStorage()
  ;(globalThis as any).localStorage.setItem(
    'colanwrite:ownedRooms',
    JSON.stringify([{ code: 'OK2345', token: 'a'.repeat(64), createdAt: 1 }, { code: 'BAD' }, null])
  )
  const list = loadOwnedRooms()
  assert.equal(list.length, 1)
  assert.equal(list[0]!.code, 'OK2345')
})

test('未知房间返回 null', () => {
  mockStorage()
  assert.equal(getOwnerToken('NOTEXIST'), null)
})
