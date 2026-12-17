import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto'
import {
  OWNER_TRANSFER_ALPHABET, OWNER_TRANSFER_CODE_LENGTH, OWNER_TRANSFER_MAX_ACTIVE,
  OWNER_TRANSFER_TTL_MS, formatOwnerTransferCode, isValidOwnerTransferCode,
  normalizeOwnerTransferCode,
  type OwnerTransferCreateResponse, type OwnerTransferKind,
} from '@colanwrite/shared/ownerTransfer'

export { formatOwnerTransferCode, isValidOwnerTransferCode, normalizeOwnerTransferCode }

/**
 * 管理权限一次性转移码的内存存储。
 *
 * 安全边界：
 * - 转移码只在生成响应里以明文返回一次，存储里仅保存规范化码的 SHA-256 摘要；
 * - 不落盘、不持久化，服务重启后所有未使用的转移码自动失效；
 * - 单次使用：claim() 同步移除条目，并发兑换只有一个调用能拿到 claim；
 * - 兑换后由调用方轮换 ownerHash（服务层负责），失败时调用 claim.restore() 回滚，
 *   成功时调用 claim.complete() 永久消费；
 * - 过期与数量上限都有硬约束，避免被当成无限生成器或长期凭证。
 */

export interface OwnerTransferStoreOptions {
  /** 可注入时钟（测试用），默认 Date.now */
  now?: () => number
  /** 可注入随机字节源（测试用），默认 node:crypto randomBytes */
  randomBytes?: (size: number) => Uint8Array
  /** 活跃转移码上限，默认 OWNER_TRANSFER_MAX_ACTIVE */
  maxActive?: number
  /** 单个码有效期，默认 OWNER_TRANSFER_TTL_MS */
  ttlMs?: number
}

export interface OwnerTransferClaim {
  readonly kind: OwnerTransferKind
  readonly id: string
  readonly expiresAt: number
  /** 兑换成功：永久消费该转移码，此后 restore() 无效 */
  complete(): void
  /** complete() 的别名，便于按提交语义命名 */
  commit(): void
  /** 兑换失败回滚：若尚未消费且未过期，放回存储允许重试 */
  restore(): void
}

/** 活跃转移码数量达到上限时抛出；HTTP 层可映射为 429/503 */
export class OwnerTransferLimitError extends Error {
  readonly code = 'OWNER_TRANSFER_LIMIT'
  constructor(message = '当前活跃的转移码数量已达上限，请稍后重试') {
    super(message)
    this.name = 'OwnerTransferLimitError'
  }
}

interface StoredTransfer {
  kind: OwnerTransferKind
  id: string
  /** 规范化码的 SHA-256 摘要（32 字节）；绝不存明文 */
  digest: Buffer
  expiresAt: number
}

export class OwnerTransferStore {
  private readonly entries = new Map<string, StoredTransfer>()
  private readonly nowFn: () => number
  private readonly randomBytesFn: (size: number) => Uint8Array
  private readonly maxActive: number
  private readonly ttlMs: number

