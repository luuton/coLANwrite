import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { isValidShortCode } from '@colanwrite/shared/protocol'
import {
  ENROLL_IDENTITY_TTL_MS,
  normalizeEnrollDisplayName,
  normalizeStudentIdCandidate,
  type EnrollIdentityInfo,
} from '@colanwrite/shared/enroll'
import {
  EnrollPersistenceError,
  enrollSiblingPath,
  isInt,
  isRecord,
  replaceFileSync,
  sha256Hex,
  stableStringify,
} from './enroll-store.ts'

/** 学生身份 token 的最大长度（供 HTTP Bearer 解析与 service 校验共用）；管理员凭证上限仍为 128。 */
export const MAX_ENROLL_IDENTITY_TOKEN_LENGTH = 2048
export const ENROLL_IDENTITY_KEYRING_VERSION = 1
export const MAX_IDENTITY_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_IDENTITY_TTL_MS = ENROLL_IDENTITY_TTL_MS
const MAX_KEYRING_KEYS = 16
const SECRET_BYTES = 32
const KEY_SECRET_RE = /^[A-Za-z0-9_-]{43}$/
const KID_RE = /^[A-Za-z0-9._-]{1,64}$/
const TOKEN_PART_RE = /^[A-Za-z0-9_-]+$/
const TOKEN_VERSION = 'v1'

export interface EnrollIdentityKeyringOptions {
  /** 密钥环文件路径；设置后首次签发前会原子写入；null 仅内存 */
  file?: string | null
  /** 固定共享密钥（COLANWRITE_ENROLL_IDENTITY_SECRET 或服务选项）；设置后不读写密钥环文件 */
  secret?: string | null
  now?: () => number
  env?: NodeJS.ProcessEnv
}

export interface VerifiedEnrollIdentity {
  claims: EnrollIdentityClaims
  identity: EnrollIdentityInfo
}

interface EnrollIdentityClaims {
  v: 1
  kid: string
  systemId: string
  /** 系统实例标识：删除后用同一短码重建的系统实例不同，旧 token 失效 */
  systemInstance: string
  studentId: string
  displayName?: string
  provider: string
  provisional: boolean
  verifiedAt: number
  expiresAt: number
}

interface StoredIdentityKey {
  kid: string
  secret: string
  createdAt: number
}

interface KeyringFileShape {
  version: 1
  checksum: string
  activeKid: string
  keys: StoredIdentityKey[]
}

export function enrollIdentityKeyringPath(filePath: string): string {
  return enrollSiblingPath(filePath, '.identity-keyring.json')
}

export function resolveEnrollIdentityTtlMs(options: {
  identityTtlMs?: number
  env?: NodeJS.ProcessEnv
}): number {
  const fromEnvRaw = options.env?.['COLANWRITE_ENROLL_IDENTITY_TTL_MS']
  const fromEnv = fromEnvRaw !== undefined && fromEnvRaw.trim() !== '' ? Number(fromEnvRaw) : Number.NaN
  const candidate = options.identityTtlMs ?? (Number.isFinite(fromEnv) ? fromEnv : undefined)
  if (candidate === undefined) return DEFAULT_IDENTITY_TTL_MS
  if (!Number.isFinite(candidate) || candidate < 1) return DEFAULT_IDENTITY_TTL_MS
  return Math.min(Math.floor(candidate), MAX_IDENTITY_TTL_MS)
}

export function resolveEnrollIdentitySecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env['COLANWRITE_ENROLL_IDENTITY_SECRET']
  if (typeof raw !== 'string' || raw.trim() === '') return null
  return raw
}

function deriveStaticKey(secret: string): { kid: string; key: Buffer } {
  const key = Buffer.from(sha256Hex(`colanwrite-enroll-identity-v1\0${secret}`), 'hex')
  return { kid: `static-${sha256Hex(key.toString('hex')).slice(0, 16)}`, key }
}

function generateKeySecret(): { secret: string; key: Buffer } {
  const key = randomBytes(SECRET_BYTES)
  return { secret: key.toString('base64url'), key }
}

