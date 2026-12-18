import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import { MAX_ENROLL_ALLOWLIST } from '@colanwrite/shared/enroll'
import {
  DisabledEnrollIdentityVerifier, EnrollNotFoundError, EnrollPersistenceError, EnrollService,
  EnrollValidationError, LocalPlaceholderIdentityVerifier, createDefaultEnrollIdentityVerifier,
} from '../src/enroll.ts'
import type { EnrollIdentityVerifier } from '../src/enroll.ts'

const FIXED_NOW = 1_700_000_000_000
const OWNER_TOKEN = 'c'.repeat(64)
const OWNER_HASH = await hashPassword(OWNER_TOKEN)
const NEXT_OWNER_TOKEN = 'd'.repeat(64)
const NEXT_OWNER_HASH = await hashPassword(NEXT_OWNER_TOKEN)

function harness(options: { file?: string; identityVerifier?: EnrollIdentityVerifier } = {}) {
  const service = new EnrollService({
    file: options.file ?? null,
    now: () => FIXED_NOW,
    identityVerifier: options.identityVerifier ?? new LocalPlaceholderIdentityVerifier(),
  })
  const system = service.createSystem({
    title: '加固测试系统',
    courses: [{ id: 'c1', title: '课一', capacity: 5 }],
  }, OWNER_HASH)
  return { service, systemId: system.id }
}

