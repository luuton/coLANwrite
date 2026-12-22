import { randomUUID } from 'node:crypto'
import { normalizeShortCode, randomShortCode } from '@colanwrite/shared/protocol'
import { generateOwnerToken, isValidOwnerToken } from '@colanwrite/shared/roomOwner'
import { hashPassword, timingSafeEqual } from '@colanwrite/shared/roomAuth'
import {
  DEFAULT_STUDENT_ID_PATTERN, ENROLL_NONCE_TTL_MS,
  MAX_COURSES, MAX_COURSE_CAPACITY, MAX_COURSE_WAITLIST, MAX_ENROLL_ADMINS, MAX_ENROLL_ADMIN_LABEL_LENGTH,
  MAX_ENROLL_ALLOWLIST,
  MAX_ENROLL_NONCES, MAX_ENROLL_SYSTEMS, MAX_ENROLL_TITLE_LENGTH, MAX_STUDENT_ID_HINT_LENGTH,
  isEnrollAdminRole, isValidCapacity, isValidCourseId, isValidEnrollCloseAt, isValidEnrollStartAt,
  isValidNonce, normalizeEnrollAdminLabel, normalizeEnrollDisplayName, normalizeEnrollTitle,
  normalizeStudentIdCandidate, normalizeStudentIdHint, studentIdRuleErrorText, testStudentIdPattern,
  validateStudentIdPattern,
  type EnrollAdminMember, type EnrollAdminPermission, type EnrollAdminState,
  type EnrollCourseState, type EnrollCourseUpdateInput, type EnrollFailureReason,
  type EnrollIdentifyFailureReason, type EnrollIdentifyResponse, type EnrollIdentityInfo,
  type EnrollPhase, type EnrollPublicIdentityInfo, type EnrollPublicState, type EnrollRequest,
  type EnrollResponse, type EnrollSystem,
} from '@colanwrite/shared/enroll'
import { logger } from './logger.ts'
import {
  EnrollPersistenceError,
  FileEnrollStore,
  cloneSystemRecord,
  isRecord,
  newSystemInstanceId,
  parseSeedCourses,
  systemInstanceId,
  type CourseRecord,
  type EnrollAdminRecord,
  type EnrollStoreOptions,
  type NonceEntry,
  type NonceKind,
  type StoredFile,
  type SystemRecord,
} from './enroll-store.ts'
import {
  EnrollIdentityKeyring,
  MAX_ENROLL_IDENTITY_TOKEN_LENGTH,
  enrollIdentityKeyringPath,
  resolveEnrollIdentityTtlMs,
} from './enroll-identity.ts'

export { EnrollPersistenceError } from './enroll-store.ts'
export { MAX_ENROLL_IDENTITY_TOKEN_LENGTH } from './enroll-identity.ts'

const log = logger.child('enroll')

export class EnrollNotFoundError extends Error {
  constructor(message = '选课系统不存在') {
    super(message)
    this.name = 'EnrollNotFoundError'
  }
}
export class EnrollValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EnrollValidationError'
  }
}
export class EnrollConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'EnrollConflictError'
  }
}

/**
 * 预留的身份识别接口。
 *
 * 当前默认实现 LocalPlaceholderIdentityVerifier 只校验学号格式，便于本地演示；
 * 接入校园统一认证/SSO 时实现同一接口并通过 StackOptions.enrollIdentityVerifier 注入即可，
 * HTTP 端点与前端流程无需变化。真实实现应验证 credential 并设置 provider/provisional:false。
 */
export interface EnrollIdentityVerifierContext {
  systemId: string
  systemTitle: string
  studentId: string
  displayName?: string
  credential?: string
}
export interface EnrollIdentityVerification {
  ok: boolean
  reason?: 'INVALID' | 'REJECTED' | 'UNAVAILABLE'
  error?: string
  studentId?: string
  displayName?: string
  provider?: string
  provisional?: boolean
}
export interface EnrollIdentityVerifier {
  readonly name: string
  readonly provisional: boolean
  verify(context: EnrollIdentityVerifierContext): Promise<EnrollIdentityVerification>
}

export class LocalPlaceholderIdentityVerifier implements EnrollIdentityVerifier {
  readonly name = 'local-placeholder'
  readonly provisional = true

  async verify(context: EnrollIdentityVerifierContext): Promise<EnrollIdentityVerification> {
    // 具体格式规则由 EnrollService.identify 按每个系统配置的 studentIdPattern 校验
    const studentId = normalizeStudentIdCandidate(context.studentId)
    if (!studentId) return { ok: false, reason: 'INVALID', error: '学号格式不正确' }
    const displayName = normalizeEnrollDisplayName(context.displayName)
    return {
      ok: true,
      studentId,
      ...(displayName ? { displayName } : {}),
      provider: this.name,
      provisional: true,
    }
  }
}

/**
 * 生产环境默认的拒绝式 verifier：未配置真实身份认证时绝不签发身份 token。
 * 本地开发/测试可通过 COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1 显式启用占位实现。
 */
export class DisabledEnrollIdentityVerifier implements EnrollIdentityVerifier {
  readonly name = 'unconfigured'
  readonly provisional = false

  async verify(_context: EnrollIdentityVerifierContext): Promise<EnrollIdentityVerification> {
    return { ok: false, reason: 'UNAVAILABLE', error: '身份认证服务未配置，请联系管理员' }
  }
}

/**
 * 选择默认身份识别实现：生产环境（NODE_ENV=production）默认 fail-closed，
 * 仅当显式设置 COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1 时才允许占位实现；
 * 非生产环境默认使用占位实现以便本地演示与测试。
 */
export function createDefaultEnrollIdentityVerifier(env: NodeJS.ProcessEnv = process.env): EnrollIdentityVerifier {
  if (env.COLANWRITE_ENROLL_ALLOW_PLACEHOLDER === '1' || env.NODE_ENV !== 'production') {
    return new LocalPlaceholderIdentityVerifier()
  }
  return new DisabledEnrollIdentityVerifier()
}

const OWNER_HASH_RE = /^[0-9a-f]{64}$/

function publicSystem(system: SystemRecord): EnrollSystem {
  return {
    id: system.id,
    title: system.title,
    createdAt: system.createdAt,
    updatedAt: system.updatedAt,
    phase: system.phase,
    startAt: system.startAt,
    startedAt: system.startedAt,
    closeAt: system.closeAt,
    closedAt: system.closedAt,
    studentIdPattern: system.studentIdPattern,
    studentIdHint: system.studentIdHint,
    allowlistEnabled: system.allowedStudentIds.length > 0,
    confirmDrop: system.confirmDrop,
    confirmCancelWaitlist: system.confirmCancelWaitlist,
  }
}

function publicAdminMember(admin: EnrollAdminRecord): EnrollAdminMember {
  return { id: admin.id, label: admin.label, role: admin.role, createdAt: admin.createdAt }
}
function adminCourse(course: CourseRecord): EnrollCourseState {
  return {
    id: course.id,
    title: course.title,
    capacity: course.capacity,
    used: course.roster.length,
    remaining: course.capacity - course.roster.length,
    version: course.version,
    roster: [...course.roster],
    waitlist: [...course.waitlist],
    updatedAt: course.updatedAt,
  }
}

