import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import {
  OWNER_TRANSFER_ALPHABET, OWNER_TRANSFER_CODE_LENGTH, OWNER_TRANSFER_MAX_ACTIVE,
  OWNER_TRANSFER_TTL_MS, formatOwnerTransferCode, isValidOwnerTransferCode,
  normalizeOwnerTransferCode, ownerTransferErrorText,
} from '@colanwrite/shared/ownerTransfer'
import { OwnerTransferLimitError, OwnerTransferStore } from '../src/ownerTransfer.ts'

/** 构造全部为同一字节值的 16 字节序列，用于确定性地生成指定字符 */
function uniform(value: number): number[] {
  return Array.from({ length: 16 }, () => value)
}

/** 按调用顺序依次返回给定字节序列（用尽后重复最后一段） */
function fixedBytes(...sequences: number[][]): (size: number) => Uint8Array {
  let call = 0
  return (size: number) => {
    const seq = sequences[Math.min(call, sequences.length - 1)] ?? []
    call += 1
    const out = new Uint8Array(size)
    if (seq.length === 0) return out
    for (let i = 0; i < size; i++) out[i] = seq[i % seq.length] ?? 0
    return out
  }
}

test('转移码常量与格式化/规范化：大小写、分隔符、歧义映射与非法输入', () => {
  assert.equal(OWNER_TRANSFER_TTL_MS, 10 * 60 * 1000)
  assert.equal(OWNER_TRANSFER_CODE_LENGTH, 12)
  assert.equal(OWNER_TRANSFER_MAX_ACTIVE, 1000)
  assert.equal(OWNER_TRANSFER_ALPHABET.length, 32)
  assert.equal(new Set(OWNER_TRANSFER_ALPHABET).size, 32)

  assert.equal(normalizeOwnerTransferCode('abcd-efgh-jkmn'), 'ABCDEFGHJKMN')
  assert.equal(normalizeOwnerTransferCode(' abcd efgh jkmn '), 'ABCDEFGHJKMN')
  assert.equal(normalizeOwnerTransferCode('ooii ll11 2345'), '001111112345', 'O→0、I/L→1 歧义映射')
  assert.equal(normalizeOwnerTransferCode('ABCD-EFGH-JKMN'), 'ABCDEFGHJKMN')
  assert.equal(normalizeOwnerTransferCode('ABCD-EFGH-JK'), null, '长度不足')
  assert.equal(normalizeOwnerTransferCode('ABCD-EFGH-JKMNU'), null, '长度超限')
  assert.equal(normalizeOwnerTransferCode('ABCD-EFGH-JKMU'), null, 'U 不属于字母表')
  assert.equal(normalizeOwnerTransferCode('ABCD_EFGH_JKMN'), null, '下划线不接受')
  assert.equal(normalizeOwnerTransferCode('ABCD-EFGH-JKM!'), null)
  assert.equal(normalizeOwnerTransferCode(''), null)
  assert.equal(normalizeOwnerTransferCode('x'.repeat(129)), null)

  assert.equal(formatOwnerTransferCode('abcdefghjkmn'), 'ABCD-EFGH-JKMN')
  assert.equal(formatOwnerTransferCode('ABCD-EFGH-JKMN'), 'ABCD-EFGH-JKMN')
  assert.equal(isValidOwnerTransferCode('abcd-efgh-jkmn'), true)
  assert.equal(isValidOwnerTransferCode('abcd-efgh-jkmu'), false)
})

test('ownerTransferErrorText 统一错误文案并处理 Retry-After 秒数', () => {
  assert.equal(ownerTransferErrorText(new DOMException('aborted', 'AbortError')), '请求超时，请稍后重试')
  assert.equal(ownerTransferErrorText({ status: 429, message: '', retryAfterSeconds: 12 }), '操作过于频繁，请在约 12 秒后重试')
  assert.equal(ownerTransferErrorText({ status: 429, message: '请求过于频繁' }), '请求过于频繁')
  assert.equal(ownerTransferErrorText({ status: 503, message: '' }), '转移服务繁忙或转移码数量已达上限，请稍后重试')
  assert.equal(ownerTransferErrorText({ status: 404, message: '' }), '转移码无效、已过期或已被使用')
  assert.equal(ownerTransferErrorText({ status: 400, message: '' }), '转移码格式不正确')
  assert.equal(ownerTransferErrorText({ status: 401, message: '' }), '管理权限已失效或无权执行该操作')
  assert.equal(ownerTransferErrorText({ status: 500, message: '内部错误' }), '内部错误')
  assert.equal(ownerTransferErrorText('oops'), '转移失败，请稍后重试')
})