test('允许名单：保存/去重/公开只暴露布尔、识别拒绝与清空、幂等广播与状态版本', async () => {
  const { service, systemId } = harness()
  const events: string[] = []
  const unsub = service.subscribe((id) => events.push(id))
  try {
    assert.equal(service.getSystem(systemId)!.allowlistEnabled, false)
    assert.deepEqual(service.adminSnapshot(systemId)!.allowedStudentIds, [])
    const initialVersion = service.publicSnapshot(systemId)!.version

    const inputIds = ['2026001', ' 2026002 ', '2026001']
    const updated = await service.setStudentIdRule(systemId, {
      pattern: '^\\d{7}$',
      allowedStudentIds: inputIds,
    })
    assert.equal(updated.allowlistEnabled, true)
    assert.equal(updated.studentIdPattern, '^\\d{7}$')
    assert.equal(events.length, 1, '允许名单变化应广播')
    assert.equal(service.publicSnapshot(systemId)!.version, initialVersion + 1)
    // 入参数组后续修改不应影响已保存状态
    inputIds.push('2026003')
    const admin = service.adminSnapshot(systemId)!
    assert.deepEqual(admin.allowedStudentIds, ['2026001', '2026002'], '规范化去重且按原顺序保留')
    assert.notEqual(admin.allowedStudentIds, service.adminSnapshot(systemId)!.allowedStudentIds)
    admin.allowedStudentIds.push('HACK001')
    assert.deepEqual(service.adminSnapshot(systemId)!.allowedStudentIds, ['2026001', '2026002'])

    const pub = service.publicSnapshot(systemId)!
    assert.equal(pub.system.allowlistEnabled, true)
    assert.equal('allowedStudentIds' in pub.system, false, '公开系统快照不得包含名单字段')
    assert.equal(JSON.stringify(pub).includes('2026001'), false, '公开快照不得泄漏名单学号')
    assert.equal(JSON.stringify(pub).includes('2026002'), false)
    assert.equal(JSON.stringify(service.getSystem(systemId)).includes('2026001'), false)

    const allowed = await service.identify(systemId, { studentId: ' 2026001 ' })
    assert.equal(allowed.ok, true)
    if (!allowed.ok) throw new Error('identify failed')
    assert.equal(allowed.identity.studentId, '2026001')
    assert.equal(service.resolveIdentity(systemId, allowed.identityToken)?.studentId, '2026001')

    const rejected = await service.identify(systemId, { studentId: '2026003' })
    assert.equal(rejected.ok, false)
    if (rejected.ok) throw new Error('should reject')
    assert.equal(rejected.reason, 'REJECTED')
    assert.equal(rejected.error, '该学号不在本系统的允许名单中，请联系老师')
    assert.equal('identityToken' in rejected, false, '拒绝时不签发身份 token')
    // 格式本身不符合正则时仍是 INVALID
    const invalid = await service.identify(systemId, { studentId: 'S001' })
    assert.equal(invalid.ok, false)
    if (!invalid.ok) assert.equal(invalid.reason, 'INVALID')

    // 只传 pattern 时保留已有名单；内容相同幂等不广播
    await service.setStudentIdRule(systemId, { pattern: '^\\d{7}$' })
    assert.equal(events.length, 1)
    assert.equal(service.publicSnapshot(systemId)!.version, initialVersion + 1)
    assert.deepEqual(service.adminSnapshot(systemId)!.allowedStudentIds, ['2026001', '2026002'])

    // 只更新名单（沿用现有正则）
    const narrowed = await service.setStudentIdRule(systemId, { allowedStudentIds: ['2026002'] })
    assert.equal(narrowed.allowlistEnabled, true)
    assert.equal(narrowed.studentIdPattern, '^\\d{7}$')
    assert.equal(events.length, 2)
    assert.equal((await service.identify(systemId, { studentId: '2026001' })).ok, false)
    assert.equal((await service.identify(systemId, { studentId: '2026002' })).ok, true)
    // 相同名单幂等
    await service.setStudentIdRule(systemId, { allowedStudentIds: ['2026002'] })
    assert.equal(events.length, 2)

    // null 清空名单，恢复为仅按正则识别
    const cleared = await service.setStudentIdRule(systemId, { allowedStudentIds: null })
    assert.equal(cleared.allowlistEnabled, false)
    assert.deepEqual(service.adminSnapshot(systemId)!.allowedStudentIds, [])
    assert.equal(events.length, 3)
    const anyAllowed = await service.identify(systemId, { studentId: '2026001' })
    assert.equal(anyAllowed.ok, true)
    await service.setStudentIdRule(systemId, { allowedStudentIds: [] })
    assert.equal(events.length, 3, '清空空名单幂等')

    // 同一次请求切换更严格的正则时，名单条目按新正则校验
    const stricter = await service.setStudentIdRule(systemId, {
      pattern: '^[A-Z]{3}$',
      allowedStudentIds: ['ABC', 'ABC'],
    })
    assert.equal(stricter.studentIdPattern, '^[A-Z]{3}$')
    assert.deepEqual(service.adminSnapshot(systemId)!.allowedStudentIds, ['ABC'])
    assert.equal(events.length, 4)
    assert.equal((await service.identify(systemId, { studentId: 'ABC' })).ok, true)
    assert.equal((await service.identify(systemId, { studentId: 'XYZ' })).ok, false)

    // 名单中任一条不符合生效正则时整体拒绝且不改变状态
    const beforeVersion = service.publicSnapshot(systemId)!.version
    await assert.rejects(
      () => service.setStudentIdRule(systemId, { pattern: '^[A-Z]{3}$', allowedStudentIds: ['ABC', '123456'] }),
      EnrollValidationError,
    )
    await assert.rejects(
      () => service.setStudentIdRule(systemId, { allowedStudentIds: ['abc'] }),
      EnrollValidationError,
    )
    assert.equal(service.publicSnapshot(systemId)!.version, beforeVersion, '校验失败不应推进版本')
    assert.equal(events.length, 4, '校验失败不应广播')
    assert.deepEqual(service.adminSnapshot(systemId)!.allowedStudentIds, ['ABC'])
    assert.equal(service.getSystem(systemId)!.studentIdPattern, '^[A-Z]{3}$')

    // 非法类型/条目/超限
    const tooMany = Array.from({ length: MAX_ENROLL_ALLOWLIST + 1 }, (_, i) => `S${String(i).padStart(4, '0')}`)
    for (const bad of [
      { allowedStudentIds: 'ABC' },
      { allowedStudentIds: 123 },
      { allowedStudentIds: { ABC: true } },
      { allowedStudentIds: ['ABC', 123] },
      { allowedStudentIds: ['  '] },
      { allowedStudentIds: ['A\u0000B'] },
      { allowedStudentIds: tooMany },
    ]) {
      await assert.rejects(
        () => service.setStudentIdRule(systemId, bad),
        EnrollValidationError,
        JSON.stringify(bad).slice(0, 80),
      )
    }
    assert.equal(service.publicSnapshot(systemId)!.version, beforeVersion)
    assert.deepEqual(service.adminSnapshot(systemId)!.allowedStudentIds, ['ABC'])
  } finally {
    unsub()
    service.close()
  }
})