export interface EnrollServiceOptions {
  /** 持久化路径；null/省略表示仅内存（测试用） */
  file?: string | null
  now?: () => number
  /** 身份识别实现；省略时按 NODE_ENV 选择：生产环境默认 fail-closed，非生产使用本地占位实现 */
  identityVerifier?: EnrollIdentityVerifier
  /** 统一短码命名空间：已被文档房间或收集表占用的短码不能分配给选课系统 */
  codeTaken?: (code: string) => boolean
  /** 身份 token 密钥环路径；省略时文件服务使用 enroll 文件同目录的伴生密钥环，null 表示仅用内存临时密钥 */
  identityKeyFile?: string | null
  /** 固定 HMAC 密钥（优先于密钥环文件；空字符串禁用环境变量密钥）；省略时读 COLANWRITE_ENROLL_IDENTITY_SECRET */
  identitySecret?: string
  /** 身份 token TTL（毫秒）；省略时读 COLANWRITE_ENROLL_IDENTITY_TTL_MS，默认 2 小时 */
  identityTtlMs?: number
  /** WAL/压实参数（测试可调） */
  persistence?: EnrollStoreOptions
  /** 环境变量来源（测试用）；默认 process.env */
  env?: NodeJS.ProcessEnv
}

/** 服务端后台管理列表使用的选课系统摘要（不含名单与创建者摘要） */
export interface EnrollAdminItem {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  stateVersion: number
  courseCount: number
  enrolledCount: number
  /** 旧版 v1 迁移系统为 false：不公开，但后台仍可清理 */
  hasOwner: boolean
}

interface MutationOutcome<T> {
  value: T
  persist: boolean
  broadcast: boolean
}

type AllowlistUpdate =
  | { kind: 'preserve' }
  | { kind: 'clear' }
  | { kind: 'set'; values: string[] }

function parseAllowlistUpdate(raw: unknown): AllowlistUpdate {
  if (raw === undefined) return { kind: 'preserve' }
  if (raw === null) return { kind: 'clear' }
  if (!Array.isArray(raw)) throw new EnrollValidationError('允许名单格式不正确，应为学号列表')
  if (raw.length > MAX_ENROLL_ALLOWLIST) {
    throw new EnrollValidationError(`允许名单最多包含 ${MAX_ENROLL_ALLOWLIST} 个学号`)
  }
  const values: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') throw new EnrollValidationError('允许名单中的学号格式不正确')
    const normalized = normalizeStudentIdCandidate(item)
    if (!normalized) throw new EnrollValidationError('允许名单中的学号格式不正确')
    if (seen.has(normalized)) continue
    seen.add(normalized)
    values.push(normalized)
  }
  return { kind: 'set', values }
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

/** 资格可以在发放身份令牌之后改变，选课、加入候补和递补都按当前规则裁决。 */
function eligibilityFailure(system: SystemRecord, studentId: string): EnrollFailureReason | null {
  if (!testStudentIdPattern(system.studentIdPattern, studentId)) return 'INVALID'
  if (system.allowedStudentIds.length && !system.allowedStudentIds.includes(studentId)) return 'NOT_ELIGIBLE'
  return null
}

/** 只在引起空位的那次事务内调用，名额和递补共用一次版本递增、持久化与广播。 */
function promoteWaiting(system: SystemRecord, course: CourseRecord): void {
  if (system.phase !== 'open') return
  let consumed = 0
  while (course.roster.length < course.capacity && consumed < course.waitlist.length) {
    const next = course.waitlist[consumed++]!
    if (!eligibilityFailure(system, next)) course.roster.push(next)
  }
  if (consumed) course.waitlist.splice(0, consumed)
}

function markCourseChanged(system: SystemRecord, course: CourseRecord, now: number): void {
  course.version += 1
  course.updatedAt = now
  system.stateVersion += 1
  system.updatedAt = now
}

/**
 * 多系统选课权威状态。
 *
 * 1. 所有名额裁决与课程管理都按系统串行排队，避免并发超卖；
 * 2. 持久化采用快照 + 追加 WAL（每次变更 fsync 小差异记录，定期压实），失败整体回滚内存并抛错，HTTP 层返回 503；
 * 3. 学生公开接口/WS 只暴露课程计数与本人选课，完整名单只出现在创建者后台；
 * 4. 学号由带系统实例绑定的短期 HMAC 签名 identityToken 解析（服务端只保留密钥环，不存储 token/学生明文）。
 */
export class EnrollService {
  private systems = new Map<string, SystemRecord>()
  private nonces = new Map<string, NonceEntry>()
  private queues = new Map<string, Promise<void>>()
  private listeners = new Set<(systemId: string) => void>()
  private readonly store: FileEnrollStore | null
  private readonly keyring: EnrollIdentityKeyring
  private readonly identityTtlMs: number
  private readonly now: () => number
  private readonly identityVerifier: EnrollIdentityVerifier
  private readonly codeTaken: ((code: string) => boolean) | null
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private sweepPromise: Promise<void> | null = null

  constructor(options: EnrollServiceOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.store = options.file ? new FileEnrollStore(options.file, options.persistence) : null
    this.identityVerifier = options.identityVerifier ?? createDefaultEnrollIdentityVerifier()
    this.codeTaken = options.codeTaken ?? null
    const loaded = this.store?.load(this.now())
    if (loaded) {
      this.systems = new Map(loaded.systems.map((system) => [system.id, system]))
      this.nonces = loaded.nonces
    }
    const keyringFile = options.identityKeyFile !== undefined
      ? options.identityKeyFile
      : options.file
        ? enrollIdentityKeyringPath(options.file)
        : null
    this.keyring = new EnrollIdentityKeyring({
      file: keyringFile,
      secret: options.identitySecret,
      now: this.now,
      env: options.env,
    })
    this.identityTtlMs = resolveEnrollIdentityTtlMs({ identityTtlMs: options.identityTtlMs, env: options.env })
    this.sweepTimer = setInterval(() => {
      void this.processDueSchedules().catch((error) => {
        log.warn('schedule-sweep-failed', { error })
      })
    }, 250)
    this.sweepTimer.unref?.()
  }

  /** 停止定时开始的轮询定时器，并尽力把 WAL 压入快照（失败仅告警，不影响关闭流程） */
  close(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    this.store?.close({ systems: [...this.systems.values()], nonces: this.nonces })
  }

  /** 轮换学生身份签名密钥：保留旧密钥用于校验，旧 token 到期前仍有效；管理员凭证不受影响 */
  rotateIdentityKey(): string {
    return this.keyring.rotateActiveKey()
  }

  identityInfo(): EnrollPublicIdentityInfo {
    return {
      provider: this.identityVerifier.name,
      provisional: this.identityVerifier.provisional,
    }
  }

  private resolve(id: string): string | null {
    return normalizeShortCode(id)
  }

  private systemRecord(id: string): SystemRecord | null {
    const code = this.resolve(id)
    if (!code) return null
    const record = this.systems.get(code)
    if (!record || !record.ownerHash) return null
    return record
  }

