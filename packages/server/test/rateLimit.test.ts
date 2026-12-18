import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_FEATURE_LIMITS_PER_MINUTE,
  ExportGate,
  FEATURE_ACTIONS,
  FailureCooldown,
  FeatureGuards,
  TokenBucketLimiter,
  createFeatureGuards,
  featureGuardKey,
  rateLimitEnv,
  type ConsumeResult,
} from '../src/rateLimit.ts'

function fakeClock(start = 1_000_000) {
  let current = start
  return {
    now: () => current,
    advance(ms: number): void {
      current += ms
    },
    set(value: number): void {
      current = value
    },
  }
}

function expectAllowed(result: ConsumeResult): number {
  assert.equal(result.allowed, true, `应允许，实际 ${JSON.stringify(result)}`)
  if (!result.allowed) throw new Error('unreachable')
  return result.remaining
}

function expectDenied(result: ConsumeResult): number {
  assert.equal(result.allowed, false, `应拒绝，实际 ${JSON.stringify(result)}`)
  if (result.allowed) throw new Error('unreachable')
  return result.retryAfterMs
}

test('TokenBucketLimiter：突发用尽后拒绝并给出 retryAfter，回填后可再次消费', () => {
  const clock = fakeClock()
  const limiter = new TokenBucketLimiter({
    capacity: 2,
    refillPerSecond: 1,
    now: clock.now,
  })

  assert.equal(expectAllowed(limiter.consume('a')), 1)
  assert.equal(expectAllowed(limiter.consume('a')), 0)
  assert.equal(expectDenied(limiter.consume('a')), 1000)

  clock.advance(500)
  assert.equal(expectDenied(limiter.consume('a')), 500)

  clock.advance(500)
  assert.equal(expectAllowed(limiter.consume('a')), 0)
  // 再立刻消费一次仍应被拒绝
  assert.equal(expectDenied(limiter.consume('a')), 1000)
})

test('TokenBucketLimiter：支持 cost 与多 key 隔离', () => {
  const clock = fakeClock()
  const limiter = new TokenBucketLimiter({ capacity: 5, refillPerSecond: 1, now: clock.now })
  assert.equal(expectAllowed(limiter.consume('a', 3)), 2)
  assert.equal(expectDenied(limiter.consume('a', 3)), 1000)
  assert.equal(expectAllowed(limiter.consume('b', 5)), 0)
  assert.equal(expectDenied(limiter.consume('b')), 1000)
  // cost 非法按 1 处理
  assert.equal(expectAllowed(limiter.consume('c', 0)), 4)
})

test('TokenBucketLimiter：单次 cost 超过桶容量时永久拒绝', () => {
  const limiter = new TokenBucketLimiter({ capacity: 2, refillPerSecond: 1, now: fakeClock().now })
  const wait = expectDenied(limiter.consume('huge', 3))
  assert.ok(wait > 0)
})

test('TokenBucketLimiter：reset 支持单 key 与全部', () => {
  const clock = fakeClock()
  const limiter = new TokenBucketLimiter({ capacity: 1, refillPerSecond: 1, now: clock.now })
  expectAllowed(limiter.consume('a'))
  expectAllowed(limiter.consume('b'))
  expectDenied(limiter.consume('a'))
  limiter.reset('a')
  expectAllowed(limiter.consume('a'))
  expectDenied(limiter.consume('b'))
  limiter.reset()
  expectAllowed(limiter.consume('a'))
  expectAllowed(limiter.consume('b'))
})

test('TokenBucketLimiter：空闲条目会被清理，避免内存无限增长', () => {
  const clock = fakeClock(0)
  const limiter = new TokenBucketLimiter({
    capacity: 1,
    refillPerSecond: 1,
    idleTtlMs: 1000,
    now: clock.now,
  })
  assert.equal(limiter.stats().entries, 0)
  expectAllowed(limiter.consume('a'))
  assert.equal(limiter.stats().entries, 1)

  // 已回满且空闲达到 idleTtlMs，后续访问触发 sweep
  clock.advance(1000)
  expectAllowed(limiter.consume('b'))
  assert.equal(limiter.stats().entries, 1, '旧的空闲条目应被清理')

  // 手工 sweep 也应清理
  clock.advance(1000)
  assert.equal(limiter.sweep(), 1)
  assert.equal(limiter.stats().entries, 0)
})