test('允许名单持久化：重启后保留；旧 v2 缺失字段回退为空名单', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-hardening-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')

  const { service, systemId } = harness({ file })
  await service.setStudentIdRule(systemId, {
    pattern: '^\\d{7}$',
    allowedStudentIds: ['2026001', '2026002'],
  })
  service.close()

  const saved = JSON.parse(readFileSync(file, 'utf8')) as {
    version: number
    systems: Array<{ allowedStudentIds?: string[]; studentIdPattern: string }>
  }
  assert.equal(saved.version, 2)
  assert.deepEqual(saved.systems[0]!.allowedStudentIds, ['2026001', '2026002'])

  const reloaded = new EnrollService({ file, now: () => FIXED_NOW, identityVerifier: new LocalPlaceholderIdentityVerifier() })
  t.after(() => reloaded.close())
  assert.equal(reloaded.getSystem(systemId)!.allowlistEnabled, true)
  assert.deepEqual(reloaded.adminSnapshot(systemId)!.allowedStudentIds, ['2026001', '2026002'])
  assert.equal((await reloaded.identify(systemId, { studentId: '2026001' })).ok, true)
  const rejected = await reloaded.identify(systemId, { studentId: '2026003' })
  assert.equal(rejected.ok, false)
  if (!rejected.ok) {
    assert.equal(rejected.reason, 'REJECTED')
    assert.equal(rejected.error, '该学号不在本系统的允许名单中，请联系老师')
  }

  // 旧版 v2 文件没有 allowedStudentIds：视为未启用名单
  const legacyFile = join(dir, 'legacy.json')
  writeFileSync(legacyFile, JSON.stringify({
    version: 2,
    systems: [{
      id: 'ABCDEF',
      title: '旧记录',
      ownerHash: OWNER_HASH,
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
      stateVersion: 0,
      phase: 'open',
      startAt: null,
      startedAt: FIXED_NOW,
      closedAt: null,
      courses: [],
    }],
    nonces: [],
  }), 'utf8')
  const legacy = new EnrollService({
    file: legacyFile,
    now: () => FIXED_NOW,
    identityVerifier: new LocalPlaceholderIdentityVerifier(),
  })
  t.after(() => legacy.close())
  const legacySystem = legacy.getSystem('ABCDEF')!
  assert.equal(legacySystem.allowlistEnabled, false)
  assert.deepEqual(legacy.adminSnapshot('ABCDEF')!.allowedStudentIds, [])
  const identified = await legacy.identify('ABCDEF', { studentId: 'S001' })
  assert.equal(identified.ok, true)
  assert.equal(JSON.stringify(legacy.publicSnapshot('ABCDEF')).includes('allowedStudentIds'), false)
})

test('生产默认 fail-closed：默认 verifier 按环境选择，显式注入仍优先', async () => {
  const disabled = createDefaultEnrollIdentityVerifier({ NODE_ENV: 'production' })
  assert.ok(disabled instanceof DisabledEnrollIdentityVerifier)
  assert.equal(disabled.name, 'unconfigured')
  assert.equal(disabled.provisional, false)
  assert.deepEqual(await disabled.verify({
    systemId: 'ABCDEF', systemTitle: '测试', studentId: 'S001',
  }), { ok: false, reason: 'UNAVAILABLE', error: '身份认证服务未配置，请联系管理员' })

  const optIn = createDefaultEnrollIdentityVerifier({
    NODE_ENV: 'production',
    COLANWRITE_ENROLL_ALLOW_PLACEHOLDER: '1',
  })
  assert.ok(optIn instanceof LocalPlaceholderIdentityVerifier)
  assert.equal(optIn.name, 'local-placeholder')
  assert.equal(optIn.provisional, true)

  const envs: NodeJS.ProcessEnv[] = [{}, { NODE_ENV: 'development' }, { NODE_ENV: 'test' }]
  for (const env of envs) {
    const placeholder = createDefaultEnrollIdentityVerifier(env)
    assert.ok(placeholder instanceof LocalPlaceholderIdentityVerifier, JSON.stringify(env))
  }

  // 构造函数默认使用 helper：生产环境无显式 opt-in 时拒绝识别；运行时读取当前 env
  const savedNodeEnv = process.env.NODE_ENV
  const savedOptIn = process.env.COLANWRITE_ENROLL_ALLOW_PLACEHOLDER
  try {
    process.env.NODE_ENV = 'production'
    delete process.env.COLANWRITE_ENROLL_ALLOW_PLACEHOLDER
    const productionService = new EnrollService({ now: () => FIXED_NOW })
    const sys = productionService.createSystem({ title: '生产默认' }, OWNER_HASH)
    assert.deepEqual(productionService.identityInfo(), { provider: 'unconfigured', provisional: false })
    const denied = await productionService.identify(sys.id, { studentId: 'S001' })
    assert.equal(denied.ok, false)
    if (!denied.ok) {
      assert.equal(denied.reason, 'UNAVAILABLE')
      assert.equal(denied.error, '身份认证服务未配置，请联系管理员')
    }
    productionService.close()

    process.env.COLANWRITE_ENROLL_ALLOW_PLACEHOLDER = '1'
    const optedIn = new EnrollService({ now: () => FIXED_NOW })
    const sys2 = optedIn.createSystem({ title: '显式占位' }, OWNER_HASH)
    assert.deepEqual(optedIn.identityInfo(), { provider: 'local-placeholder', provisional: true })
    assert.equal((await optedIn.identify(sys2.id, { studentId: 'S001' })).ok, true)
    optedIn.close()

    delete process.env.COLANWRITE_ENROLL_ALLOW_PLACEHOLDER
    const customVerifier: EnrollIdentityVerifier = {
      name: 'campus-sso',
      provisional: false,
      async verify() {
        return { ok: true, studentId: 'S001', provider: 'campus-sso', provisional: false }
      },
    }
    const explicit = new EnrollService({ now: () => FIXED_NOW, identityVerifier: customVerifier })
    const sys3 = explicit.createSystem({ title: '显式注入' }, OWNER_HASH)
    assert.deepEqual(explicit.identityInfo(), { provider: 'campus-sso', provisional: false })
    assert.equal((await explicit.identify(sys3.id, { studentId: 'S001' })).ok, true)
    explicit.close()
  } finally {
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = savedNodeEnv
    if (savedOptIn === undefined) delete process.env.COLANWRITE_ENROLL_ALLOW_PLACEHOLDER
    else process.env.COLANWRITE_ENROLL_ALLOW_PLACEHOLDER = savedOptIn
  }
})

