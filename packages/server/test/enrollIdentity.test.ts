import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import { ENROLL_IDENTITY_TTL_MS } from '@colanwrite/shared/enroll'
import { EnrollPersistenceError, EnrollService } from '../src/enroll.ts'
import type { EnrollServiceOptions } from '../src/enroll.ts'
import { MAX_ENROLL_IDENTITY_TOKEN_LENGTH, enrollIdentityKeyringPath } from '../src/enroll-identity.ts'
import { enrollWalPathFor } from '../src/enroll-store.ts'

const OWNER_TOKEN = 'a'.repeat(64)
const OWNER_HASH = await hashPassword(OWNER_TOKEN)
const NEXT_OWNER_TOKEN = 'b'.repeat(64)
const NEXT_OWNER_HASH = await hashPassword(NEXT_OWNER_TOKEN)
const PERSIST_OFF = { idleCompactMs: 0, compactIntervalMs: 0 }

let nonceSeq = 0
function nonce(): string {
  nonceSeq += 1
  return `identity_nonce_${String(nonceSeq).padStart(6, '0')}_${Math.random().toString(36).slice(2, 8)}`
}

function makeService(file: string | null, now: () => number, extra: Partial<EnrollServiceOptions> = {}): EnrollService {
  return new EnrollService({
    file,
    now,
    env: {},
    persistence: PERSIST_OFF,
    ...extra,
  })
}

function flipMiddle(part: string): string {
  assert.ok(part.length > 3)
  const index = Math.min(5, part.length - 1)
  const replacement = part[index] === 'A' ? 'B' : 'A'
  return part.slice(0, index) + replacement + part.slice(index + 1)
}

interface TokenClaims {
  v: number
  kid: string
  systemId: string
  systemInstance: string
  studentId: string
  displayName?: string
  provider: string
  provisional: boolean
  verifiedAt: number
  expiresAt: number
}

function decodeClaims(token: string): TokenClaims {
  const parts = token.split('.')
  assert.equal(parts.length, 3)
  return JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as TokenClaims
}

interface KeyringShape {
  version: number
  checksum: string
  activeKid: string
  keys: Array<{ kid: string; secret: string; createdAt: number }>
}

function readKeyring(path: string): KeyringShape {
  return JSON.parse(readFileSync(path, 'utf8')) as KeyringShape
}

