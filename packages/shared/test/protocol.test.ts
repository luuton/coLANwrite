import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  randomShortCode,
  isValidShortCode,
  normalizeShortCode,
  SHORT_CODE_LENGTH,
  makeNonce,
  isRoomKind,
} from '../src/protocol.ts'

test('短码长度为约定值', () => {
  assert.equal(randomShortCode().length, SHORT_CODE_LENGTH)
})

test('短码不含易混字符', () => {
  // 0/O/1/I/L 必须被排除，否则口头传达会出错
  for (let i = 0; i < 200; i++) {
    const code = randomShortCode()
    assert.doesNotMatch(code, /[0O1IL]/)
  }
})

test('短码只使用大写字母与数字', () => {
  for (let i = 0; i < 100; i++) {
    assert.match(randomShortCode(), /^[2-9A-HJKMNP-Z]+$/)
  }
})

test('isValidShortCode 拒绝非法输入', () => {
  assert.equal(isValidShortCode('ABC234'), true)
  assert.equal(isValidShortCode('ABC23'), false)     // 太短
  assert.equal(isValidShortCode('ABC2345'), false)   // 太长
  assert.equal(isValidShortCode('ABC23O'), false)    // 含易混字符 O
  assert.equal(isValidShortCode('abc234'), true)     // 大小写不敏感
  assert.equal(isValidShortCode(''), false)
})

test('normalizeShortCode 处理用户输入', () => {
  assert.equal(normalizeShortCode('abc-234'), 'ABC234')
  assert.equal(normalizeShortCode(' ABC 234 '), 'ABC234')
  assert.equal(normalizeShortCode('abc23o'), null)   // 含非法字符
  assert.equal(normalizeShortCode('short'), null)
})

test('nonce 足够长且每次不同', () => {
  const a = makeNonce()
  const b = makeNonce()
  assert.ok(a.length >= 12)
  assert.notEqual(a, b)
})

test('isRoomKind 只接受 doc 与 sheet', () => {
  assert.equal(isRoomKind('doc'), true)
  assert.equal(isRoomKind('sheet'), true)
  assert.equal(isRoomKind('slides'), false)
  assert.equal(isRoomKind(''), false)
  assert.equal(isRoomKind(null), false)
  assert.equal(isRoomKind(1), false)
})