test('TokenBucketLimiter：未回满的桶不会因空闲被提前清理（避免白送令牌）', () => {
  const clock = fakeClock(0)
  const limiter = new TokenBucketLimiter({
    capacity: 10,
    refillPerSecond: 1,
    idleTtlMs: 1000,
    now: clock.now,
  })
  expectAllowed(limiter.consume('a', 10)) // 清空
  clock.advance(1000) // 只回填 1 个令牌，未回满
  assert.equal(limiter.sweep(), 0)
  assert.equal(limiter.stats().entries, 1)

  clock.advance(9000) // 满 10 秒后已回满
  assert.equal(limiter.sweep(), 1)
  assert.equal(limiter.stats().entries, 0)
})

test('TokenBucketLimiter：超出 maxEntries 时淘汰最久未访问条目', () => {
  const clock = fakeClock(0)
  const limiter = new TokenBucketLimiter({
    capacity: 1,
    refillPerSecond: 0.001,
    maxEntries: 2,
    idleTtlMs: 60_000,
    now: clock.now,
  })
  expectAllowed(limiter.consume('old')) // old 清空
  expectAllowed(limiter.consume('x'))
  expectAllowed(limiter.consume('y')) // 插入 y 时淘汰 old
  assert.equal(limiter.stats().entries, 2)
  assert.equal(limiter.stats().maxEntries, 2)
  // old 被淘汰，重新创建为满桶
  assert.equal(expectAllowed(limiter.consume('old')), 0)
  assert.equal(limiter.stats().entries, 2)
})

test('FailureCooldown：达到阈值封禁、到期自动解除并重置计数', () => {
  const clock = fakeClock(0)
  const cooldown = new FailureCooldown({
    maxFailures: 3,
    windowMs: 60_000,
    blockMs: 10_000,
    now: clock.now,
  })
  assert.equal(cooldown.blockedFor('k'), 0)
  assert.equal(cooldown.recordFailure('k'), false)
  assert.equal(cooldown.recordFailure('k'), false)
  assert.equal(cooldown.recordFailure('k'), true, '第 3 次应触发封禁')
  assert.equal(cooldown.blockedFor('k'), 10_000)

  clock.advance(4000)
  assert.equal(cooldown.blockedFor('k'), 6000)
  clock.advance(6000)
  assert.equal(cooldown.blockedFor('k'), 0, '到期后应解除')

  // 封禁到期后计数已清空，再失败两次不触发封禁
  assert.equal(cooldown.recordFailure('k'), false)
  assert.equal(cooldown.recordFailure('k'), false)
  assert.equal(cooldown.blockedFor('k'), 0)
})

test('FailureCooldown：成功重置失败计数', () => {
  const clock = fakeClock(0)
  const cooldown = new FailureCooldown({ maxFailures: 3, windowMs: 60_000, blockMs: 10_000, now: clock.now })
  cooldown.recordFailure('k')
  cooldown.recordFailure('k')
  cooldown.recordSuccess('k')
  assert.equal(cooldown.recordFailure('k'), false)
  assert.equal(cooldown.recordFailure('k'), false)
  assert.equal(cooldown.blockedFor('k'), 0)
})

test('FailureCooldown：窗口外的失败不计入，不同 key 互不影响', () => {
  const clock = fakeClock(0)
  const cooldown = new FailureCooldown({ maxFailures: 2, windowMs: 1000, blockMs: 5000, now: clock.now })
  assert.equal(cooldown.recordFailure('a'), false)
  clock.advance(1000)
  assert.equal(cooldown.recordFailure('a'), false, '窗口外失败不应计入')
  assert.equal(cooldown.blockedFor('a'), 0)

  cooldown.recordFailure('b')
  assert.equal(cooldown.recordFailure('a'), true, 'a 窗口内第 2 次失败应封禁')
  assert.ok(cooldown.blockedFor('a') > 0)
  assert.equal(cooldown.blockedFor('b'), 0)
})

test('FailureCooldown：stats、reset 与空闲清理', () => {
  const clock = fakeClock(0)
  const cooldown = new FailureCooldown({
    maxFailures: 5,
    windowMs: 60_000,
    blockMs: 5000,
    idleTtlMs: 1000,
    now: clock.now,
  })
  cooldown.recordFailure('a')
  cooldown.recordFailure('b')
  assert.equal(cooldown.stats().buckets, 2)
  cooldown.reset('a')
  assert.equal(cooldown.stats().buckets, 1)
  cooldown.reset()
  assert.equal(cooldown.stats().buckets, 0)

  cooldown.recordFailure('idle')
  clock.advance(1000)
  // 触发 sweep：空闲达到 idleTtlMs 的未封禁条目会被清理
  assert.equal(cooldown.blockedFor('other'), 0)
  assert.equal(cooldown.stats().buckets, 0)
})