test('签名 token 跨重启有效：密钥环不存学生信息/明文且权限受限；篡改、错系统、过期、删除均拒绝', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-identity-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const keyFile = enrollIdentityKeyringPath(file)
  const now = 1_700_000_000_000
  const ttl = 60_000

  const s1 = makeService(file, () => now, { identityTtlMs: ttl })
  const sys = s1.createSystem({
    title: '身份系统', courses: [{ id: 'c1', title: '课程一', capacity: 5 }],
  }, OWNER_HASH)
  await s1.startSystem(sys.id)
  assert.equal(existsSync(keyFile), false, '尚未签发 token 前不创建密钥环')
  const identified = await s1.identify(sys.id, { studentId: 'S001', displayName: '张三' })
  assert.equal(identified.ok, true)
  if (!identified.ok) throw new Error('identify failed')
  const token = identified.identityToken
  assert.ok(token.length > 128, '签名 token 应超过创建者 token 的 128 长度上限')
  assert.ok(token.length <= MAX_ENROLL_IDENTITY_TOKEN_LENGTH)
  assert.equal(identified.identity.systemId, sys.id)
  assert.equal(identified.identity.studentId, 'S001')
  assert.equal(identified.identity.displayName, '张三')
  assert.equal(identified.identity.verifiedAt, now)
  assert.equal(identified.identity.expiresAt, now + ttl)
  assert.equal(identified.identity.provider, 'local-placeholder')
  assert.equal(identified.identity.provisional, true)

  await s1.enroll(sys.id, { courseId: 'c1', studentId: 'S001', nonce: nonce() })

  // 密钥环文件存在且不包含学号、显示名、token、系统短码
  assert.equal(existsSync(keyFile), true)
  const keyringRaw = readFileSync(keyFile, 'utf8')
  for (const secretValue of ['S001', '张三', token, sys.id, 'identityToken']) {
    assert.equal(keyringRaw.includes(secretValue), false, `密钥环不得包含 ${secretValue}`)
  }
  const keyring = readKeyring(keyFile)
  assert.equal(keyring.version, 1)
  assert.match(keyring.checksum, /^[0-9a-f]{64}$/)
  assert.equal(keyring.keys.length, 1)
  assert.equal(keyring.keys[0]!.kid, keyring.activeKid)
  assert.match(keyring.keys[0]!.secret, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(keyring.keys[0]!.createdAt, now)
  if (process.platform !== 'win32') {
    assert.equal(statSync(keyFile).mode & 0o777, 0o600, '密钥环文件权限应为 0600')
  }
  // 快照/WAL 中不落身份 token 或 claims
  const snapshotRaw = readFileSync(file, 'utf8')
  const walRaw = readFileSync(enrollWalPathFor(file), 'utf8')
  for (const raw of [snapshotRaw, walRaw]) {
    assert.equal(raw.includes(token), false)
    assert.equal(raw.includes('identityToken'), false)
    assert.equal(raw.includes('systemInstance'), false)
  }

  // 重启后同一个文件/密钥环仍接受旧 token；公开快照返回本人选课状态
  const s2 = makeService(file, () => now, { identityTtlMs: ttl })
  assert.deepEqual(s2.resolveIdentity(sys.id, token), identified.identity)
  const mine = s2.publicSnapshot(sys.id, s2.resolveIdentity(sys.id, token))!
  assert.equal(mine.viewer?.studentId, 'S001')
  assert.equal(mine.viewer?.displayName, '张三')
  assert.deepEqual(mine.viewer?.enrolled.map((item) => item.courseId), ['c1'])

  // 篡改 payload / 签名
  const parts = token.split('.')
  assert.equal(parts.length, 3)
  assert.equal(s2.resolveIdentity(sys.id, `${parts[0]}.${flipMiddle(parts[1]!)}.${parts[2]}`), null)
  assert.equal(s2.resolveIdentity(sys.id, `${parts[0]}.${parts[1]}.${flipMiddle(parts[2]!)}`), null)
  assert.equal(s2.resolveIdentity(sys.id, `v0.${parts[1]}.${parts[2]}`), null)

  // 畸形/超长 token
  for (const bad of [
    '', 'abc', 'v1.x.y', `${token}.extra`, 'v1.' + 'A'.repeat(1600) + '.' + 'A'.repeat(43),
    'x'.repeat(MAX_ENROLL_IDENTITY_TOKEN_LENGTH + 1), 'v1.' + parts[1] + '.not+base64url',
  ]) {
    assert.equal(s2.resolveIdentity(sys.id, bad), null, `应拒绝畸形 token: ${bad.slice(0, 24)}`)
  }
  assert.equal(s2.resolveIdentity(sys.id, 12345), null)
  assert.equal(s2.resolveIdentity(sys.id, null), null)

  // 其他系统拒绝该 token
  const other = s2.createSystem({ title: '其他系统' }, OWNER_HASH)
  assert.equal(s2.resolveIdentity(other.id, token), null)

  // 到期边界：expiresAt 前仍有效，等于 expiresAt 即失效
  const alive = makeService(file, () => now + ttl - 1, { identityTtlMs: ttl })
  assert.deepEqual(alive.resolveIdentity(sys.id, token), identified.identity)
  const expired = makeService(file, () => now + ttl, { identityTtlMs: ttl })
  assert.equal(expired.resolveIdentity(sys.id, token), null)

  // 创建者凭证轮换不影响学生 token
  const rotating = makeService(file, () => now + ttl - 1, { identityTtlMs: ttl })
  await rotating.rotateOwnerHash(sys.id, NEXT_OWNER_HASH)
  assert.equal(await rotating.verifyOwner(sys.id, OWNER_TOKEN), false)
  assert.equal(await rotating.verifyOwner(sys.id, NEXT_OWNER_TOKEN), true)
  assert.deepEqual(rotating.resolveIdentity(sys.id, token), identified.identity)

  // 删除系统后旧 token 失效
  await rotating.deleteSystem(sys.id)
  assert.equal(rotating.resolveIdentity(sys.id, token), null)
  assert.equal(rotating.publicSnapshot(sys.id), null)
})