function generateKid(existing: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const kid = `k-${randomBytes(8).toString('base64url')}`
    if (!existing.has(kid)) return kid
  }
  throw new EnrollPersistenceError('无法生成唯一的选课身份密钥标识')
}

function keyringChecksum(activeKid: string, keys: StoredIdentityKey[]): string {
  return sha256Hex(stableStringify({ version: ENROLL_IDENTITY_KEYRING_VERSION, activeKid, keys }))
}

function readKeyringFile(filePath: string): { activeKid: string; keys: StoredIdentityKey[] } {
  const raw = readFileSync(filePath, 'utf8')
  const data = JSON.parse(raw) as unknown
  if (!isRecord(data) ||
      data.version !== ENROLL_IDENTITY_KEYRING_VERSION ||
      typeof data.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(data.checksum) ||
      typeof data.activeKid !== 'string' || !KID_RE.test(data.activeKid) ||
      !Array.isArray(data.keys) || data.keys.length === 0 || data.keys.length > MAX_KEYRING_KEYS) {
    throw new Error('选课身份密钥环格式不正确')
  }
  const keys: StoredIdentityKey[] = []
  const seen = new Set<string>()
  for (const item of data.keys) {
    if (!isRecord(item) ||
        typeof item.kid !== 'string' || !KID_RE.test(item.kid) ||
        typeof item.secret !== 'string' || !KEY_SECRET_RE.test(item.secret) ||
        !isInt(item.createdAt, 0, Number.MAX_SAFE_INTEGER)) {
      throw new Error('选课身份密钥环格式不正确')
    }
    const decoded = Buffer.from(item.secret, 'base64url')
    if (decoded.length !== SECRET_BYTES || decoded.toString('base64url') !== item.secret) {
      throw new Error('选课身份密钥环密钥格式不正确')
    }
    if (seen.has(item.kid)) throw new Error('选课身份密钥标识重复')
    seen.add(item.kid)
    keys.push({ kid: item.kid, secret: item.secret, createdAt: item.createdAt })
  }
  if (!seen.has(data.activeKid)) throw new Error('选课身份活跃密钥缺失')
  const expected = keyringChecksum(data.activeKid, keys)
  if (expected !== data.checksum) throw new Error('选课身份密钥环校验和不匹配')
  return { activeKid: data.activeKid, keys }
}

/**
 * 选课身份 token 签名/校验密钥环。
 *
 * - 文件默认放在 enroll.json 同目录（`*.identity-keyring.json`），仅保存 kid/密钥/创建时间，
 *   **不保存任何学生标识或 token**；权限 0600，原子写入并带 SHA-256 校验和。
 * - 支持多密钥：activeKid 签发，所有已保存密钥都可校验（轮换期间旧 token 仍有效）。
 * - 固定密钥（环境变量/服务选项）不落盘；仅内存服务使用随机临时密钥。
 */
export class EnrollIdentityKeyring {
  private keys = new Map<string, Buffer>()
  private keyCreatedAt = new Map<string, number>()
  private activeKid = ''
  private readonly filePath: string | null
  private readonly now: () => number
  private persisted = false

  constructor(options: EnrollIdentityKeyringOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    const env = options.env ?? process.env
    this.filePath = options.file ? resolve(options.file) : null

    const staticSecret = typeof options.secret === 'string' && options.secret.trim() !== ''
      ? options.secret
      : options.secret === undefined
        ? resolveEnrollIdentitySecret(env)
        : null
    if (staticSecret !== null) {
      const { kid, key } = deriveStaticKey(staticSecret)
      this.keys.set(kid, key)
      this.keyCreatedAt.set(kid, 0)
      this.activeKid = kid
      this.persisted = true
      return
    }

    if (this.filePath) {
      let loaded: { activeKid: string; keys: StoredIdentityKey[] } | null = null
      try {
        loaded = readKeyringFile(this.filePath)
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
          throw new EnrollPersistenceError('无法读取选课身份密钥环；请保留原文件并检查数据目录', { cause })
        }
      }
      if (loaded) {
        for (const item of loaded.keys) {
          this.keys.set(item.kid, Buffer.from(item.secret, 'base64url'))
          this.keyCreatedAt.set(item.kid, item.createdAt)
        }
        this.activeKid = loaded.activeKid
        this.persisted = true
        return
      }
    }

