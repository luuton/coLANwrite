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
import { currentCredentialOrigin } from '../src/credentialScope.ts'

/** 用内存 Map 模拟 localStorage，并返回底层存储便于断言 */
function mockStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map<string, string>(Object.entries(initial))
  ;(globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v) },
    removeItem: (k: string) => { store.delete(k) },
  }
  return store
}

function withLocation<T>(href: string, run: () => T): T {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const url = new URL(href)
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: { href: url.href, origin: url.origin, protocol: url.protocol },
  })
  try {
    return run()
  } finally {
    if (saved) Object.defineProperty(globalThis, 'location', saved)
    else Reflect.deleteProperty(globalThis, 'location')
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
  assert.equal(loadOwnedRooms()[0]?.origin, currentCredentialOrigin())
})

test('同一 origin 同一房间重复记录不会产生重复条目', () => {
  mockStorage()
  rememberOwnedRoom('ABC234', generateOwnerToken())
  const t2 = generateOwnerToken()
  rememberOwnedRoom('ABC234', t2)
  const list = loadOwnedRooms()
  assert.equal(list.filter((r) => r.code === 'ABC234').length, 1)
  assert.equal(getOwnerToken('ABC234'), t2, '应更新为最新 token')
})

test('forgetOwnedRoom 只移除当前 origin 的记录', () => {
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

test('loadOwnedRooms 过滤掉字段不全与无归属的旧条目，但旧条目保留在存储中', () => {
  mockStorage()
  const current = currentCredentialOrigin()!
  const legacy = { code: 'OLD234', token: 'b'.repeat(64), createdAt: 1 }
  ;(globalThis as any).localStorage.setItem(
    'colanwrite:ownedRooms',
    JSON.stringify([
      legacy,
      { code: 'OK2345', token: 'a'.repeat(64), createdAt: 1, origin: current },
      { code: 'BAD' },
      null,
    ]),
  )
  const list = loadOwnedRooms()
  assert.equal(list.length, 1)
  assert.equal(list[0]!.code, 'OK2345')
  assert.equal(getOwnerToken('OLD234'), null, '旧无归属记录不得自动读取')

  rememberOwnedRoom('NEW234', 'c'.repeat(64))
  forgetOwnedRoom('OLD234')
  const raw = JSON.parse((globalThis as any).localStorage.getItem('colanwrite:ownedRooms')) as unknown[]
  assert.ok(raw.some((item) => typeof item === 'object' && item !== null && (item as any).code === 'OLD234'),
    '写入与删除其他记录时不应丢弃旧无归属记录')
})

test('同一短码在不同 origin 分别保存、互不覆盖、互不可读取或删除', () => {
  mockStorage()
  const tokenA = 'a'.repeat(64)
  const tokenB = 'b'.repeat(64)

  withLocation('https://app.example.test/?server=https://a.example.test', () => {
    rememberOwnedRoom('ABC234', tokenA)
    assert.equal(getOwnerToken('ABC234'), tokenA)
  })
  withLocation('https://app.example.test/?server=https://b.example.test', () => {
    assert.equal(getOwnerToken('ABC234'), null, '切换到另一个 ?server= 不应读取上一 origin 的凭证')
    assert.deepEqual(loadOwnedRooms(), [])
    rememberOwnedRoom('ABC234', tokenB)
    assert.equal(getOwnerToken('ABC234'), tokenB)
  })
  withLocation('https://app.example.test/?server=https://b.example.test', () => {
    forgetOwnedRoom('ABC234')
    assert.equal(getOwnerToken('ABC234'), null)
  })
  withLocation('https://app.example.test/?server=https://a.example.test', () => {
    assert.equal(getOwnerToken('ABC234'), tokenA, '删除 B origin 记录不应影响 A origin')
    assert.equal(loadOwnedRooms().length, 1)
    assert.equal(loadOwnedRooms()[0]!.origin, 'https://a.example.test')
  })
})

test('显式 origin 参数会规范化并与当前 origin 隔离', () => {
  mockStorage()
  const tokenA = 'd'.repeat(64)
  const tokenB = 'e'.repeat(64)
  rememberOwnedRoom('ABC234', tokenA, 'https://A.example.test:443/path/')
  rememberOwnedRoom('ABC234', tokenB, 'http://b.example.test')
  assert.equal(getOwnerToken('ABC234', 'https://a.example.test'), tokenA)
  assert.equal(getOwnerToken('ABC234', 'http://b.example.test'), tokenB)
  assert.equal(getOwnerToken('ABC234'), null, '不传 origin 时按当前默认 origin 读取')

  rememberOwnedRoom('BAD234', tokenA, 'not a url')
  assert.equal(getOwnerToken('BAD234', 'not a url'), null)
})

test('异常 storage 下读写删除不抛错', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  try {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => { throw new Error('blocked') },
        setItem: () => { throw new Error('quota') },
        removeItem: () => { throw new Error('blocked') },
      },
    })
    assert.deepEqual(loadOwnedRooms(), [])
    assert.equal(getOwnerToken('ABC234'), null)
    assert.doesNotThrow(() => rememberOwnedRoom('ABC234', generateOwnerToken()))
    assert.doesNotThrow(() => forgetOwnedRoom('ABC234'))

    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => '[]',
        setItem: () => { throw new Error('quota') },
        removeItem: () => { throw new Error('blocked') },
      },
    })
    assert.equal(rememberOwnedRoom('ABC234', generateOwnerToken()) === undefined, true)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('未知房间返回 null', () => {
  mockStorage()
  assert.equal(getOwnerToken('NOTEXIST'), null)
})