test('密钥环损坏拒绝启动且保留原文件；密钥环丢失后旧 token 失效', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-keyring-corrupt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const keyFile = enrollIdentityKeyringPath(file)
  const now = 1_700_000_000_000

  const setup = makeService(file, () => now)
  const sys = setup.createSystem({ title: '密钥环校验' }, OWNER_HASH)
  await setup.startSystem(sys.id)
  const identified = await setup.identify(sys.id, { studentId: 'S001' })
  assert.equal(identified.ok, true)
  if (!identified.ok) throw new Error('identify failed')
  setup.close()
  assert.equal(existsSync(keyFile), true)
  const goodRaw = readFileSync(keyFile, 'utf8')
  const good = JSON.parse(goodRaw) as KeyringShape

  // 校验和不匹配：拒绝启动且文件字节不变
  const badChecksum = JSON.parse(goodRaw) as KeyringShape
  badChecksum.checksum = (good.checksum.startsWith('0') ? '1' : '0') + good.checksum.slice(1)
  writeFileSync(keyFile, JSON.stringify(badChecksum), 'utf8')
  const badChecksumBytes = readFileSync(keyFile)
  assert.throws(() => makeService(file, () => now), EnrollPersistenceError)
  assert.deepEqual(readFileSync(keyFile), badChecksumBytes)

  // 密钥内容被篡改但校验和未更新：同样拒绝
  const badSecret = JSON.parse(goodRaw) as KeyringShape
  badSecret.keys[0]!.secret = 'A'.repeat(43)
  writeFileSync(keyFile, JSON.stringify(badSecret), 'utf8')
  const badSecretBytes = readFileSync(keyFile)
  assert.throws(() => makeService(file, () => now), EnrollPersistenceError)
  assert.deepEqual(readFileSync(keyFile), badSecretBytes)

  // 恢复后可作为对照正常加载
  writeFileSync(keyFile, goodRaw, 'utf8')
  const restored = makeService(file, () => now)
  assert.deepEqual(restored.resolveIdentity(sys.id, identified.identityToken), identified.identity)

  // 密钥环丢失后新实例使用新临时密钥，旧 token 不再通过
  rmSync(keyFile)
  const lost = makeService(file, () => now)
  assert.equal(lost.resolveIdentity(sys.id, identified.identityToken), null)
  assert.equal(existsSync(keyFile), false, '尚未签发新 token 前不写密钥环')
})

test('密钥环多密钥轮换：旧 token 到期前持续有效，新 token 使用新 kid，重启后保留全部密钥', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-keyring-rotate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const keyFile = enrollIdentityKeyringPath(file)
  const now = 1_700_000_000_000
  const ttl = 60_000

  const s1 = makeService(file, () => now, { identityTtlMs: ttl })
  const sys = s1.createSystem({ title: '密钥轮换' }, OWNER_HASH)
  await s1.startSystem(sys.id)
  const idA = await s1.identify(sys.id, { studentId: 'S001' })
  assert.equal(idA.ok, true)
  if (!idA.ok) throw new Error('identify failed')
  const tokenA = idA.identityToken
  const oldKid = readKeyring(keyFile).activeKid
  assert.equal(decodeClaims(tokenA).kid, oldKid)

  const newKid = s1.rotateIdentityKey()
  assert.notEqual(newKid, oldKid)
  const keyringAfterRotate = readKeyring(keyFile)
  assert.equal(keyringAfterRotate.activeKid, newKid)
  assert.equal(keyringAfterRotate.keys.length, 2)
  assert.ok(keyringAfterRotate.keys.some((item) => item.kid === oldKid))
  assert.ok(keyringAfterRotate.keys.some((item) => item.kid === newKid))

  const idB = await s1.identify(sys.id, { studentId: 'S002' })
  assert.equal(idB.ok, true)
  if (!idB.ok) throw new Error('identify failed')
  const tokenB = idB.identityToken
  assert.equal(decodeClaims(tokenB).kid, newKid, '新 token 应使用新活跃密钥')
  assert.deepEqual(s1.resolveIdentity(sys.id, tokenA), idA.identity, '旧 token 仍可用旧密钥校验')
  assert.deepEqual(s1.resolveIdentity(sys.id, tokenB), idB.identity)

  // 重启加载多密钥密钥环
  const s2 = makeService(file, () => now, { identityTtlMs: ttl })
  assert.deepEqual(s2.resolveIdentity(sys.id, tokenA), idA.identity)
  assert.deepEqual(s2.resolveIdentity(sys.id, tokenB), idB.identity)

  const thirdKid = s2.rotateIdentityKey()
  assert.ok(thirdKid !== oldKid && thirdKid !== newKid)
  assert.equal(readKeyring(keyFile).keys.length, 3)
  assert.deepEqual(s2.resolveIdentity(sys.id, tokenA), idA.identity)
  assert.deepEqual(s2.resolveIdentity(sys.id, tokenB), idB.identity)
  const idC = await s2.identify(sys.id, { studentId: 'S003' })
  assert.equal(idC.ok, true)
  if (idC.ok) assert.equal(decodeClaims(idC.identityToken).kid, thirdKid)
})