  constructor(options: OwnerTransferStoreOptions = {}) {
    const maxActive = options.maxActive ?? OWNER_TRANSFER_MAX_ACTIVE
    const ttlMs = options.ttlMs ?? OWNER_TRANSFER_TTL_MS
    if (!Number.isInteger(maxActive) || maxActive <= 0) {
      throw new RangeError('maxActive 必须为正整数')
    }
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError('ttlMs 必须为正数')
    }
    this.nowFn = options.now ?? (() => Date.now())
    this.randomBytesFn = options.randomBytes ?? ((size) => nodeRandomBytes(size))
    this.maxActive = maxActive
    this.ttlMs = ttlMs
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key)
    }
  }

  private digestOf(normalized: string): Buffer {
    return createHash('sha256').update(normalized, 'utf8').digest()
  }

  /**
   * 生成 12 位规范码。字母表长度 32 整除 256，按字节映射没有模偏差；
   * 仍保留通用拒绝采样分支（如果以后调整字母表长度）。
   */
  private generateCode(): string {
    const alphabet = OWNER_TRANSFER_ALPHABET
    const limit = 256 - (256 % alphabet.length)
    let code = ''
    let attempts = 0
    while (code.length < OWNER_TRANSFER_CODE_LENGTH) {
      if (attempts >= 64) throw new Error('无法生成转移码，请稍后重试')
      attempts += 1
      const bytes = this.randomBytesFn(16)
      for (const byte of bytes) {
        if (byte >= limit) continue
        const ch = alphabet[byte % alphabet.length]
        if (!ch) continue
        code += ch
        if (code.length === OWNER_TRANSFER_CODE_LENGTH) break
      }
    }
    return code
  }

  /**
   * 为指定目标生成一次性转移码。
   * 会先清理过期条目；活跃条目达到上限时拒绝（不驱逐未过期的有效转移码），
   * 调用方应映射为 429/503 而不是静默覆盖旧码。
   */
  async issue(kind: OwnerTransferKind, id: string): Promise<OwnerTransferCreateResponse> {
    if (kind !== 'collect' && kind !== 'enroll') throw new TypeError('无效的转移类型')
    if (typeof id !== 'string' || id.trim() === '') throw new TypeError('无效的转移目标')
    const now = this.nowFn()
    this.pruneExpired(now)
    if (this.entries.size >= this.maxActive) throw new OwnerTransferLimitError()

    let candidate: { normalized: string; digest: Buffer; hex: string } | null = null
    for (let attempt = 0; attempt < 16; attempt++) {
      const normalized = this.generateCode()
      const digest = this.digestOf(normalized)
      const hex = digest.toString('hex')
      if (this.entries.has(hex)) continue
      candidate = { normalized, digest, hex }
      break
    }
    if (!candidate) throw new Error('无法生成唯一转移码，请稍后重试')

    const expiresAt = now + this.ttlMs
    this.entries.set(candidate.hex, {
      kind,
      id,
      digest: candidate.digest,
      expiresAt,
    })
    return { code: formatOwnerTransferCode(candidate.normalized), expiresAt }
  }

  /**
   * 原子地认领一个转移码（单次使用）。
   *
   * 认领成功后条目立即从存储中移除，因此并发/重复调用只有一个能成功。
   * 调用方拿到 claim 后执行凭证轮换：
   * - 成功：claim.complete()（或 commit()），转移码永久失效；
   * - 失败：claim.restore()，若尚未过期且未被消费则放回存储，允许重试。
   */
  async claim(codeInput: string): Promise<OwnerTransferClaim | null> {
    const normalized = normalizeOwnerTransferCode(codeInput)
    if (normalized === null) return null
    const now = this.nowFn()
    this.pruneExpired(now)

    const digest = this.digestOf(normalized)
    const hex = digest.toString('hex')
    const entry = this.entries.get(hex)
    if (!entry) return null
    // 常量时间摘要比较：正常情况下 map key 相同必然相等，仍显式比较以防实现变更
    if (!timingSafeEqual(entry.digest, digest)) return null
    if (entry.expiresAt <= now) {
      this.entries.delete(hex)
      return null
    }

    // 同步移除：在第一个 await 之前完成锁定，保证并发认领只有一个成功
    this.entries.delete(hex)
    let settled = false
    const complete = (): void => {
      // 永久消费：之后 restore() 不会再把码放回存储
      settled = true
    }
    const restore = (): void => {
      if (settled) return
      settled = true
      const current = this.nowFn()
      if (current >= entry.expiresAt) return
      // 极端情况下同一码已被重新签发：不覆盖现有条目
      if (!this.entries.has(hex)) this.entries.set(hex, entry)
    }
    return {
      kind: entry.kind,
      id: entry.id,
      expiresAt: entry.expiresAt,
      complete,
      commit: complete,
      restore,
    }
  }

  /** 当前活跃（未过期）转移码数量；供测试与运维检查使用 */
  size(): number {
    this.pruneExpired(this.nowFn())
    return this.entries.size
  }
}