test('issue 生成 12 位分组转移码并设置 10 分钟有效期', async () => {
  const now = 1_700_000_000_000
  const store = new OwnerTransferStore({ now: () => now, randomBytes: fixedBytes(uniform(0)) })
  const created = await store.issue('collect', 'ABC123')
  assert.equal(created.code, '0000-0000-0000')
  assert.equal(created.expiresAt, now + OWNER_TRANSFER_TTL_MS)
  assert.equal(store.size(), 1)

  const claim = await store.claim(created.code)
  assert.ok(claim)
  assert.equal(claim.kind, 'collect')
  assert.equal(claim.id, 'ABC123')
  assert.equal(claim.expiresAt, created.expiresAt)
  claim.complete()
  assert.equal(store.size(), 0)
})

test('默认构造使用真实随机源生成合法且一次性的转移码', async () => {
  const store = new OwnerTransferStore()
  const created = await store.issue('collect', 'FORM02')
  assert.match(created.code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
  assert.equal(isValidOwnerTransferCode(created.code), true)
  assert.ok(created.expiresAt > Date.now())
  const claim = await store.claim(created.code)
  assert.ok(claim)
  assert.equal(claim.kind, 'collect')
  claim.complete()
})

test('claim 接受小写/空格/短横线并映射 O→0、I/L→1；非法输入返回 null', async () => {
  const zeros = new OwnerTransferStore({ randomBytes: fixedBytes(uniform(0)) })
  const zeroCode = await zeros.issue('enroll', 'ENR001')
  assert.equal(zeroCode.code, '0000-0000-0000')
  const claimZero = await zeros.claim('  oooo oooo oooo  ')
  assert.ok(claimZero)
  assert.equal(claimZero.kind, 'enroll')
  assert.equal(claimZero.id, 'ENR001')
  claimZero.complete()

  const ones = new OwnerTransferStore({ randomBytes: fixedBytes(uniform(1)) })
  const oneCode = await ones.issue('collect', 'COL001')
  assert.equal(oneCode.code, '1111-1111-1111')
  const claimOne = await ones.claim('iiii-llll-1111')
  assert.ok(claimOne)
  assert.equal(claimOne.id, 'COL001')
  claimOne.complete()

  assert.equal(await zeros.claim('uuuu-uuuu-uuuu'), null)
  assert.equal(await zeros.claim('0000-0000-000'), null)
  assert.equal(await zeros.claim('0000_0000_0000'), null)
  assert.equal(await zeros.claim(''), null)
})

test('claim 单次使用且并发只有一个成功；complete 后不可再用', async () => {
  const store = new OwnerTransferStore({ randomBytes: fixedBytes(uniform(5)) })
  const { code } = await store.issue('enroll', 'SYS001')
  const results = await Promise.all([store.claim(code), store.claim(code)])
  assert.equal(results.filter((item) => item !== null).length, 1)
  const winner = results.find((item) => item !== null)
  assert.ok(winner)
  assert.equal(await store.claim(code), null)
  assert.equal(store.size(), 0)

  winner.complete()
  winner.restore()
  assert.equal(await store.claim(code), null, 'complete 后 restore 不应复活转移码')
  assert.equal(store.size(), 0)
})

test('restore 在兑换失败后允许重试，complete 后永久消费', async () => {
  const store = new OwnerTransferStore({ randomBytes: fixedBytes(uniform(4)) })
  const { code, expiresAt } = await store.issue('collect', 'FORM01')

  const failed = await store.claim(code)
  assert.ok(failed)
  failed.restore()
  assert.equal(store.size(), 1, '回滚后条目回到存储')

  const retry = await store.claim(code)
  assert.ok(retry)
  assert.equal(retry.kind, 'collect')
  assert.equal(retry.id, 'FORM01')
  assert.equal(retry.expiresAt, expiresAt)
  retry.restore()

  const finalClaim = await store.claim(code)
  assert.ok(finalClaim)
  finalClaim.commit()
  finalClaim.restore()
  assert.equal(await store.claim(code), null, 'commit 与 complete 等价')
  assert.equal(store.size(), 0)
})

test('过期转移码不可认领，restore 不会复活过期码，issue 会清理过期条目', async () => {
  let now = 1_000
  const store = new OwnerTransferStore({
    now: () => now,
    randomBytes: fixedBytes(uniform(0), uniform(1)),
  })
  const first = await store.issue('collect', 'F1')
  assert.equal(first.expiresAt, 1_000 + OWNER_TRANSFER_TTL_MS)

  const claim = await store.claim(first.code)
  assert.ok(claim)
  now = first.expiresAt - 1
  claim.restore()
  assert.equal(store.size(), 1, '过期前回滚仍有效')

  const live = await store.claim(first.code)
  assert.ok(live)
  now = first.expiresAt
  live.restore()
  assert.equal(store.size(), 0, '过期后 restore 不再放回')
  assert.equal(await store.claim(first.code), null, '恰好到期即失效')

  now = first.expiresAt + 5_000
  const fresh = await store.issue('enroll', 'SYS002')
  assert.notEqual(fresh.code, first.code)
  assert.equal(fresh.expiresAt, now + OWNER_TRANSFER_TTL_MS)
})

test('活跃转移码达到上限时抛出 OwnerTransferLimitError，过期清理后可恢复签发', async () => {
  let now = 100_000
  const store = new OwnerTransferStore({
    now: () => now,
    maxActive: 2,
    randomBytes: fixedBytes(uniform(6), uniform(7), uniform(8)),
  })
  const first = await store.issue('collect', 'F1')
  const second = await store.issue('enroll', 'S1')
  assert.equal(store.size(), 2)

  await assert.rejects(store.issue('collect', 'F2'), (error: unknown) => {
    assert.ok(error instanceof OwnerTransferLimitError)
    assert.equal(error.code, 'OWNER_TRANSFER_LIMIT')
    return true
  })
  assert.equal(store.size(), 2, '上限拒绝不应驱逐未过期条目')

  now = Math.max(first.expiresAt, second.expiresAt)
  const third = await store.issue('collect', 'F2')
  assert.equal(third.code, '8888-8888-8888')
  assert.equal(store.size(), 1)
})

test('生成码摘要冲突时自动重试，存储中摘要唯一且不含明文', async () => {
  const store = new OwnerTransferStore({
    randomBytes: fixedBytes(uniform(0), uniform(0), uniform(1)),
  })
  const first = await store.issue('collect', 'F1')
  const second = await store.issue('collect', 'F2')
  assert.equal(first.code, '0000-0000-0000')
  assert.equal(second.code, '1111-1111-1111', '首次生成的相同摘要应被跳过')
  assert.equal(store.size(), 2)
})

test('存储仅保留规范化码的 SHA-256 摘要，绝不保存明文', async () => {
  const store = new OwnerTransferStore({ randomBytes: fixedBytes(uniform(10)) })
  const { code } = await store.issue('enroll', 'SYS003')
  const normalized = normalizeOwnerTransferCode(code)
  assert.equal(normalized, 'AAAAAAAAAAAA')

  const entries = (store as unknown as {
    entries: Map<string, { kind: string; id: string; digest: Buffer; expiresAt: number }>
  }).entries
  assert.equal(entries.size, 1, '只应存一条摘要记录')
  const firstEntry = [...entries.entries()][0]
  assert.ok(firstEntry)
  const [key, entry] = firstEntry

  const expectedDigest = createHash('sha256').update(normalized, 'utf8').digest()
  assert.equal(key, expectedDigest.toString('hex'))
  assert.equal(Buffer.compare(entry.digest, expectedDigest), 0)
  assert.equal(key.includes(normalized), false)
  assert.equal(entry.kind, 'enroll')
  assert.equal(entry.id, 'SYS003')

  const serialized = JSON.stringify({
    key,
    kind: entry.kind,
    id: entry.id,
    digest: entry.digest.toString('hex'),
    expiresAt: entry.expiresAt,
  })
  assert.equal(serialized.includes(normalized), false)
  assert.equal(serialized.includes(code), false)
})

test('issue 拒绝非法类型/空目标，构造选项校验上限与 TTL', async () => {
  const store = new OwnerTransferStore({ randomBytes: fixedBytes(uniform(11)) })
  await assert.rejects(store.issue('room' as never, 'F1'), TypeError)
  await assert.rejects(store.issue('enroll', '   '), TypeError)
  assert.throws(() => new OwnerTransferStore({ maxActive: 0 }), RangeError)
  assert.throws(() => new OwnerTransferStore({ ttlMs: 0 }), RangeError)
  assert.equal(store.size(), 0)
})