test('固定共享密钥/环境变量与 TTL 覆盖：不创建密钥环文件，跨实例有效且不同密钥拒绝', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-identity-secret-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = 1_700_000_000_000
  const secret = 'colanwrite-unit-test-only-identity-secret'

  // 选项 identitySecret + identityTtlMs
  {
    const file = join(dir, 'option.json')
    const keyFile = enrollIdentityKeyringPath(file)
    const s1 = makeService(file, () => now, { identitySecret: secret, identityTtlMs: 50 })
    const sys = s1.createSystem({ title: '固定密钥' }, OWNER_HASH)
    await s1.startSystem(sys.id)
    const identified = await s1.identify(sys.id, { studentId: 'S001' })
    assert.equal(identified.ok, true)
    if (!identified.ok) throw new Error('identify failed')
    assert.equal(identified.identity.expiresAt, now + 50)
    assert.equal(decodeClaims(identified.identityToken).kid.startsWith('static-'), true)
    assert.equal(existsSync(keyFile), false, '固定密钥不创建密钥环文件')
    assert.equal(existsSync(enrollWalPathFor(file)), true)

    const s2 = makeService(file, () => now + 49, { identitySecret: secret, identityTtlMs: 50 })
    assert.deepEqual(s2.resolveIdentity(sys.id, identified.identityToken), identified.identity)
    const sExpired = makeService(file, () => now + 50, { identitySecret: secret, identityTtlMs: 50 })
    assert.equal(sExpired.resolveIdentity(sys.id, identified.identityToken), null)
    const wrongSecret = makeService(file, () => now, { identitySecret: 'different-unit-test-secret' })
    assert.equal(wrongSecret.resolveIdentity(sys.id, identified.identityToken), null)
  }

  // 环境变量 COLANWRITE_ENROLL_IDENTITY_SECRET / COLANWRITE_ENROLL_IDENTITY_TTL_MS
  {
    const file = join(dir, 'env.json')
    const env = {
      COLANWRITE_ENROLL_IDENTITY_SECRET: secret,
      COLANWRITE_ENROLL_IDENTITY_TTL_MS: '1234',
    }
    const s1 = makeService(file, () => now, { env })
    const sys = s1.createSystem({ title: '环境密钥' }, OWNER_HASH)
    await s1.startSystem(sys.id)
    const identified = await s1.identify(sys.id, { studentId: 'S001' })
    assert.equal(identified.ok, true)
    if (!identified.ok) throw new Error('identify failed')
    assert.equal(identified.identity.expiresAt, now + 1234)
    assert.equal(existsSync(enrollIdentityKeyringPath(file)), false)
    const s2 = makeService(file, () => now + 1233, { env })
    assert.deepEqual(s2.resolveIdentity(sys.id, identified.identityToken), identified.identity)
    const expired = makeService(file, () => now + 1234, { env })
    assert.equal(expired.resolveIdentity(sys.id, identified.identityToken), null)
    // 选项 TTL 优先于环境变量
    const s3 = makeService(file, () => now, { env, identityTtlMs: 500 })
    const id3 = await s3.identify(sys.id, { studentId: 'S002' })
    assert.equal(id3.ok, true)
    if (id3.ok) assert.equal(id3.identity.expiresAt, now + 500)
  }
})

