import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AuthThrottle } from '../src/authThrottle.ts'

test('初始状态不封禁', () => {
  const t = new AuthThrottle()
  assert.equal(t.blockedFor('1.2.3.4', 'ROOM1'), 0)
})

test('失败次数达到阈值后封禁', () => {
  const t = new AuthThrottle(3, 60_000, 60_000)
  assert.equal(t.recordFailure('1.2.3.4', 'R'), false)
  assert.equal(t.recordFailure('1.2.3.4', 'R'), false)
  const blocked = t.recordFailure('1.2.3.4', 'R')
  assert.equal(blocked, true, '第 3 次应触发封禁')
  assert.ok(t.blockedFor('1.2.3.4', 'R') > 0, '封禁期内应返回剩余时间')
})

test('不同房间互不影响', () => {
  const t = new AuthThrottle(2, 60_000, 60_000)
  t.recordFailure('1.2.3.4', 'ROOM_A')
  t.recordFailure('1.2.3.4', 'ROOM_A')
  assert.ok(t.blockedFor('1.2.3.4', 'ROOM_A') > 0)
  assert.equal(t.blockedFor('1.2.3.4', 'ROOM_B'), 0, '其他房间不应被封')
})

test('不同 IP 互不影响', () => {
  const t = new AuthThrottle(2, 60_000, 60_000)
  t.recordFailure('1.1.1.1', 'R')
  t.recordFailure('1.1.1.1', 'R')
  assert.ok(t.blockedFor('1.1.1.1', 'R') > 0)
  assert.equal(t.blockedFor('2.2.2.2', 'R'), 0, '其他 IP 不应被封')
})

test('成功登录清空计数', () => {
  const t = new AuthThrottle(3, 60_000, 60_000)
  t.recordFailure('1.2.3.4', 'R')
  t.recordFailure('1.2.3.4', 'R')
  t.recordSuccess('1.2.3.4', 'R')
  // 清空后再失败两次不应封禁
  assert.equal(t.recordFailure('1.2.3.4', 'R'), false)
  assert.equal(t.recordFailure('1.2.3.4', 'R'), false)
  assert.equal(t.blockedFor('1.2.3.4', 'R'), 0)
})

test('封禁到期后自动解除', async () => {
  const t = new AuthThrottle(1, 60_000, 80)   // 封禁 80ms
  t.recordFailure('1.2.3.4', 'R')
  assert.ok(t.blockedFor('1.2.3.4', 'R') > 0)
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(t.blockedFor('1.2.3.4', 'R'), 0, '到期后应解除')
})

test('窗口外的失败不计入', async () => {
  const t = new AuthThrottle(2, 60, 60_000)   // 60ms 窗口
  t.recordFailure('1.2.3.4', 'R')
  await new Promise((r) => setTimeout(r, 100))
  // 上次失败已出窗口，这次是窗口内第 1 次
  assert.equal(t.recordFailure('1.2.3.4', 'R'), false, '不应封禁')
  assert.equal(t.blockedFor('1.2.3.4', 'R'), 0)
})

test('stats 可用于诊断', () => {
  const t = new AuthThrottle()
  t.recordFailure('a', 'R')
  t.recordFailure('b', 'R')
  assert.equal(t.stats().buckets, 2)
})
