import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  validatePassword,
  hashPassword,
  timingSafeEqual,
  verifyRoomPassword,
  parseToken,
  buildToken,
  MIN_PASSWORD_LENGTH,
} from '../src/roomAuth.ts'

test('validatePassword 拒绝过短口令（下限 8 位）', () => {
  assert.equal(MIN_PASSWORD_LENGTH, 8)
  assert.ok(validatePassword('a'.repeat(7)), '7 位应被拒绝')
  assert.equal(validatePassword('a'.repeat(8)), null, '8 位应通过')
})

test('validatePassword 拒绝超长口令', () => {
  assert.ok(validatePassword('a'.repeat(129)))
  assert.equal(validatePassword('a'.repeat(128)), null)
})

test('hashPassword 稳定且不泄露明文', async () => {
  const h1 = await hashPassword('secret123')
  const h2 = await hashPassword('secret123')
  assert.equal(h1, h2, '同输入应得同摘要')
  assert.equal(h1.length, 64, 'SHA-256 hex 长度')
  assert.ok(!h1.includes('secret'), '摘要不应包含明文')
})

test('hashPassword 对不同输入产生不同摘要', async () => {
  const a = await hashPassword('a')
  const b = await hashPassword('b')
  assert.notEqual(a, b)
})

test('timingSafeEqual 正确比较', () => {
  assert.equal(timingSafeEqual('abc', 'abc'), true)
  assert.equal(timingSafeEqual('abc', 'abd'), false)
  assert.equal(timingSafeEqual('abc', 'ab'), false)
  assert.equal(timingSafeEqual('', ''), true)
})

test('公开房间（无口令）任何人可进', async () => {
  assert.equal(await verifyRoomPassword('', null), true)
  assert.equal(await verifyRoomPassword('随便什么', null), true)
})

test('有口令的房间拒绝空口令', async () => {
  const stored = await hashPassword('right')
  assert.equal(await verifyRoomPassword('', stored), false)
})

test('有口令的房间校验正确与错误口令', async () => {
  const stored = await hashPassword('right')
  assert.equal(await verifyRoomPassword('right', stored), true)
  assert.equal(await verifyRoomPassword('wrong', stored), false)
})

test('parseToken 解析普通口令', () => {
  assert.deepEqual(parseToken('mypass'), { password: 'mypass', readOnly: false })
  assert.deepEqual(parseToken(''), { password: '', readOnly: false })
})

test('parseToken 解析只读标记', () => {
  assert.deepEqual(parseToken('ro:mypass'), { password: 'mypass', readOnly: true })
  assert.deepEqual(parseToken('ro:'), { password: '', readOnly: true })
})

test('parseToken 不会把含冒号的普通口令误判为只读', () => {
  // 只有以 "ro:" 开头才算只读
  assert.deepEqual(parseToken('ab:cd'), { password: 'ab:cd', readOnly: false })
})

test('口令中的保留前缀不会改变编辑者或观察者身份', () => {
  for (const password of ['ro:secret123', 'rw:secret123', 'rw:ro:secret123', 'ro:rw:secret123']) {
    for (const readOnly of [false, true]) {
      assert.deepEqual(parseToken(buildToken(password, readOnly)), { password, readOnly })
    }
  }
  assert.deepEqual(parseToken('rw:legacy'), { password: 'rw:legacy', readOnly: false })
})

test('buildToken 与 parseToken 往返', () => {
  assert.deepEqual(parseToken(buildToken('secret123', true)), { password: 'secret123', readOnly: true })
  assert.deepEqual(parseToken(buildToken('secret123', false)), { password: 'secret123', readOnly: false })
  assert.deepEqual(parseToken(buildToken(undefined, true)), { password: '', readOnly: true })
  assert.deepEqual(parseToken(buildToken(undefined)), { password: '', readOnly: false })
})