    // 尚无密钥环/固定密钥：先使用进程内临时密钥；文件服务在首次签发 token 前落盘
    const created = generateKeySecret()
    const kid = generateKid(new Set())
    this.keys.set(kid, created.key)
    this.keyCreatedAt.set(kid, this.now())
    this.activeKid = kid
    this.persisted = this.filePath === null
  }

  /** 首次签发前确保文件服务已把当前密钥环原子写入磁盘；失败则拒绝签发。 */
  private ensurePersisted(): void {
    if (this.persisted || this.filePath === null) return
    this.persistKeyring(this.filePath)
    this.persisted = true
  }

  private persistKeyring(filePath: string): void {
    const tempPath = `${filePath}.${randomUUID()}.tmp`
    const keys = [...this.keys.entries()].map(([kid, key]) => ({
      kid,
      secret: key.toString('base64url'),
      createdAt: this.keyCreatedAt.get(kid) ?? this.now(),
    }))
    const payload: KeyringFileShape = {
      version: ENROLL_IDENTITY_KEYRING_VERSION,
      checksum: keyringChecksum(this.activeKid, keys),
      activeKid: this.activeKid,
      keys,
    }
    let fd: number | undefined
    let ownsTemp = false
    try {
      mkdirSync(dirname(filePath), { recursive: true })
      fd = openSync(tempPath, 'wx', 0o600)
      ownsTemp = true
      writeFileSync(fd, JSON.stringify(payload) + '\n', 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      replaceFileSync(tempPath, filePath)
      ownsTemp = false
    } catch (cause) {
      throw new EnrollPersistenceError('无法保存选课身份密钥环；请检查数据目录是否可写或文件是否被占用', { cause })
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* 保留原始持久化错误 */ }
      }
      if (ownsTemp) {
        try { unlinkSync(tempPath) } catch { /* 清理失败不覆盖原错误 */ }
      }
    }
  }

  /**
   * 轮换活跃签名密钥：保留旧密钥以便已有 token 到期前继续校验；
   * 先持久化新密钥环，成功后才切换内存活跃密钥。
   */
  rotateActiveKey(): string {
    const kid = generateKid(new Set(this.keys.keys()))
    const created = generateKeySecret()
    const nextKeys = new Map(this.keys)
    nextKeys.set(kid, created.key)
    while (nextKeys.size > MAX_KEYRING_KEYS) {
      const candidate = [...nextKeys.keys()].find((item) => item !== kid)
      if (!candidate) break
      nextKeys.delete(candidate)
    }
    const previousKeys = this.keys
    const previousCreatedAt = this.keyCreatedAt
    const previousActive = this.activeKid
    const previousPersisted = this.persisted
    this.keys = nextKeys
    this.keyCreatedAt = new Map(this.keyCreatedAt)
    this.keyCreatedAt.set(kid, this.now())
    this.activeKid = kid
    if (this.filePath !== null) {
      try {
        this.persistKeyring(this.filePath)
        this.persisted = true
      } catch (error) {
        this.keys = previousKeys
        this.keyCreatedAt = previousCreatedAt
        this.activeKid = previousActive
        this.persisted = previousPersisted
        throw error
      }
    }
    return kid
  }

  /** 当前活跃密钥标识（供测试/审计；不包含密钥内容） */
  activeKeyId(): string {
    return this.activeKid
  }

  issue(
    record: { systemId: string; systemInstance: string },
    identity: EnrollIdentityInfo,
  ): string {
    this.ensurePersisted()
    const claims: EnrollIdentityClaims = {
      v: 1,
      kid: this.activeKid,
      systemId: record.systemId,
      systemInstance: record.systemInstance,
      studentId: identity.studentId,
      ...(identity.displayName ? { displayName: identity.displayName } : {}),
      provider: identity.provider,
      provisional: identity.provisional,
      verifiedAt: identity.verifiedAt,
      expiresAt: identity.expiresAt,
    }
    const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
    const signingInput = `${TOKEN_VERSION}.${payload}`
    const key = this.keys.get(this.activeKid)
    if (!key) throw new EnrollPersistenceError('选课身份签名密钥不可用')
    const signature = createHmac('sha256', key).update(signingInput).digest('base64url')
    return `${signingInput}.${signature}`
  }

  /**
   * 校验 token 的格式、签名与过期时间；不检查系统实例与当前系统是否存在（由 EnrollService 负责）。
   * 任何非法/被篡改/未知 kid 的 token 都返回 null；签名比较使用 timingSafeEqual。
   */
  verify(token: unknown, now: number): VerifiedEnrollIdentity | null {
    if (typeof token !== 'string') return null
    if (token.length < 16 || token.length > MAX_ENROLL_IDENTITY_TOKEN_LENGTH) return null
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [version, payloadB64, sigB64] = parts
    if (version !== TOKEN_VERSION) return null
    if (!payloadB64 || !sigB64 || payloadB64.length > 1536 || sigB64.length > 64) return null
    if (!TOKEN_PART_RE.test(payloadB64) || !TOKEN_PART_RE.test(sigB64)) return null
    let claims: unknown
    try {
      claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as unknown
    } catch {
      return null
    }
    if (!isRecord(claims) || claims.v !== 1 ||
        typeof claims.kid !== 'string' || !KID_RE.test(claims.kid) ||
        typeof claims.systemId !== 'string' || !isValidShortCode(claims.systemId) ||
        claims.systemId !== claims.systemId.toUpperCase() ||
        typeof claims.systemInstance !== 'string' || claims.systemInstance.length < 1 ||
        claims.systemInstance.length > 128 ||
        typeof claims.studentId !== 'string' ||
        normalizeStudentIdCandidate(claims.studentId) !== claims.studentId ||
        (claims.displayName !== undefined &&
          (typeof claims.displayName !== 'string' ||
            normalizeEnrollDisplayName(claims.displayName) !== claims.displayName)) ||
        typeof claims.provider !== 'string' || claims.provider.trim().length < 1 || claims.provider.length > 64 ||
        typeof claims.provisional !== 'boolean' ||
        !isInt(claims.verifiedAt, 0, Number.MAX_SAFE_INTEGER) ||
        !isInt(claims.expiresAt, 0, Number.MAX_SAFE_INTEGER) ||
        claims.expiresAt <= claims.verifiedAt) {
      return null
    }
    if (claims.expiresAt <= now || claims.verifiedAt > now + 5 * 60 * 1000) return null
    const key = this.keys.get(claims.kid)
    if (!key) return null
    const sigBuffer = Buffer.from(sigB64, 'base64url')
    if (sigBuffer.length !== 32 || sigBuffer.toString('base64url') !== sigB64) return null
    const expected = createHmac('sha256', key).update(`${TOKEN_VERSION}.${payloadB64}`).digest()
    if (!timingSafeEqual(expected, sigBuffer)) return null
    const identity: EnrollIdentityInfo = {
      systemId: claims.systemId,
      studentId: claims.studentId,
      ...(claims.displayName ? { displayName: claims.displayName } : {}),
      provider: claims.provider,
      provisional: claims.provisional,
      verifiedAt: claims.verifiedAt,
      expiresAt: claims.expiresAt,
    }
    return {
      claims: {
        v: 1,
        kid: claims.kid,
        systemId: claims.systemId,
        systemInstance: claims.systemInstance,
        studentId: claims.studentId,
        ...(claims.displayName ? { displayName: claims.displayName } : {}),
        provider: claims.provider,
        provisional: claims.provisional,
        verifiedAt: claims.verifiedAt,
        expiresAt: claims.expiresAt,
      },
      identity,
    }
  }
}