test('系统实例绑定：同短码重建/缺失 instanceId 的旧 v2 文件拒绝旧 token；重启后新签发 token 有效', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-identity-instance-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'enroll.json')
  const now = 1_700_000_000_000

  const s1 = makeService(file, () => now, { identityTtlMs: 60_000 })
  const sys = s1.createSystem({
    title: '实例绑定', courses: [{ id: 'c1', title: '课程', capacity: 2 }],
  }, OWNER_HASH)
  await s1.startSystem(sys.id)
  const identified = await s1.identify(sys.id, { studentId: 'S001' })
  assert.equal(identified.ok, true)
  if (!identified.ok) throw new Error('identify failed')
  const token = identified.identityToken
  s1.close()

  interface Snapshot {
    version: number
    checksum?: string
    systems: Array<Record<string, any>>
    nonces: unknown[]
  }
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Snapshot
  assert.equal(raw.version, 2)
  assert.match(raw.systems[0]!.instanceId, /^[0-9a-f]{32}$/)
  assert.match(raw.checksum ?? '', /^[0-9a-f]{64}$/)

  const validRestart = makeService(file, () => now, { identityTtlMs: 60_000 })
  assert.deepEqual(validRestart.resolveIdentity(sys.id, token), identified.identity)

  // 模拟删除后用同一短码重建（实例标识改变），故意去掉 checksum 模拟旧 v2 编辑后的文件
  const recreated = JSON.parse(JSON.stringify(raw)) as Snapshot
  recreated.systems[0]!.instanceId = 'f'.repeat(32)
  delete recreated.checksum
  writeFileSync(file, JSON.stringify(recreated), 'utf8')
  const recreatedSvc = makeService(file, () => now, { identityTtlMs: 60_000 })
  assert.equal(recreatedSvc.getSystem(sys.id)!.title, '实例绑定')
  assert.equal(recreatedSvc.resolveIdentity(sys.id, token), null, '同短码新实例必须拒绝旧 token')
  // 新实例上重新识别得到的 token 绑定新 instanceId 且可用
  const fresh = await recreatedSvc.identify(sys.id, { studentId: 'S001' })
  assert.equal(fresh.ok, true)
  if (!fresh.ok) throw new Error('identify failed')
  const freshClaims = decodeClaims(fresh.identityToken)
  assert.equal(freshClaims.systemInstance, 'f'.repeat(32))
  assert.deepEqual(recreatedSvc.resolveIdentity(sys.id, fresh.identityToken), fresh.identity)

  // 旧 v2 完全缺少 instanceId：按 legacy:${id}:${createdAt} 回退，仍可加载但旧 token 不匹配
  const legacy = JSON.parse(JSON.stringify(raw)) as Snapshot
  delete legacy.systems[0]!.instanceId
  delete legacy.checksum
  writeFileSync(file, JSON.stringify(legacy), 'utf8')
  const legacySvc = makeService(file, () => now, { identityTtlMs: 60_000 })
  assert.equal(legacySvc.getSystem(sys.id)!.title, '实例绑定')
  assert.equal(legacySvc.resolveIdentity(sys.id, token), null)
})

test('仅内存服务保持原语义：临时密钥签发、校验与默认 2 小时到期，不落盘密钥环', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-identity-memory-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const now = 1_700_000_000_000

  const svc = makeService(null, () => now, { env: { COLANWRITE_ENROLL_IDENTITY_TTL_MS: '' } })
  const sys = svc.createSystem({
    title: '内存服务', courses: [{ id: 'c1', title: '课程', capacity: 2 }],
  }, OWNER_HASH)
  await svc.startSystem(sys.id)
  const identified = await svc.identify(sys.id, { studentId: 'S001', displayName: '李四' })
  assert.equal(identified.ok, true)
  if (!identified.ok) throw new Error('identify failed')
  const token = identified.identityToken
  assert.equal(identified.identity.expiresAt, now + ENROLL_IDENTITY_TTL_MS)
  assert.deepEqual(svc.resolveIdentity(sys.id, token), identified.identity)
  const mine = svc.publicSnapshot(sys.id, svc.resolveIdentity(sys.id, token))!
  assert.equal(mine.viewer?.studentId, 'S001')
  assert.equal(svc.resolveIdentity(sys.id, `${token}.x`), null)

  // 内存服务重启后不保留状态，旧 token 不可在其他实例复用
  const other = makeService(null, () => now)
  assert.equal(other.resolveIdentity(sys.id, token), null)
  svc.close()
})