test('FailureCooldown：封禁期内不会因空闲被清理', () => {
  const clock = fakeClock(0)
  const cooldown = new FailureCooldown({
    maxFailures: 1,
    windowMs: 60_000,
    blockMs: 5000,
    idleTtlMs: 1000,
    now: clock.now,
  })
  assert.equal(cooldown.recordFailure('k'), true)
  clock.advance(500)
  assert.ok(cooldown.blockedFor('k') > 0)
  assert.equal(cooldown.stats().buckets, 1)
  assert.equal(cooldown.failureLimit, 1)
  assert.equal(cooldown.blockDurationMs, 5000)
})

test('ExportGate：同一资源互斥、释放幂等且不误释放新持有者', () => {
  const gate = new ExportGate()
  assert.equal(gate.isBusy('form:ABC'), false)
  const releaseA = gate.tryAcquire('form:ABC')
  assert.ok(releaseA)
  assert.equal(gate.isBusy('form:ABC'), true)
  assert.equal(gate.tryAcquire('form:ABC'), null, '占用期间再次获取应失败')
  // 其他资源不受影响
  const releaseOther = gate.tryAcquire('form:XYZ')
  assert.ok(releaseOther)
  assert.equal(gate.isBusy('form:XYZ'), true)

  releaseA!()
  assert.equal(gate.isBusy('form:ABC'), false)
  // 幂等：重复释放不报错，也不影响他人
  releaseA!()
  const releaseB = gate.tryAcquire('form:ABC')
  assert.ok(releaseB)
  releaseA!() // 旧释放函数不应释放 B 的锁
  assert.equal(gate.isBusy('form:ABC'), true, '旧释放函数不得释放新持有者')
  releaseB!()
  assert.equal(gate.isBusy('form:ABC'), false)
  releaseOther!()
  assert.equal(gate.stats().active, 0)
})

test('rateLimitEnv：解析默认、覆盖、0=不限流与非法值', () => {
  const parsed = rateLimitEnv({
    RATE_LIMIT_EXPORT_PER_MIN: '5',
    RATE_LIMIT_CREATE_PER_MIN: '0',
    RATE_LIMIT_FORM_SUBMIT_PER_MIN: 'abc',
    RATE_LIMIT_ENROLL_PER_MIN: '-1',
    RATE_LIMIT_DISABLED: '1',
    RATE_LIMIT_MAX_ENTRIES: '123',
    RATE_LIMIT_COOLDOWN_MAX_FAILURES: '2',
    RATE_LIMIT_COOLDOWN_WINDOW_MS: '30000',
    RATE_LIMIT_COOLDOWN_BLOCK_MS: '90000',
  })
  assert.equal(parsed.disabled, true)
  assert.deepEqual(parsed.limitsPerMinute, { export: 5, create: 0 })
  assert.equal(parsed.maxEntries, 123)
  assert.deepEqual(parsed.cooldown, { maxFailures: 2, windowMs: 30000, blockMs: 90000 })

  const empty = rateLimitEnv({})
  assert.equal(empty.disabled, false)
  assert.deepEqual(empty.limitsPerMinute, {})
  assert.equal(empty.maxEntries, undefined)
  assert.deepEqual(empty.cooldown, {})

  assert.equal(rateLimitEnv({ RATE_LIMIT_DISABLED: '0' }).disabled, false)
  assert.equal(rateLimitEnv({ RATE_LIMIT_MAX_ENTRIES: '0' }).maxEntries, undefined)
})

test('FeatureGuards：默认动作阈值符合预设', () => {
  assert.deepEqual(DEFAULT_FEATURE_LIMITS_PER_MINUTE, {
    identify: 60,
    enroll: 120,
    drop: 120,
    formSubmit: 60,
    create: 30,
    settings: 30,
    columns: 30,
    export: 12,
    ownerTransfer: 20,
  })
  assert.deepEqual([...FEATURE_ACTIONS].sort(), Object.keys(DEFAULT_FEATURE_LIMITS_PER_MINUTE).sort())

  const clock = fakeClock(0)
  const guards = new FeatureGuards({ env: {}, now: clock.now })
  for (const action of FEATURE_ACTIONS) {
    const limit = DEFAULT_FEATURE_LIMITS_PER_MINUTE[action]
    for (let i = 0; i < limit; i++) {
      const result = guards.consume(action, 'same-ip')
      assert.equal(result.allowed, true, `${action} 第 ${i + 1} 次应允许`)
    }
    const denied = guards.consume(action, 'same-ip')
    assert.equal(denied.allowed, false, `${action} 超过阈值应拒绝`)
    if (!denied.allowed) {
      assert.ok(denied.retryAfterMs > 0)
      const expected = 60_000 / limit
      assert.ok(Math.abs(denied.retryAfterMs - expected) <= 1, `${action} retryAfter=${denied.retryAfterMs} 期望≈${expected}`)
    }
  }
})