  private persist(): void {
    this.store?.save({ systems: [...this.systems.values()], nonces: this.nonces })
  }

  /** 读取时若已到定时开始/结束时间但轮询尚未落盘，先返回生效后的生命周期视图 */
  private systemView(system: SystemRecord): EnrollSystem {
    const view = publicSystem(system)
    if (system.phase === 'closed') return view
    const now = this.now()
    if (system.closeAt !== null && system.closeAt <= now) {
      const startedAt = system.startedAt ??
        (system.startAt !== null && system.startAt <= now ? system.startAt : null)
      return {
        ...view,
        phase: 'closed',
        startAt: null,
        startedAt,
        closeAt: null,
        closedAt: system.closeAt,
      }
    }
    if (system.phase === 'pending' && system.startAt !== null && system.startAt <= now) {
      return {
        ...view,
        phase: 'open',
        startAt: null,
        startedAt: system.startAt,
        closedAt: null,
      }
    }
    return view
  }

  /** 只有带创建者凭证的系统可被公开/管理访问；旧版无凭证系统不自动暴露 */
  getSystem(id: string): EnrollSystem | null {
    const record = this.systemRecord(id)
    return record ? this.systemView(record) : null
  }

  hasSystem(id: string): boolean {
    return this.systemRecord(id) !== null
  }

  /** 统一短码解析/分配用：是否占用了该短码（含不可公开的旧版存档） */
  hasCode(id: string): boolean {
    const code = this.resolve(id)
    return code !== null && this.systems.has(code)
  }