test('rotateOwnerHash：校验摘要、不推进版本/不广播、旧凭证失效新凭证生效并持久化', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-rotate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const { service, systemId } = harness({ file })
  const events: string[] = []
  const unsub = service.subscribe((id) => events.push(id))
  t.after(() => { unsub(); service.close() })

  await assert.rejects(() => service.rotateOwnerHash(systemId, 'not-a-hash'), EnrollValidationError)
  await assert.rejects(() => service.rotateOwnerHash(systemId, ''), EnrollValidationError)
  await assert.rejects(() => service.rotateOwnerHash('ZZZZZZ', NEXT_OWNER_HASH), EnrollNotFoundError)

  const before = service.getSystem(systemId)!
  assert.equal(await service.verifyOwner(systemId, OWNER_TOKEN), true)
  assert.equal(await service.verifyOwner(systemId, NEXT_OWNER_TOKEN), false)

  await service.rotateOwnerHash(systemId, NEXT_OWNER_HASH)
  assert.equal(await service.verifyOwner(systemId, OWNER_TOKEN), false, '旧创建者凭证应失效')
  assert.equal(await service.verifyOwner(systemId, NEXT_OWNER_TOKEN), true, '新创建者凭证应生效')
  assert.equal(service.publicSnapshot(systemId)!.version, 0, '不推进 stateVersion')
  assert.equal(service.getSystem(systemId)!.updatedAt, before.updatedAt, '不改动 updatedAt')
  assert.equal(events.length, 0, '不通知监听者')

  const reloaded = new EnrollService({ file, now: () => FIXED_NOW })
  t.after(() => reloaded.close())
  assert.equal(await reloaded.verifyOwner(systemId, OWNER_TOKEN), false)
  assert.equal(await reloaded.verifyOwner(systemId, NEXT_OWNER_TOKEN), true)

  // 压实后快照也应包含新创建者摘要（本次轮换此前只写入了 WAL）
  service.close()
  const disk = JSON.parse(readFileSync(file, 'utf8')) as { systems: Array<{ id: string; ownerHash: string | null }> }
  assert.equal(disk.systems.find((s) => s.id === systemId)!.ownerHash, NEXT_OWNER_HASH)
})

test('rotateOwnerHash：持久化失败时回滚创建者摘要并重抛', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-rotate-rollback-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const storeDir = join(dir, 'store')
  mkdirSync(storeDir)
  const file = join(storeDir, 'enroll.json')
  const service = new EnrollService({ file, now: () => FIXED_NOW })
  t.after(() => service.close())
  const system = service.createSystem({ title: '回滚创建者' }, OWNER_HASH)
  const events: string[] = []
  service.subscribe((id) => events.push(id))

  const backup = join(dir, 'store-backup')
  renameSync(storeDir, backup)
  writeFileSync(storeDir, 'blocker', 'utf8') // 让持久化必然失败
  await assert.rejects(() => service.rotateOwnerHash(system.id, NEXT_OWNER_HASH), EnrollPersistenceError)
  assert.equal(await service.verifyOwner(system.id, OWNER_TOKEN), true, '旧凭证在回滚后仍有效')
  assert.equal(await service.verifyOwner(system.id, NEXT_OWNER_TOKEN), false)
  assert.equal(events.length, 0)

  rmSync(storeDir, { force: true })
  renameSync(backup, storeDir)
  await service.rotateOwnerHash(system.id, NEXT_OWNER_HASH)
  assert.equal(await service.verifyOwner(system.id, OWNER_TOKEN), false)
  assert.equal(await service.verifyOwner(system.id, NEXT_OWNER_TOKEN), true)
  assert.equal(events.length, 0)
})