test('FeatureGuards：动作与身份互不影响，回填后恢复', () => {
  const clock = fakeClock(0)
  const guards = new FeatureGuards({
    env: {},
    now: clock.now,
    limitsPerMinute: { export: 2 },
  })
  assert.equal(expectAllowed(guards.consume('export', 'ip|form-1')), 1)
  assert.equal(expectAllowed(guards.consume('export', 'ip|form-1')), 0)
  assert.equal(expectDenied(guards.consume('export', 'ip|form-1')), 30_000)
  // 另一个身份 / 另一个动作不受影响
  assert.equal(expectAllowed(guards.consume('export', 'ip|form-2')), 1)
  assert.equal(expectAllowed(guards.consume('enroll', 'ip|sys-1')), 119)

  clock.advance(30_000)
  assert.equal(expectAllowed(guards.consume('export', 'ip|form-1')), 0)
})

test('FeatureGuards：options 覆盖环境变量，disabled 与 0 阈值放行', () => {
  const env = {
    RATE_LIMIT_EXPORT_PER_MIN: '1',
    RATE_LIMIT_CREATE_PER_MIN: '2',
    RATE_LIMIT_COOLDOWN_MAX_FAILURES: '9',
    RATE_LIMIT_COOLDOWN_BLOCK_MS: '12345',
    RATE_LIMIT_MAX_ENTRIES: '77',
  }
  const clock = fakeClock(0)
  const guards = new FeatureGuards({
    env,
    now: clock.now,
    limitsPerMinute: { export: 3, create: 0 },
    cooldown: { blockMs: 9999 },
  })
  assert.equal(guards.config.limitsPerMinute.export, 3)
  assert.equal(guards.config.limitsPerMinute.create, 0)
  assert.equal(guards.config.cooldown.maxFailures, 9)
  assert.equal(guards.config.cooldown.blockMs, 9999)
  assert.equal(guards.config.maxEntries, 77)
  assert.equal(guards.config.disabled, false)

  for (let i = 0; i < 3; i++) expectAllowed(guards.consume('export', 'id'))
  expectDenied(guards.consume('export', 'id'))
  // 0 阈值：该动作不限流
  for (let i = 0; i < 40; i++) expectAllowed(guards.consume('create', 'id'))

  const disabled = createFeatureGuards({ env: { RATE_LIMIT_DISABLED: '1' }, now: clock.now })
  assert.equal(disabled.config.disabled, true)
  for (let i = 0; i < 50; i++) expectAllowed(disabled.consume('export', 'id'))
  for (let i = 0; i < 50; i++) expectAllowed(disabled.consume('identify', 'id'))
})

test('FeatureGuards：resetRateLimit / resetAll 与 cooldown、exportGate 集成', () => {
  const clock = fakeClock(0)
  const guards = new FeatureGuards({ env: {}, now: clock.now, limitsPerMinute: { export: 1 } })
  expectAllowed(guards.consume('export', 'id'))
  expectDenied(guards.consume('export', 'id'))
  guards.resetRateLimit('export', 'id')
  expectAllowed(guards.consume('export', 'id'))
  assert.equal(guards.limiter.stats().entries, 1)

  // cooldown 可注入时钟并按 key 工作
  const key = 'owner|127.0.0.1|ABC234'
  assert.equal(guards.cooldown.recordFailure(key), false)
  assert.equal(guards.cooldown.recordFailure(key), false)
  assert.equal(guards.cooldown.recordFailure(key), false)
  assert.equal(guards.cooldown.recordFailure(key), false)
  assert.equal(guards.cooldown.recordFailure(key), true)
  assert.equal(guards.cooldown.blockedFor(key), guards.config.cooldown.blockMs)
  clock.advance(guards.config.cooldown.blockMs)
  assert.equal(guards.cooldown.blockedFor(key), 0)

  // exportGate 互斥
  const release = guards.exportGate.tryAcquire('form|ABC')
  assert.ok(release)
  assert.equal(guards.exportGate.tryAcquire('form|ABC'), null)
  release!()
  assert.equal(guards.exportGate.isBusy('form|ABC'), false)

  guards.resetAll()
  assert.equal(guards.limiter.stats().entries, 0)
  assert.equal(guards.cooldown.stats().buckets, 0)
  assert.equal(featureGuardKey('identify', 'x'), 'identify|x')
})