  /** 服务端后台管理列表：包含旧版无创建者记录；不泄露名单与创建者摘要 */
  adminList(): EnrollAdminItem[] {
    return [...this.systems.values()]
      .map((system) => ({
        id: system.id,
        title: system.title,
        createdAt: system.createdAt,
        updatedAt: system.updatedAt,
        stateVersion: system.stateVersion,
        courseCount: system.courses.length,
        enrolledCount: system.courses.reduce((sum, course) => sum + course.roster.length, 0),
        hasOwner: system.ownerHash !== null,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * 解析创建者或管理员的 Bearer 凭证：返回权限级别（owner/view/manage/delete），
   * 无效或格式不正确返回 null。凭证只会与保存的 SHA-256 摘要做恒定时间比较。
   */
  async verifyAccess(id: string, token: unknown): Promise<EnrollAdminPermission | null> {
    const record = this.systemRecord(id)
    if (!record || typeof token !== 'string' || !isValidOwnerToken(token)) return null
    const digest = await hashPassword(token)
    if (record.ownerHash && timingSafeEqual(digest, record.ownerHash)) return 'owner'
    for (const admin of record.admins ?? []) {
      if (timingSafeEqual(digest, admin.tokenHash)) return admin.role
    }
    return null
  }

  /** 仅校验是否为创建者凭证（用于转移码、管理员管理等 owner 专属操作） */
  async verifyOwner(id: string, token: unknown): Promise<boolean> {
    return (await this.verifyAccess(id, token)) === 'owner'
  }

  /**
   * 替换创建者凭证摘要（供后续创建者权限转移使用）：
   * 校验摘要格式、要求系统存在且已有创建者；持久化失败回滚并重抛。
   * 不推进 stateVersion，也不通知监听者（不产生公开状态变更广播）。
   */
  async rotateOwnerHash(systemIdRaw: string, newOwnerHash: string): Promise<void> {
    if (typeof newOwnerHash !== 'string' || !OWNER_HASH_RE.test(newOwnerHash)) {
      throw new EnrollValidationError('创建者凭证格式不正确')
    }
    const systemId = this.resolve(systemIdRaw)
    if (!systemId) throw new EnrollNotFoundError()
    await this.enqueue(systemId, async () => {
      const system = this.systemRecord(systemId)
      if (!system) throw new EnrollNotFoundError()
      const beforeSystem = cloneSystemRecord(system)
      system.ownerHash = newOwnerHash
      try {
        this.persist()
      } catch (error) {
        this.systems.set(systemId, beforeSystem)
        throw error
      }
    })
  }

  createSystem(input: unknown, ownerHash: string): EnrollSystem {
    if (!isRecord(input)) throw new EnrollValidationError('请求格式不正确')
    const title = normalizeEnrollTitle(input.title)
    if (!title) throw new EnrollValidationError(`系统标题需为 1-${MAX_ENROLL_TITLE_LENGTH} 个字符`)
    if (typeof ownerHash !== 'string' || !OWNER_HASH_RE.test(ownerHash)) {
      throw new EnrollValidationError('创建者凭证格式不正确')
    }
    if (this.systems.size >= MAX_ENROLL_SYSTEMS) throw new EnrollConflictError('选课系统数量已达上限')
    const createdAt = this.now()
    let courses: CourseRecord[] = []
    if (input.courses !== undefined) {
      try {
        courses = parseSeedCourses(input.courses, createdAt)
      } catch (error) {
        throw new EnrollValidationError(error instanceof Error ? error.message : '初始课程配置不合法')
      }
    }
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = randomShortCode()
      if (this.systems.has(code) || this.codeTaken?.(code) === true) continue
      const record: SystemRecord = {
        id: code,
        title,
        ownerHash,
        createdAt,
        updatedAt: createdAt,
        stateVersion: 0,
        phase: 'pending',
        startAt: null,
        startedAt: null,
        closeAt: null,
        closedAt: null,
        studentIdPattern: DEFAULT_STUDENT_ID_PATTERN,
        studentIdHint: '',
        allowedStudentIds: [],
        confirmDrop: true,
        confirmCancelWaitlist: true,
        admins: [],
        courses,
        instanceId: newSystemInstanceId(),
      }
      this.systems.set(code, record)
      try {
        this.persist()
      } catch (error) {
        this.systems.delete(code)
        throw error
      }
      return publicSystem(record)
    }
    throw new EnrollConflictError('无法分配选课系统短码，请稍后重试')
  }

  private async enqueue<T>(systemId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(systemId) ?? Promise.resolve()
    const run = previous.catch(() => undefined).then(task)
    const tail = run.then(() => undefined, () => undefined)
    this.queues.set(systemId, tail)
    try {
      return await run
    } finally {
      if (this.queues.get(systemId) === tail) this.queues.delete(systemId)
    }
  }

  /** 到点的定时开始：修改记录并返回是否发生自动开始（不落盘/广播，由调用方统一处理） */
  private applyDueStart(system: SystemRecord): boolean {
    if (system.phase !== 'pending' || system.startAt === null) return false
    const now = this.now()
    if (system.startAt > now) return false
    const scheduledAt = system.startAt
    system.phase = 'open'
    system.startAt = null
    system.startedAt = scheduledAt
    system.closedAt = null
    // 保留 closeAt：定时结束后仍应在到点时自动关闭
    system.stateVersion += 1
    system.updatedAt = now
    return true
  }

  /** 到点的定时结束：未开始或进行中的系统均自动关闭，使用计划时间作为 closedAt */
  private applyDueClose(system: SystemRecord): boolean {
    if (system.phase === 'closed' || system.closeAt === null) return false
    const now = this.now()
    if (system.closeAt > now) return false
    const scheduledAt = system.closeAt
    system.phase = 'closed'
    system.startAt = null
    system.closeAt = null
    system.closedAt = scheduledAt
    system.stateVersion += 1
    system.updatedAt = now
    return true
  }

  private notify(systemId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(systemId)
      } catch (error) {
        log.warn('listener-failed', { system: systemId, error })
      }
    }
  }

  /** 在系统队列内执行一次变更：自动处理到点的定时开始/结束，持久化失败整体回滚 */
  private mutateRecord<T>(
    systemId: string,
    mutate: (system: SystemRecord) => MutationOutcome<T>,
  ): { value: T; broadcast: boolean } {
    const system = this.systemRecord(systemId)
    if (!system) throw new EnrollNotFoundError()
    const beforeSystem = cloneSystemRecord(system)
    const beforeNonces = new Map(this.nonces)
    let outcome: MutationOutcome<T>
    let autoChanged = false
    try {
      if (this.applyDueStart(system)) autoChanged = true
      if (this.applyDueClose(system)) autoChanged = true
      outcome = mutate(system)
      if (outcome.persist || autoChanged) this.persist()
    } catch (error) {
      this.systems.set(systemId, beforeSystem)
      this.nonces = beforeNonces
      throw error
    }
    return { value: outcome.value, broadcast: outcome.broadcast || autoChanged }
  }

  private async mutateSystem<T>(
    systemIdRaw: string,
    mutate: (system: SystemRecord) => MutationOutcome<T>,
  ): Promise<T> {
    const systemId = this.resolve(systemIdRaw)
    if (!systemId) throw new EnrollNotFoundError()
    return this.enqueue(systemId, async () => {
      const outcome = this.mutateRecord(systemId, mutate)
      if (outcome.broadcast) this.notify(systemId)
      return outcome.value
    })
  }

  /**
   * 手动立即开始选课；已开始系统幂等返回当前状态，已结束系统拒绝重新开始。
   * 若定时结束时间已到，mutateRecord 会先应用自动关闭，因此这里会按已结束拒绝。
   */
  async startSystem(systemIdRaw: string): Promise<EnrollSystem> {
    return this.mutateSystem(systemIdRaw, (system) => {
      if (system.phase === 'closed') throw new EnrollConflictError('选课已结束，不能重新开始')
      if (system.phase === 'open') return { value: this.systemView(system), persist: false, broadcast: false }
      const now = this.now()
      system.phase = 'open'
      system.startAt = null
      system.startedAt = now
      system.closedAt = null
      system.stateVersion += 1
      system.updatedAt = now
      return { value: publicSystem(system), persist: true, broadcast: true }
    })
  }

  /**
   * 关闭选课（未开始或进行中均可关闭；关闭后不可重新开始）。
   * 学生端仍可凭身份查看课程与个人选课结果，但选课/退课会被拒绝。手动关闭会取消尚未到达的定时结束。
   */
  async closeSystem(systemIdRaw: string): Promise<EnrollSystem> {
    return this.mutateSystem(systemIdRaw, (system) => {
      if (system.phase === 'closed') return { value: this.systemView(system), persist: false, broadcast: false }
      const now = this.now()
      system.phase = 'closed'
      system.startAt = null
      system.closeAt = null
      system.closedAt = now
      system.stateVersion += 1
      system.updatedAt = now
      return { value: publicSystem(system), persist: true, broadcast: true }
    })
  }

  /**
   * 设置/取消定时开始：仅未开始阶段可用；startAt=null 表示取消定时开始。
   * 到点后由 processDueSchedules 自动切换为进行中并广播（持久化失败自动回滚，下轮重试）。
   * 已设置定时结束时，定时开始时间必须早于定时结束时间。
   */
  async scheduleStart(systemIdRaw: string, input: unknown): Promise<EnrollSystem> {
    if (!isRecord(input)) throw new EnrollValidationError('请求格式不正确')
    if (!('startAt' in input)) throw new EnrollValidationError('缺少定时开始时间')
    const raw = input.startAt
    if (raw !== null && !isValidEnrollStartAt(raw)) {
      throw new EnrollValidationError('定时开始时间需为正整数毫秒时间戳')
    }
    const startAt = raw as number | null
    return this.mutateSystem(systemIdRaw, (system) => {
      if (system.phase !== 'pending') {
        throw new EnrollConflictError(system.phase === 'open'
          ? '选课已开始，不能修改定时开始时间'
          : '选课已结束，不能修改定时开始时间')
      }
      const now = this.now()
      if (startAt !== null && startAt <= now) {
        throw new EnrollValidationError('定时开始时间必须晚于当前时间')
      }
      if (startAt !== null && system.closeAt !== null && startAt >= system.closeAt) {
        throw new EnrollValidationError('定时开始时间必须早于定时结束时间')
      }
      if (system.startAt === startAt) {
        return { value: publicSystem(system), persist: false, broadcast: false }
      }
      system.startAt = startAt
      system.stateVersion += 1
      system.updatedAt = now
      return { value: publicSystem(system), persist: true, broadcast: true }
    })
  }

  /**
   * 设置/取消定时结束（自动关闭）：未开始或进行中阶段可用；closeAt=null 表示取消定时结束。
   * 到点后由 processDueSchedules 自动关闭并广播；手动关闭会清空 closeAt。
   * 未开始且已设置定时开始时，定时结束时间必须晚于定时开始时间。
   */
  async scheduleClose(systemIdRaw: string, input: unknown): Promise<EnrollSystem> {
    if (!isRecord(input)) throw new EnrollValidationError('请求格式不正确')
    if (!('closeAt' in input)) throw new EnrollValidationError('缺少定时结束时间')
    const raw = input.closeAt
    if (raw !== null && !isValidEnrollCloseAt(raw)) {
      throw new EnrollValidationError('定时结束时间需为正整数毫秒时间戳')
    }
    const closeAt = raw as number | null
    return this.mutateSystem(systemIdRaw, (system) => {
      if (system.phase === 'closed') {
        throw new EnrollConflictError('选课已结束，不能修改定时结束时间')
      }
      const now = this.now()
      if (closeAt !== null && closeAt <= now) {
        throw new EnrollValidationError('定时结束时间必须晚于当前时间')
      }
      if (closeAt !== null && system.phase === 'pending' && system.startAt !== null &&
          closeAt <= system.startAt) {
        throw new EnrollValidationError('定时结束时间必须晚于定时开始时间')
      }
      if (system.closeAt === closeAt) {
        return { value: publicSystem(system), persist: false, broadcast: false }
      }
      system.closeAt = closeAt
      system.stateVersion += 1
      system.updatedAt = now
      return { value: publicSystem(system), persist: true, broadcast: true }
    })
  }

  /**
   * 创建者配置学生标识的正则校验、提示文字与允许名单。
   * 正则按整串匹配；已有学生名单不受规则变更影响，新识别/新选课按新规则校验。
   * allowedStudentIds：undefined 保留原名单；null 或空数组清空；数组则规范化、去重、
   * 校验每一项匹配生效的正则并保存。任何校验失败都不会修改状态或广播。
   */
  async setStudentIdRule(systemIdRaw: string, input: unknown): Promise<EnrollSystem> {
    if (!isRecord(input)) throw new EnrollValidationError('请求格式不正确')
    const allowlistUpdate = parseAllowlistUpdate(input.allowedStudentIds)
    // 允许名单可以单独更新（沿用现有正则）；其余情况保持原有行为：必须提供合法 pattern
    let validatedPattern: string | undefined
    if ('pattern' in input || allowlistUpdate.kind === 'preserve') {
      const validated = validateStudentIdPattern(input.pattern)
      if (!validated.ok) throw new EnrollValidationError(validated.error)
      validatedPattern = validated.value
    }
    let nextHint: string | undefined
    if ('hint' in input) {
      const parsedHint = normalizeStudentIdHint(input.hint)
      if (parsedHint === null) {
        throw new EnrollValidationError(`学生标识提示不能超过 ${MAX_STUDENT_ID_HINT_LENGTH} 个字符`)
      }
      nextHint = parsedHint
    }
    return this.mutateSystem(systemIdRaw, (system) => {
      const pattern = validatedPattern !== undefined ? validatedPattern : system.studentIdPattern
      const hint = nextHint !== undefined ? nextHint : system.studentIdHint
      let allowed: string[]
      if (allowlistUpdate.kind === 'preserve') {
        allowed = system.allowedStudentIds
      } else if (allowlistUpdate.kind === 'clear') {
        allowed = []
      } else {
        for (const studentId of allowlistUpdate.values) {
          if (!testStudentIdPattern(pattern, studentId)) {
            throw new EnrollValidationError(`允许名单中的学号「${studentId}」不符合学生标识规则`)
          }
        }
        allowed = allowlistUpdate.values
      }
      if (system.studentIdPattern === pattern && system.studentIdHint === hint &&
          sameStringList(system.allowedStudentIds, allowed)) {
        return { value: publicSystem(system), persist: false, broadcast: false }
      }
      system.studentIdPattern = pattern
      system.studentIdHint = hint
      system.allowedStudentIds = [...allowed]
      system.stateVersion += 1
      system.updatedAt = this.now()
      // 已选者仍能退课。移除失去资格的候补，避免恢复资格后仍占用旧排名。
      if (system.phase === 'open') {
        const allowedSet = new Set(allowed)
        // pattern 已经 validateStudentIdPattern 校验过，队列中的学号均已规范化。
        const rule = new RegExp(`^(?:${pattern})$`)
        for (const course of system.courses) {
          const eligible = course.waitlist.filter(id => (!allowedSet.size || allowedSet.has(id)) && rule.test(id))
          if (eligible.length === course.waitlist.length) continue
          course.waitlist = eligible
          course.version += 1
          course.updatedAt = system.updatedAt
        }
      }
      return { value: publicSystem(system), persist: true, broadcast: true }
    })
  }

  /** 轮询/手动触发所有到点的定时开始与定时结束；也可由测试在不等待定时器的情况下直接调用 */
  processDueSchedules(): Promise<void> {
    if (this.sweepPromise) return this.sweepPromise
    const run = (async () => {
      const now = this.now()
      const due = [...this.systems.values()]
        .filter((system) => system.ownerHash !== null &&
          ((system.phase === 'pending' && system.startAt !== null && system.startAt <= now) ||
            (system.phase !== 'closed' && system.closeAt !== null && system.closeAt <= now)))
        .map((system) => system.id)
      for (const systemId of due) {
        try {
          await this.enqueue(systemId, async () => {
            const system = this.systemRecord(systemId)
            if (!system) return
            const current = this.now()
            const startDue = system.phase === 'pending' && system.startAt !== null && system.startAt <= current
            const closeDue = system.phase !== 'closed' && system.closeAt !== null && system.closeAt <= current
            if (!startDue && !closeDue) return
            const outcome = this.mutateRecord<EnrollSystem>(systemId, (sys) => ({
              value: this.systemView(sys), persist: false, broadcast: false,
            }))
            if (outcome.broadcast) this.notify(systemId)
          })
        } catch (error) {
          log.warn('schedule-apply-failed', { system: systemId, error })
        }
      }
    })()
    this.sweepPromise = run
    void run.then(
      () => { if (this.sweepPromise === run) this.sweepPromise = null },
      () => { if (this.sweepPromise === run) this.sweepPromise = null },
    )
    return run
  }

  /**
   * 删除整个选课系统（创建者后台或服务端后台管理）：
   * 与选课/课程变更共用系统队列；清理课程、名单、幂等 nonce 并持久化，
   * 失败时整体回滚；成功后尽力压实快照并通知监听者（WS 广播会断开该系统的在线订阅）。
   * 身份 token 因系统不存在而失效；即便之后用同一短码重建，实例标识不同也会拒绝旧 token。
   */
  async deleteSystem(systemIdRaw: string): Promise<EnrollSystem> {
    const systemId = this.resolve(systemIdRaw)
    if (!systemId) throw new EnrollNotFoundError('选课系统不存在')
    return this.enqueue(systemId, async () => {
      const system = this.systems.get(systemId)
      if (!system) throw new EnrollNotFoundError('选课系统不存在')
      const beforeSystem = cloneSystemRecord(system)
      const beforeNonces = new Map(this.nonces)
      this.systems.delete(systemId)
      const prefix = `${systemId}:`
      for (const key of [...this.nonces.keys()]) {
        if (key.startsWith(prefix)) this.nonces.delete(key)
      }
      try {
        this.persist()
      } catch (error) {
        this.systems.set(systemId, beforeSystem)
        this.nonces = beforeNonces
        throw error
      }
      // 删除后尽力压实（失败不影响已成功的删除；WAL 仍保留可恢复）
      try {
        this.store?.compact()
      } catch (error) {
        log.warn('delete-compact-failed', { system: systemId, error })
      }
      const result = this.systemView(system)
      this.notify(systemId)
      return result
    })
  }

  subscribe(listener: (systemId: string) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 当前系统的身份识别实现信息；学生前端用于说明是否为占位认证 */
  private identifyFailure(reason: EnrollIdentifyFailureReason, error: string): EnrollIdentifyResponse {
    return { ok: false, reason, error }
  }

  async identify(systemIdRaw: string, input: unknown): Promise<EnrollIdentifyResponse> {
    const record = this.systemRecord(systemIdRaw)
    if (!record) return this.identifyFailure('SYSTEM_NOT_FOUND', '选课系统不存在')
    if (!isRecord(input)) return this.identifyFailure('INVALID', '请求格式不正确')
    const studentId = normalizeStudentIdCandidate(input.studentId)
    if (!studentId) return this.identifyFailure('INVALID', studentIdRuleErrorText(record.studentIdHint))
    if (!testStudentIdPattern(record.studentIdPattern, studentId)) {
      return this.identifyFailure('INVALID', studentIdRuleErrorText(record.studentIdHint))
    }
    const displayName = input.displayName === undefined ? undefined : normalizeEnrollDisplayName(input.displayName)
    if (input.displayName !== undefined && typeof input.displayName !== 'string') {
      return this.identifyFailure('INVALID', '显示名格式不正确')
    }
    const credential = typeof input.credential === 'string' ? input.credential : undefined
    let verification: EnrollIdentityVerification
    try {
      verification = await this.identityVerifier.verify({
        systemId: record.id,
        systemTitle: record.title,
        studentId,
        ...(displayName ? { displayName } : {}),
        ...(credential !== undefined ? { credential } : {}),
      })
    } catch (error) {
      log.warn('identity-verifier-failed', { system: record.id, error })
      return this.identifyFailure('UNAVAILABLE', '身份识别服务暂时不可用')
    }
    if (!verification.ok) {
      const reasons: readonly EnrollIdentifyFailureReason[] = ['INVALID', 'REJECTED', 'UNAVAILABLE']
      const reason = reasons.includes(verification.reason as EnrollIdentifyFailureReason)
        ? verification.reason as EnrollIdentifyFailureReason
        : 'REJECTED'
      const fallback = reason === 'INVALID' ? '学号格式不正确' : reason === 'UNAVAILABLE' ? '身份识别服务暂时不可用' : '身份识别未通过'
      return this.identifyFailure(reason, verification.error || fallback)
    }
    const verifiedCandidate = normalizeStudentIdCandidate(verification.studentId ?? studentId)
    if (!verifiedCandidate) return this.identifyFailure('INVALID', '身份识别返回的学号格式不正确')
    if (!testStudentIdPattern(record.studentIdPattern, verifiedCandidate)) {
      return this.identifyFailure('INVALID', '身份识别返回的学号不符合本系统的校验规则')
    }
    const verifiedStudentId = verifiedCandidate
    // 配置了允许名单时，校验通过的学生仍必须在名单内，否则不签发身份 token
    if (record.allowedStudentIds.length > 0 && !record.allowedStudentIds.includes(verifiedStudentId)) {
      return this.identifyFailure('REJECTED', '该学号不在本系统的允许名单中，请联系老师')
    }
    const finalDisplayName = verification.displayName !== undefined
      ? normalizeEnrollDisplayName(verification.displayName)
      : displayName
    const provider = verification.provider?.trim() || this.identityVerifier.name
    const provisional = verification.provisional ?? this.identityVerifier.provisional
    const now = this.now()
    const identity: EnrollIdentityInfo = {
      systemId: record.id,
      studentId: verifiedStudentId,
      ...(finalDisplayName ? { displayName: finalDisplayName } : {}),
      provider,
      provisional,
      verifiedAt: now,
      expiresAt: now + this.identityTtlMs,
    }
    const identityToken = this.keyring.issue(
      { systemId: record.id, systemInstance: systemInstanceId(record) },
      identity,
    )
    return { ok: true, identityToken, identity: { ...identity } }
  }

  resolveIdentity(systemIdRaw: string, token: unknown): EnrollIdentityInfo | null {
    const record = this.systemRecord(systemIdRaw)
    if (!record || typeof token !== 'string' || token.length > MAX_ENROLL_IDENTITY_TOKEN_LENGTH) return null
    const verified = this.keyring.verify(token, this.now())
    if (!verified) return null
    if (verified.claims.systemId !== record.id) return null
    // 绑定系统实例：删除后同短码重建的系统实例不同，旧 token 不会通过
    if (verified.claims.systemInstance !== systemInstanceId(record)) return null
    return { ...verified.identity }
  }

  /** 脱敏公开快照：无名单/无他人学号；viewer 只包含调用者本人的选课结果 */
  publicSnapshot(systemIdRaw: string, viewer: EnrollIdentityInfo | null = null): EnrollPublicState | null {
    const record = this.systemRecord(systemIdRaw)
    if (!record) return null
    const courses = record.courses.map((course) => ({
      id: course.id,
      title: course.title,
      capacity: course.capacity,
      used: course.roster.length,
      remaining: course.capacity - course.roster.length,
      waitingCount: course.waitlist.length,
      version: course.version,
      updatedAt: course.updatedAt,
    }))
    const activeViewer = viewer && viewer.systemId === record.id ? viewer : null
    const publicViewer = activeViewer
      ? {
          studentId: activeViewer.studentId,
          ...(activeViewer.displayName ? { displayName: activeViewer.displayName } : {}),
          provider: activeViewer.provider,
          enrolled: record.courses.flatMap((course) => {
            const index = course.roster.indexOf(activeViewer.studentId)
            return index >= 0 ? [{ courseId: course.id, seat: index + 1 }] : []
          }),
          waiting: record.courses.flatMap((course) => {
            const index = course.waitlist.indexOf(activeViewer.studentId)
            return index >= 0 ? [{ courseId: course.id, position: index + 1 }] : []
          }),
        }
      : null
    return {
      system: this.systemView(record),
      version: record.stateVersion,
      updatedAt: record.updatedAt,
      courses,
      viewer: publicViewer,
      identity: this.identityInfo(),
    }
  }

  /** 完整管理快照：含公示名单，只允许在创建者/管理员鉴权通过后使用 */
  adminSnapshot(
    systemIdRaw: string,
    role: EnrollAdminPermission = 'owner',
  ): EnrollAdminState | null {
    const record = this.systemRecord(systemIdRaw)
    if (!record) return null
    return {
      system: this.systemView(record),
      version: record.stateVersion,
      updatedAt: record.updatedAt,
      courses: record.courses.map(adminCourse),
      allowedStudentIds: [...record.allowedStudentIds],
      role,
      admins: role === 'owner' ? (record.admins ?? []).map(publicAdminMember) : [],
    }
  }

  /**
   * 创建者添加管理员并签发一次性凭证：服务端只保存摘要，凭证仅在返回值中出现一次。
   * 管理员管理不改变公开状态版本、不触发广播。
   */
  async createAdmin(
    systemIdRaw: string,
    input: unknown,
  ): Promise<{ admin: EnrollAdminMember; token: string }> {
    if (!isRecord(input)) throw new EnrollValidationError('请求格式不正确')
    const label = normalizeEnrollAdminLabel(input.label)
    if (label === null) {
      throw new EnrollValidationError(`管理员名称需为 1-${MAX_ENROLL_ADMIN_LABEL_LENGTH} 个字符且不含控制字符`)
    }
    if (!isEnrollAdminRole(input.role)) {
      throw new EnrollValidationError('管理员角色仅支持 view、manage 或 delete')
    }
    const role = input.role
    const token = generateOwnerToken()
    const tokenHash = await hashPassword(token)
    const admin = await this.mutateSystem(systemIdRaw, (system) => {
      const admins = system.admins ?? (system.admins = [])
      if (admins.length >= MAX_ENROLL_ADMINS) {
        throw new EnrollConflictError(`管理员数量已达上限（最多 ${MAX_ENROLL_ADMINS} 个）`)
      }
      const now = this.now()
      const record: EnrollAdminRecord = {
        id: randomUUID(),
        label,
        role,
        tokenHash,
        createdAt: now,
      }
      admins.push(record)
      system.updatedAt = now
      return { value: publicAdminMember(record), persist: true, broadcast: false }
    })
    return { admin, token }
  }

  /** 创建者撤销指定管理员；下一个请求起该凭证立即失效 */
  async revokeAdmin(systemIdRaw: string, adminId: unknown): Promise<void> {
    if (typeof adminId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(adminId)) {
      throw new EnrollValidationError('管理员编号格式不正确')
    }
    await this.mutateSystem<void>(systemIdRaw, (system) => {
      const admins = system.admins ?? (system.admins = [])
      const index = admins.findIndex((admin) => admin.id === adminId)
      if (index < 0) throw new EnrollNotFoundError('管理员不存在')
      admins.splice(index, 1)
      system.updatedAt = this.now()
      return { value: undefined, persist: true, broadcast: false }
    })
  }

  /** 配置学生端退课/退出候补的二次确认策略；公开状态同步更新并广播 */
  async setConfirmPolicy(systemIdRaw: string, input: unknown): Promise<EnrollSystem> {
    if (!isRecord(input)) throw new EnrollValidationError('请求格式不正确')
    const hasDrop = Object.prototype.hasOwnProperty.call(input, 'confirmDrop')
    const hasCancel = Object.prototype.hasOwnProperty.call(input, 'confirmCancelWaitlist')
    if (!hasDrop && !hasCancel) {
      throw new EnrollValidationError('没有可更新的确认策略')
    }
    if (hasDrop && typeof input.confirmDrop !== 'boolean') {
      throw new EnrollValidationError('退课二次确认策略必须是布尔值')
    }
    if (hasCancel && typeof input.confirmCancelWaitlist !== 'boolean') {
      throw new EnrollValidationError('退出候补二次确认策略必须是布尔值')
    }
    return this.mutateSystem(systemIdRaw, (system) => {
      const nextDrop = hasDrop ? input.confirmDrop as boolean : system.confirmDrop
      const nextCancel = hasCancel ? input.confirmCancelWaitlist as boolean : system.confirmCancelWaitlist
      if (nextDrop === system.confirmDrop && nextCancel === system.confirmCancelWaitlist) {
        return { value: publicSystem(system), persist: false, broadcast: false }
      }
      system.confirmDrop = nextDrop
      system.confirmCancelWaitlist = nextCancel
      system.stateVersion += 1
      system.updatedAt = this.now()
      return { value: publicSystem(system), persist: true, broadcast: true }
    })
  }

  async addCourse(systemIdRaw: string, input: unknown): Promise<EnrollCourseState> {
    if (!isRecord(input)) throw new EnrollValidationError('请求格式不正确')
    if (!isValidCourseId(input.id)) throw new EnrollValidationError('课程 ID 只能用小写字母、数字、下划线和连字符')
    const title = normalizeEnrollTitle(input.title)
    if (!title) throw new EnrollValidationError(`课程标题需为 1-${MAX_ENROLL_TITLE_LENGTH} 个字符`)
    if (!isValidCapacity(input.capacity)) {
      throw new EnrollValidationError(`容量需为 1-${MAX_COURSE_CAPACITY} 的整数`)
    }
    return this.mutateSystem(systemIdRaw, (system) => {
      if (system.courses.length >= MAX_COURSES) throw new EnrollConflictError('课程数量已达上限')
      if (system.courses.some((course) => course.id === input.id)) {
        throw new EnrollConflictError('课程 ID 已存在')
      }
      const now = this.now()
      const course: CourseRecord = {
        id: input.id as string,
        title,
        capacity: input.capacity as number,
        roster: [],
        waitlist: [],
        version: 0,
        updatedAt: now,
      }
      system.courses.push(course)
      system.stateVersion += 1
      system.updatedAt = now
      return { value: adminCourse(course), persist: true, broadcast: true }
    })
  }

  async updateCourse(systemIdRaw: string, courseId: unknown, input: unknown): Promise<EnrollCourseState> {
    if (!isValidCourseId(courseId)) throw new EnrollValidationError('课程 ID 不合法')
    if (!isRecord(input)) throw new EnrollValidationError('请求格式不正确')
    let nextTitle: string | undefined
    if (input.title !== undefined) {
      const normalized = normalizeEnrollTitle(input.title)
      if (!normalized) throw new EnrollValidationError(`课程标题需为 1-${MAX_ENROLL_TITLE_LENGTH} 个字符`)
      nextTitle = normalized
    }
    let nextCapacity: number | undefined
    if (input.capacity !== undefined) {
      if (!isValidCapacity(input.capacity)) {
        throw new EnrollValidationError(`容量需为 1-${MAX_COURSE_CAPACITY} 的整数`)
      }
      nextCapacity = input.capacity
    }
    if (nextTitle === undefined && nextCapacity === undefined) {
      throw new EnrollValidationError('没有可更新的字段')
    }
    return this.mutateSystem(systemIdRaw, (system) => {
      const course = system.courses.find((item) => item.id === courseId)
      if (!course) throw new EnrollNotFoundError('课程不存在')
      if (nextCapacity !== undefined && nextCapacity < course.roster.length) {
        throw new EnrollConflictError('容量不能小于当前已选人数')
      }
      const changed = (nextTitle !== undefined && nextTitle !== course.title) ||
        (nextCapacity !== undefined && nextCapacity !== course.capacity)
      if (!changed) return { value: adminCourse(course), persist: false, broadcast: false }
      const now = this.now()
      if (nextTitle !== undefined) course.title = nextTitle
      if (nextCapacity !== undefined) course.capacity = nextCapacity
      promoteWaiting(system, course)
      markCourseChanged(system, course, now)
      return { value: adminCourse(course), persist: true, broadcast: true }
    })
  }

  async removeCourse(systemIdRaw: string, courseId: unknown): Promise<void> {
    if (!isValidCourseId(courseId)) throw new EnrollValidationError('课程 ID 不合法')
    await this.mutateSystem<void>(systemIdRaw, (system) => {
      const index = system.courses.findIndex((item) => item.id === courseId)
      if (index < 0) throw new EnrollNotFoundError('课程不存在')
      const course = system.courses[index]!
      if (course.roster.length > 0) throw new EnrollConflictError('已有学生选课，不能移除课程')
      system.courses.splice(index, 1)
      const now = this.now()
      system.stateVersion += 1
      system.updatedAt = now
      return { value: undefined, persist: true, broadcast: true }
    })
  }

  /** 创建者按学号移除候补，不使用随并发退课变化的行号，也绝不删除已入选的学生。 */
  async removeWaitlistedStudent(systemIdRaw: string, input: unknown): Promise<void> {
    if (!isRecord(input) || !isValidCourseId(input.courseId)) throw new EnrollValidationError('课程 ID 不合法')
    const studentId = normalizeStudentIdCandidate(input.studentId)
    if (!studentId) throw new EnrollValidationError('学号格式不正确')
    await this.mutateSystem<void>(systemIdRaw, system => {
      if (system.phase !== 'open') throw new EnrollConflictError('仅进行中的选课可以移除候补')
      const course = system.courses.find(item => item.id === input.courseId)
      if (!course) throw new EnrollNotFoundError('课程不存在')
      const index = course.waitlist.indexOf(studentId)
      if (index === -1) throw new EnrollConflictError('该学生已不在候补队列中，请刷新后重试')
      course.waitlist.splice(index, 1)
      markCourseChanged(system, course, this.now())
      return { value: undefined, persist: true, broadcast: true }
    })
  }

  private courseFailure(
    system: SystemRecord,
    courseId: string,
    studentId: string,
    reason: EnrollFailureReason,
  ): EnrollResponse {
    const course = system.courses.find((item) => item.id === courseId)
    if (!course) return { ok: false, reason, courseId, studentId }
    const rosterIndex = course.roster.indexOf(studentId)
    const waitIndex = course.waitlist.indexOf(studentId)
    return {
      ok: false,
      reason,
      courseId,
      studentId,
      ...(rosterIndex >= 0 ? { seat: rosterIndex + 1 } : {}),
      ...(waitIndex >= 0 ? { position: waitIndex + 1 } : {}),
      version: course.version,
      used: course.roster.length,
      capacity: course.capacity,
    }
  }

  private rememberNonce(key: string, systemId: string, entry: NonceEntry): void {
    this.nonces.set(key, entry)
    const prefix = `${systemId}:`
    let count = 0
    for (const existing of this.nonces.keys()) {
      if (existing.startsWith(prefix)) count += 1
    }
    while (count > MAX_ENROLL_NONCES) {
      let oldest: string | undefined
      for (const existing of this.nonces.keys()) {
        if (existing.startsWith(prefix)) { oldest = existing; break }
      }
      if (oldest === undefined) break
      this.nonces.delete(oldest)
      count -= 1
    }
  }

  private cachedNonce(systemId: string, request: EnrollRequest): NonceEntry | null {
    const key = `${systemId}:${request.nonce}`
    const entry = this.nonces.get(key)
    if (!entry) return null
    if (this.now() - entry.ts > ENROLL_NONCE_TTL_MS) {
      this.nonces.delete(key)
      return null
    }
    return entry
  }

  private async adjudicate(systemId: string, op: NonceKind, request: EnrollRequest): Promise<EnrollResponse> {
    return this.mutateSystem<EnrollResponse>(systemId, (system) => {
      const key = `${systemId}:${request.nonce}`
      const cached = this.cachedNonce(systemId, request)
      if (cached) {
        if (cached.op !== op || cached.courseId !== request.courseId || cached.studentId !== request.studentId) {
          return {
            value: this.courseFailure(system, request.courseId, request.studentId, 'NONCE_REUSED'),
            persist: false,
            broadcast: false,
          }
        }
        return { value: { ...cached.result, idempotent: true }, persist: false, broadcast: false }
      }
      const course = system.courses.find((item) => item.id === request.courseId)
      const failure = (reason: EnrollFailureReason): MutationOutcome<EnrollResponse> => {
        const result = this.courseFailure(system, request.courseId, request.studentId, reason)
        this.rememberNonce(key, systemId, {
          systemId, op, courseId: request.courseId, studentId: request.studentId, result, ts: this.now(),
        })
        return { value: result, persist: true, broadcast: false }
      }
      if (system.phase === 'pending') return failure('NOT_STARTED')
      if (system.phase === 'closed') return failure('CLOSED')
      if (!course) return failure('COURSE_NOT_FOUND')
      const { studentId } = request
      if (op === 'enroll' || op === 'waitlist') {
        const denied = eligibilityFailure(system, studentId)
        if (denied) return failure(denied)
        if (course.roster.includes(studentId)) return failure('DUPLICATE')
        if (course.waitlist.includes(studentId)) return failure('ALREADY_WAITING')
        if (op === 'enroll') {
          if (course.roster.length >= course.capacity) return failure('FULL')
          course.roster.push(studentId)
        } else {
          if (course.roster.length < course.capacity) return failure('SEATS_AVAILABLE')
          if (course.waitlist.length >= MAX_COURSE_WAITLIST) return failure('WAITLIST_FULL')
          course.waitlist.push(studentId)
        }
      } else if (op === 'drop') {
        // 新规则不能阻止旧学生退课。整个递补过程与退课在同一系统队列内完成。
        const index = course.roster.indexOf(studentId)
        if (index < 0) return failure('NOT_ENROLLED')
        course.roster.splice(index, 1)
        promoteWaiting(system, course)
      } else {
        const index = course.waitlist.indexOf(studentId)
        if (index < 0) return failure('NOT_WAITING')
        course.waitlist.splice(index, 1)
      }
      const now = this.now()
      markCourseChanged(system, course, now)
      const result: EnrollResponse = {
        ok: true,
        courseId: course.id,
        studentId,
        ...(op === 'enroll' || op === 'drop'
          ? { seat: op === 'enroll' ? course.roster.length : null }
          : { position: op === 'waitlist' ? course.waitlist.length : null }),
        version: course.version,
        used: course.roster.length,
        capacity: course.capacity,
      }
      this.rememberNonce(key, systemId, {
        systemId, op, courseId: course.id, studentId: request.studentId, result, ts: now,
      })
      return { value: result, persist: true, broadcast: true }
    })
  }

  private async submitAction(systemIdRaw: string, op: NonceKind, input: unknown): Promise<EnrollResponse> {
    const parsed = parseEnrollRequest(input)
    if (typeof parsed === 'string') return invalidEnrollResponse(input)
    const system = this.systemRecord(systemIdRaw)
    if (!system) {
      return { ok: false, reason: 'SYSTEM_NOT_FOUND', courseId: parsed.courseId, studentId: parsed.studentId }
    }
    return this.adjudicate(system.id, op, parsed)
  }

  enroll(systemIdRaw: string, input: unknown): Promise<EnrollResponse> {
    return this.submitAction(systemIdRaw, 'enroll', input)
  }

  drop(systemIdRaw: string, input: unknown): Promise<EnrollResponse> {
    return this.submitAction(systemIdRaw, 'drop', input)
  }

  joinWaitlist(systemIdRaw: string, input: unknown): Promise<EnrollResponse> {
    return this.submitAction(systemIdRaw, 'waitlist', input)
  }

  cancelWaitlist(systemIdRaw: string, input: unknown): Promise<EnrollResponse> {
    return this.submitAction(systemIdRaw, 'cancelWaitlist', input)
  }
}

function parseEnrollRequest(input: unknown): EnrollRequest | string {
  if (!isRecord(input)) return '请求格式不正确'
  if (!isValidCourseId(input.courseId)) return '课程 ID 不合法'
  const studentId = normalizeStudentIdCandidate(input.studentId)
  if (!studentId) return '学号格式不正确'
  if (!isValidNonce(input.nonce)) return '请求标识不合法'
  return { courseId: input.courseId, studentId, nonce: input.nonce }
}

function invalidEnrollResponse(input: unknown): EnrollResponse {
  const raw = isRecord(input) ? input : {}
  const courseId = typeof raw.courseId === 'string' ? raw.courseId : ''
  const studentId = typeof raw.studentId === 'string' ? raw.studentId : ''
  return { ok: false, reason: 'INVALID', courseId, studentId }
}
