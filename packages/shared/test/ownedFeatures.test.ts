import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  canPersistOwnedFeatures,
  forgetOwnedFeature,
  getOwnedFeature,
  getOwnedFeatureToken,
  loadOwnedFeatures,
  rememberOwnedFeature,
  type OwnedFeature,
} from '../src/ownedFeatures.ts'
import { currentCredentialOrigin } from '../src/credentialScope.ts'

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

function feature(id: string, token: string, createdAt = 1): OwnedFeature {
  return { id, token, title: `标题-${id}`, createdAt }
}

const tokenA = 'a'.repeat(64)
const tokenB = 'b'.repeat(64)
const tokenC = 'c'.repeat(64)

test('rememberOwnedFeature/loadOwnedFeatures 在当前 origin 往返并按时间倒序', () => {
  mockStorage()
  assert.equal(rememberOwnedFeature('collect', feature('ABC234', tokenA, 1)), true)
  assert.equal(rememberOwnedFeature('collect', feature('DEF567', tokenB, 2)), true)
  const list = loadOwnedFeatures('collect')
  assert.deepEqual(list.map((item) => item.id), ['DEF567', 'ABC234'])
  assert.equal(list[0]!.origin, currentCredentialOrigin())
  assert.equal(getOwnedFeatureToken('collect', 'ABC234'), tokenA)
  assert.equal(getOwnedFeature('enroll', 'ABC234'), null)
})

test('同一短码在不同 origin 的收集表/选课系统互不覆盖且各自读取删除', () => {
  mockStorage()
  withLocation('https://app.example.test/?server=https://a.example.test', () => {
    assert.equal(rememberOwnedFeature('collect', feature('ABC234', tokenA)), true)
    assert.equal(rememberOwnedFeature('enroll', feature('ABC234', tokenA)), true)
  })
  withLocation('https://app.example.test/?server=https://b.example.test', () => {
    assert.deepEqual(loadOwnedFeatures('collect'), [])
    assert.deepEqual(loadOwnedFeatures('enroll'), [])
    assert.equal(getOwnedFeatureToken('collect', 'ABC234'), null)
    assert.equal(rememberOwnedFeature('collect', feature('ABC234', tokenB)), true)
    assert.equal(getOwnedFeatureToken('collect', 'ABC234'), tokenB)
  })
  withLocation('https://app.example.test/?server=https://b.example.test', () => {
    forgetOwnedFeature('collect', 'ABC234')
    assert.equal(getOwnedFeatureToken('collect', 'ABC234'), null)
  })
  withLocation('https://app.example.test/?server=https://a.example.test', () => {
    assert.equal(getOwnedFeatureToken('collect', 'ABC234'), tokenA)
    assert.equal(getOwnedFeatureToken('enroll', 'ABC234'), tokenA)
    assert.equal(loadOwnedFeatures('collect').length, 1)
  })
})

test('旧无归属记录保留但不自动读取，写入与删除不丢弃它们', () => {
  mockStorage()
  const legacy = { id: 'OLD234', token: tokenA, title: '旧收集表', createdAt: 1 }
  ;(globalThis as any).localStorage.setItem('colanwrite:ownedCollectForms', JSON.stringify([legacy]))
  assert.deepEqual(loadOwnedFeatures('collect'), [])
  assert.equal(getOwnedFeatureToken('collect', 'OLD234'), null)

  // 同一短码在当前 origin 写入新凭证，也不能覆盖旧记录
  assert.equal(rememberOwnedFeature('collect', feature('OLD234', tokenB, 2)), true)
  assert.equal(getOwnedFeatureToken('collect', 'OLD234'), tokenB)
  forgetOwnedFeature('collect', 'OLD234')
  const raw = JSON.parse((globalThis as any).localStorage.getItem('colanwrite:ownedCollectForms')) as unknown[]
  assert.equal(raw.length, 1)
  assert.deepEqual(raw[0], legacy)
})

test('非法 token 与损坏/异常存储均安全返回失败或空列表', () => {
  mockStorage()
  assert.equal(rememberOwnedFeature('collect', feature('ABC234', 'not-a-token')), false)
  assert.equal(loadOwnedFeatures('collect').length, 0)

  ;(globalThis as any).localStorage.setItem('colanwrite:ownedEnrollSystems', '{bad json')
  assert.deepEqual(loadOwnedFeatures('enroll'), [])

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
    assert.deepEqual(loadOwnedFeatures('collect'), [])
    assert.equal(rememberOwnedFeature('collect', feature('ABC234', tokenA)), false)
    assert.equal(canPersistOwnedFeatures(), false)
    assert.doesNotThrow(() => forgetOwnedFeature('collect', 'ABC234'))
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  }
})

test('显式 origin 规范化为统一作用域且非法 origin 不写入', () => {
  mockStorage()
  assert.equal(rememberOwnedFeature('collect', feature('ABC234', tokenA), 'https://A.example.test:443/x'), true)
  assert.equal(rememberOwnedFeature('collect', feature('ABC234', tokenB), 'http://b.example.test'), true)
  assert.equal(getOwnedFeatureToken('collect', 'ABC234', 'https://a.example.test'), tokenA)
  assert.equal(getOwnedFeatureToken('collect', 'ABC234', 'http://b.example.test'), tokenB)
  assert.equal(rememberOwnedFeature('collect', feature('ABC234', tokenC), 'not a url'), false)
  assert.equal(getOwnedFeatureToken('collect', 'ABC234', 'not a url'), null)
})
