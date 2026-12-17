import {
  closeSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { isValidShortCode, normalizeShortCode, randomShortCode } from '@colanwrite/shared/protocol'
import { isValidOwnerToken } from '@colanwrite/shared/roomOwner'
import { hashPassword, timingSafeEqual } from '@colanwrite/shared/roomAuth'
import {
  DEFAULT_STUDENT_ID_PATTERN, ENROLL_IDENTITY_TTL_MS, ENROLL_NONCE_TTL_MS,
  MAX_COURSES, MAX_COURSE_CAPACITY, MAX_ENROLL_IDENTITY_TOKENS,
  MAX_ENROLL_NONCES, MAX_ENROLL_SYSTEMS, MAX_ENROLL_TITLE_LENGTH, MAX_STUDENT_ID_HINT_LENGTH,
  isValidCapacity, isValidCourseId, isValidEnrollStartAt, isValidNonce,
  normalizeEnrollDisplayName, normalizeEnrollTitle, normalizeStudentIdCandidate,
  normalizeStudentIdHint, studentIdRuleErrorText, testStudentIdPattern, validateStudentIdPattern,
  type EnrollAdminState, type EnrollCourseSeed, type EnrollCourseState,
  type EnrollCourseUpdateInput, type EnrollFailureReason, type EnrollIdentifyFailureReason,
  type EnrollIdentifyResponse, type EnrollIdentityInfo, type EnrollPhase, type EnrollPublicIdentityInfo,
  type EnrollPublicState, type EnrollRequest, type EnrollResponse, type EnrollSystem,
} from '@colanwrite/shared/enroll'
import { logger } from './logger.ts'

const log = logger.child('enroll')

/** 持久化失败时状态必须回滚，接口层据此返回 503，而不是给出虚假的成功。 */
export class EnrollPersistenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'EnrollPersistenceError'
  }
}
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

interface CourseRecord {
  id: string
  title: string
  capacity: number
  roster: string[]
  version: number
  updatedAt: number
}
type NonceKind = 'enroll' | 'drop'
interface NonceEntry {
  systemId: string
  op: NonceKind
  courseId: string
  studentId: string
  result: EnrollResponse
  ts: number
}
interface SystemRecord {
  id: string
  title: string
  /** 创建者 token 摘要；null 仅出现在旧版 v1 迁移的系统（不可管理、不公开） */
  ownerHash: string | null
  createdAt: number
  updatedAt: number
  stateVersion: number
  phase: EnrollPhase
  /** pending 阶段的定时开始时间；未设置/已开始/已关闭时为 null */
  startAt: number | null
  startedAt: number | null
  closedAt: number | null
  studentIdPattern: string
  studentIdHint: string
  courses: CourseRecord[]
}
interface StoredFile {
  systems: SystemRecord[]
  nonces: Map<string, NonceEntry>
}

const LEGACY_SYSTEM_ID = 'ARCH24'
const LEGACY_SYSTEM_TITLE = '旧版选课系统（存档）'
const OWNER_HASH_RE = /^[0-9a-f]{64}$/
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80] as const
const waitState = new Int32Array(new SharedArrayBuffer(4))

function replaceFileSync(source: string, target: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(source, target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      const delay = RENAME_RETRY_DELAYS_MS[attempt]
      if (process.platform !== 'win32' || delay === undefined ||
          (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error
      try {
        if (statSync(target, { throwIfNoEntry: false })?.isDirectory()) throw error
      } catch {
        throw error
      }
      Atomics.wait(waitState, 0, 0, delay)
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}
function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

const FAILURE_REASONS = new Set<EnrollFailureReason>([
  'FULL', 'DUPLICATE', 'NOT_ENROLLED', 'COURSE_NOT_FOUND', 'INVALID', 'NONCE_REUSED', 'SYSTEM_NOT_FOUND',
  'NOT_STARTED', 'CLOSED',
])

function parseResponse(value: unknown): EnrollResponse | null {
  if (!isRecord(value)) return null
  if (typeof value.ok !== 'boolean' ||
      !isValidCourseId(value.courseId) ||
      typeof value.studentId !== 'string' ||
      normalizeStudentIdCandidate(value.studentId) !== value.studentId) return null
  const result: EnrollResponse = { ok: value.ok, courseId: value.courseId, studentId: value.studentId }
  if (value.reason !== undefined) {
    if (typeof value.reason !== 'string' || !FAILURE_REASONS.has(value.reason as EnrollFailureReason)) return null
    result.reason = value.reason as EnrollFailureReason
  }
  if (result.ok === (result.reason !== undefined)) return null
  if (value.seat !== undefined) {
    if (value.seat !== null && !isInt(value.seat, 1, MAX_COURSE_CAPACITY)) return null
    result.seat = value.seat
  }
  if (value.version !== undefined) {
    if (!isInt(value.version, 0, Number.MAX_SAFE_INTEGER)) return null
    result.version = value.version
  }
  if (value.used !== undefined) {
    if (!isInt(value.used, 0, MAX_COURSE_CAPACITY)) return null
    result.used = value.used
  }
  if (value.capacity !== undefined) {
    if (!isInt(value.capacity, 1, MAX_COURSE_CAPACITY)) return null
    result.capacity = value.capacity
  }
  return result
}

function parseCourse(value: unknown): CourseRecord {
  if (!isRecord(value) ||
      !isValidCourseId(value.id) ||
      typeof value.title !== 'string' || value.title.trim().length === 0 || value.title.length > 80 ||
      !isInt(value.capacity, 1, MAX_COURSE_CAPACITY) ||
      !isInt(value.version, 0, Number.MAX_SAFE_INTEGER) ||
      !isTimestamp(value.updatedAt) ||
      !Array.isArray(value.roster) || value.roster.length > value.capacity) {
    throw new Error('课程状态格式不正确')
  }
  const roster: string[] = []
  const seen = new Set<string>()
  for (const raw of value.roster) {
    if (typeof raw !== 'string' || normalizeStudentIdCandidate(raw) !== raw || seen.has(raw)) {
      throw new Error('课程名单格式不正确')
    }
    seen.add(raw)
    roster.push(raw)
  }
  return {
    id: value.id,
    title: value.title,
    capacity: value.capacity,
    roster,
    version: value.version,
    updatedAt: value.updatedAt,
  }
}

function parseSeedCourses(raw: unknown, now: number): CourseRecord[] {
  if (!Array.isArray(raw) || raw.length > MAX_COURSES) throw new Error('初始课程数量或格式不正确')
  const courses: CourseRecord[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (!isRecord(item) || !isValidCourseId(item.id) || !isValidCapacity(item.capacity)) {
      throw new Error('初始课程配置不合法')
    }
    const title = normalizeEnrollTitle(item.title)
    if (!title) throw new Error('初始课程标题不合法')
    if (seen.has(item.id)) throw new Error('初始课程 ID 重复')
    seen.add(item.id)
    courses.push({ id: item.id, title, capacity: item.capacity, roster: [], version: 0, updatedAt: now })
  }
  return courses
}

function parseNonceValue(
  nonce: string,
  value: unknown,
  systemId: string,
  requireSystemId: boolean,
): NonceEntry | null {
  if (!isValidNonce(nonce) || !isRecord(value)) return null
  if (requireSystemId && value.systemId !== systemId) return null
  if (value.op !== 'enroll' && value.op !== 'drop') return null
  if (!isValidCourseId(value.courseId) || typeof value.studentId !== 'string') return null
  if (normalizeStudentIdCandidate(value.studentId) !== value.studentId) return null
  const result = parseResponse(value.result)
  if (!result || result.courseId !== value.courseId || result.studentId !== value.studentId) return null
  if (!isTimestamp(value.ts)) return null
  return {
    systemId,
    op: value.op,
    courseId: value.courseId,
    studentId: value.studentId,
    result,
    ts: value.ts,
  }
}

function parseStoredNonce(key: unknown, value: unknown): [string, NonceEntry] | null {
  if (typeof key !== 'string') return null
  const sep = key.indexOf(':')
  if (sep <= 0) return null
  const systemId = key.slice(0, sep)
  const nonce = key.slice(sep + 1)
  if (!isValidShortCode(systemId) || systemId !== systemId.toUpperCase()) return null
  const entry = parseNonceValue(nonce, value, systemId, true)
  return entry ? [key, entry] : null
}

function parseStoredSystem(value: unknown): SystemRecord {
  if (!isRecord(value) ||
      typeof value.id !== 'string' || !isValidShortCode(value.id) || value.id !== value.id.toUpperCase() ||
      typeof value.title !== 'string' || value.title.trim().length === 0 || value.title.length > MAX_ENROLL_TITLE_LENGTH ||
      !isTimestamp(value.createdAt) || !isTimestamp(value.updatedAt) ||
      !isInt(value.stateVersion, 0, Number.MAX_SAFE_INTEGER) ||
      !Array.isArray(value.courses) || value.courses.length > MAX_COURSES) {
    throw new Error('选课系统格式不正确')
  }
  let ownerHash: string | null = null
  if (value.ownerHash === null) ownerHash = null
  else if (typeof value.ownerHash === 'string' && OWNER_HASH_RE.test(value.ownerHash)) ownerHash = value.ownerHash
  else throw new Error('选课系统创建者凭证格式不正确')
  // 旧版 v2 文件没有生命周期字段：按升级前行为视为已开始，避免已有系统突然停用
  let phase: EnrollPhase = 'open'
  if (value.phase !== undefined) {
    if (value.phase !== 'pending' && value.phase !== 'open' && value.phase !== 'closed') {
      throw new Error('选课系统生命周期格式不正确')
    }
    phase = value.phase
  }
  const parseOptionalTs = (raw: unknown, label: string): number | null => {
    if (raw === undefined || raw === null) return null
    if (!isTimestamp(raw) || !Number.isInteger(raw)) throw new Error(`${label}格式不正确`)
    return raw
  }
  const startAt = parseOptionalTs(value.startAt, '定时开始时间')
  const startedAt = parseOptionalTs(value.startedAt, '开始时间')
  const closedAt = parseOptionalTs(value.closedAt, '关闭时间')
  if (phase === 'pending' && startedAt !== null) throw new Error('未开始系统不应有开始时间')
  if (phase !== 'closed' && closedAt !== null) throw new Error('未结束系统不应有关闭时间')
  if (phase === 'closed' && closedAt === null) throw new Error('已结束系统缺少关闭时间')
  if (phase !== 'pending' && startAt !== null) throw new Error('已开始系统不应保留定时开始时间')
  // 旧版 v2 文件没有学生标识规则：回退到默认学号规则
  let studentIdPattern = DEFAULT_STUDENT_ID_PATTERN
  if (value.studentIdPattern !== undefined) {
    const validated = validateStudentIdPattern(value.studentIdPattern)
    if (!validated.ok) throw new Error(`学生标识校验规则格式不正确：${validated.error}`)
    studentIdPattern = validated.value
  }
  let studentIdHint = ''
  if (value.studentIdHint !== undefined) {
    const hint = normalizeStudentIdHint(value.studentIdHint)
    if (hint === null) throw new Error('学生标识提示格式不正确')
    studentIdHint = hint
  }
  const courses = value.courses.map(parseCourse)
  if (new Set(courses.map((course) => course.id)).size !== courses.length) throw new Error('课程 ID 重复')
  return {
    id: value.id,
    title: value.title,
    ownerHash,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    stateVersion: value.stateVersion,
    phase,
    startAt,
    startedAt,
    closedAt,
    studentIdPattern,
    studentIdHint,
    courses,
  }
}

function parseLegacyFile(data: Record<string, unknown>, now: number): StoredFile {
  if (!isInt(data.stateVersion, 0, Number.MAX_SAFE_INTEGER) || !isTimestamp(data.updatedAt) ||
      !Array.isArray(data.courses) || data.courses.length > MAX_COURSES) {
    throw new Error('旧版选课状态格式不正确')
  }
  const courses = data.courses.map(parseCourse)
  if (new Set(courses.map((course) => course.id)).size !== courses.length) throw new Error('课程 ID 重复')
  const systems: SystemRecord[] = [{
    id: LEGACY_SYSTEM_ID,
    title: LEGACY_SYSTEM_TITLE,
    ownerHash: null,
    createdAt: data.updatedAt,
    updatedAt: data.updatedAt,
    stateVersion: data.stateVersion,
    phase: 'open',
    startAt: null,
    startedAt: null,
    closedAt: null,
    studentIdPattern: DEFAULT_STUDENT_ID_PATTERN,
    studentIdHint: '',
    courses,
  }]
  const nonces = new Map<string, NonceEntry>()
  if (data.nonces !== undefined) {
    if (!Array.isArray(data.nonces) || data.nonces.length > MAX_ENROLL_NONCES) {
      throw new Error('旧版幂等缓存格式不正确')
    }
    for (const pair of data.nonces) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') {
        throw new Error('旧版幂等缓存格式不正确')
      }
      const nonce = pair[0]
      if (!isValidNonce(nonce)) throw new Error('旧版幂等缓存格式不正确')
      const entry = parseNonceValue(nonce, pair[1], LEGACY_SYSTEM_ID, false)
      if (!entry) throw new Error('旧版幂等缓存格式不正确')
      // 已过期的幂等缓存条目是正常的历史数据：跳过而不是让整个文件判坏
      if (now - entry.ts > ENROLL_NONCE_TTL_MS) continue
      nonces.set(`${LEGACY_SYSTEM_ID}:${nonce}`, entry)
    }
  }
  return { systems, nonces }
}

function parseFile(data: unknown, now: number): StoredFile {
  if (!isRecord(data)) throw new Error('选课状态文件格式不正确')
  if (data.version === 1) return parseLegacyFile(data, now)
  if (data.version !== 2 ||
      !Array.isArray(data.systems) || data.systems.length > MAX_ENROLL_SYSTEMS) {
    throw new Error('选课状态文件版本或格式不支持')
  }
  const systems = data.systems.map(parseStoredSystem)
  if (new Set(systems.map((system) => system.id)).size !== systems.length) throw new Error('选课系统 ID 重复')
  const known = new Set(systems.map((system) => system.id))
  const nonces = new Map<string, NonceEntry>()
  if (data.nonces !== undefined) {
    if (!Array.isArray(data.nonces) || data.nonces.length > MAX_ENROLL_NONCES * MAX_ENROLL_SYSTEMS) {
      throw new Error('幂等缓存格式不正确')
    }
    for (const pair of data.nonces) {
      if (!Array.isArray(pair) || pair.length !== 2) throw new Error('幂等缓存格式不正确')
      const parsed = parseStoredNonce(pair[0], pair[1])
      if (!parsed) throw new Error('幂等缓存格式不正确')
      if (now - parsed[1].ts > ENROLL_NONCE_TTL_MS) continue
      if (known.has(parsed[1].systemId)) nonces.set(parsed[0], parsed[1])
    }
  }
  return { systems, nonces }
}

class FileEnrollStore {
  readonly filePath: string

  constructor(filePath: string) {
    this.filePath = resolve(filePath)
  }

  load(now: number): StoredFile | null {
    let raw: string
    try {
      try {
        raw = readFileSync(this.filePath, 'utf8')
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null
        throw cause
      }
      return parseFile(JSON.parse(raw) as unknown, now)
    } catch (cause) {
      throw new EnrollPersistenceError('无法读取选课状态；请保留原文件并检查数据目录', { cause })
    }
  }

  save(file: StoredFile): void {
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`
    let fd: number | undefined
    let ownsTemp = false
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      fd = openSync(tempPath, 'wx', 0o600)
      ownsTemp = true
      const payload = {
        version: 2,
        systems: file.systems.map((system) => ({ ...system, courses: system.courses.map((course) => ({ ...course, roster: [...course.roster] })) })),
        nonces: [...file.nonces.entries()],
      }
      writeFileSync(fd, JSON.stringify(payload) + '\n', 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      replaceFileSync(tempPath, this.filePath)
      ownsTemp = false
    } catch (cause) {
      const native = cause as NodeJS.ErrnoException | undefined
      const detail = [native?.code, native?.syscall].filter(Boolean).join(' / ')
      throw new EnrollPersistenceError(
        `无法保存选课状态${detail ? `（${detail}）` : ''}；请检查数据目录是否可写或文件是否被占用`,
        { cause },
      )
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* 保留原始持久化错误 */ }
      }
      if (ownsTemp) {
        try { unlinkSync(tempPath) } catch { /* 清理失败不覆盖原错误 */ }
      }
    }
  }
}

function cloneCourse(course: CourseRecord): CourseRecord {
  return { ...course, roster: [...course.roster] }
}
function cloneSystemRecord(system: SystemRecord): SystemRecord {
  return { ...system, courses: system.courses.map(cloneCourse) }
}
function publicSystem(system: SystemRecord): EnrollSystem {
  return {
    id: system.id,
    title: system.title,
    createdAt: system.createdAt,
    updatedAt: system.updatedAt,
    phase: system.phase,
    startAt: system.startAt,
    startedAt: system.startedAt,
    closedAt: system.closedAt,
    studentIdPattern: system.studentIdPattern,
    studentIdHint: system.studentIdHint,
  }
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
    updatedAt: course.updatedAt,
  }
}

export interface EnrollServiceOptions {
  /** 持久化路径；null/省略表示仅内存（测试用） */
  file?: string | null
  now?: () => number
  /** 身份识别实现；省略时使用仅校验格式的本地占位实现 */
  identityVerifier?: EnrollIdentityVerifier
  /** 统一短码命名空间：已被文档房间或收集表占用的短码不能分配给选课系统 */
  codeTaken?: (code: string) => boolean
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

/**
 * 多系统选课权威状态。
 *
 * 1. 所有名额裁决与课程管理都按系统串行排队，避免并发超卖；
 * 2. 持久化失败整体回滚内存并抛错，HTTP 层返回 503；
 * 3. 学生公开接口/WS 只暴露课程计数与本人选课，完整名单只出现在创建者后台；
 * 4. 学号由短期 identityToken 解析（identityToken 只存内存，不落盘）。
 */
export class EnrollService {
  private systems = new Map<string, SystemRecord>()
  private nonces = new Map<string, NonceEntry>()
  private queues = new Map<string, Promise<void>>()
  private identities = new Map<string, EnrollIdentityInfo>()
  private listeners = new Set<(systemId: string) => void>()
  private readonly store: FileEnrollStore | null
  private readonly now: () => number
  private readonly identityVerifier: EnrollIdentityVerifier
  private readonly codeTaken: ((code: string) => boolean) | null
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private sweepPromise: Promise<void> | null = null

  constructor(options: EnrollServiceOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.store = options.file ? new FileEnrollStore(options.file) : null
    this.identityVerifier = options.identityVerifier ?? new LocalPlaceholderIdentityVerifier()
    this.codeTaken = options.codeTaken ?? null
    const loaded = this.store?.load(this.now())
    if (loaded) {
      this.systems = new Map(loaded.systems.map((system) => [system.id, system]))
      this.nonces = loaded.nonces
    }
    this.sweepTimer = setInterval(() => {
      void this.processDueSchedules().catch((error) => {
        log.warn('schedule-sweep-failed', { error })
      })
    }, 250)
    this.sweepTimer.unref?.()
  }

  /** 停止定时开始的轮询定时器（由 stack shutdown 调用；未调用时 unref 也不阻塞进程退出） */
  close(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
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

  /** 读取时若已到定时开始时间但轮询尚未落盘，先返回生效后的生命周期视图 */
  private systemView(system: SystemRecord): EnrollSystem {
    const view = publicSystem(system)
    if (system.phase === 'pending' && system.startAt !== null && system.startAt <= this.now()) {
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

  async verifyOwner(id: string, token: unknown): Promise<boolean> {
    const record = this.systemRecord(id)
    if (!record || !record.ownerHash || typeof token !== 'string' || !isValidOwnerToken(token)) return false
    const digest = await hashPassword(token)
    return timingSafeEqual(digest, record.ownerHash)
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
        closedAt: null,
        studentIdPattern: DEFAULT_STUDENT_ID_PATTERN,
        studentIdHint: '',
        courses,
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

  /** 在系统队列内执行一次变更：自动处理到点的定时开始，持久化失败整体回滚 */
  private mutateRecord<T>(
    systemId: string,
    mutate: (system: SystemRecord) => MutationOutcome<T>,
  ): { value: T; broadcast: boolean } {
    const system = this.systemRecord(systemId)
    if (!system) throw new EnrollNotFoundError()
    const beforeSystem = cloneSystemRecord(system)
    const beforeNonces = new Map(this.nonces)
    let outcome: MutationOutcome<T>
    let autoStarted = false
    try {
      autoStarted = this.applyDueStart(system)
      outcome = mutate(system)
      if (outcome.persist || autoStarted) this.persist()
    } catch (error) {
      this.systems.set(systemId, beforeSystem)
      this.nonces = beforeNonces
      throw error
    }
    return { value: outcome.value, broadcast: outcome.broadcast || autoStarted }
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

  /** 手动立即开始选课；已开始系统幂等返回当前状态，已结束系统拒绝重新开始 */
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
   * 学生端仍可凭身份查看课程与个人选课结果，但选课/退课会被拒绝。
   */
  async closeSystem(systemIdRaw: string): Promise<EnrollSystem> {
    return this.mutateSystem(systemIdRaw, (system) => {
      if (system.phase === 'closed') return { value: this.systemView(system), persist: false, broadcast: false }
      const now = this.now()
      system.phase = 'closed'
      system.startAt = null
      system.closedAt = now
      system.stateVersion += 1
      system.updatedAt = now
      return { value: publicSystem(system), persist: true, broadcast: true }
    })
  }

  /**
   * 设置/取消定时开始：仅未开始阶段可用；startAt=null 表示取消定时开始。
   * 到点后由 processDueSchedules 自动切换为进行中并广播（持久化失败自动回滚，下轮重试）。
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
   * 创建者配置学生标识的正则校验与提示文字。
   * 正则按整串匹配；已有学生名单不受规则变更影响，新识别/新选课按新规则校验。
   */
  async setStudentIdRule(systemIdRaw: string, input: unknown): Promise<EnrollSystem> {
    if (!isRecord(input)) throw new EnrollValidationError('请求格式不正确')
    const validated = validateStudentIdPattern(input.pattern)
    if (!validated.ok) throw new EnrollValidationError(validated.error)
    let nextHint: string | undefined
    if ('hint' in input) {
      const parsedHint = normalizeStudentIdHint(input.hint)
      if (parsedHint === null) {
        throw new EnrollValidationError(`学生标识提示不能超过 ${MAX_STUDENT_ID_HINT_LENGTH} 个字符`)
      }
      nextHint = parsedHint
    }
    return this.mutateSystem(systemIdRaw, (system) => {
      const pattern = validated.value
      const hint = nextHint !== undefined ? nextHint : system.studentIdHint
      if (system.studentIdPattern === pattern && system.studentIdHint === hint) {
        return { value: publicSystem(system), persist: false, broadcast: false }
      }
      system.studentIdPattern = pattern
      system.studentIdHint = hint
      system.stateVersion += 1
      system.updatedAt = this.now()
      return { value: publicSystem(system), persist: true, broadcast: true }
    })
  }

  /** 轮询/手动触发所有到点的定时开始；也可由测试在不等待定时器的情况下直接调用 */
  processDueSchedules(): Promise<void> {
    if (this.sweepPromise) return this.sweepPromise
    const run = (async () => {
      const now = this.now()
      const due = [...this.systems.values()]
        .filter((system) => system.ownerHash !== null && system.phase === 'pending' &&
          system.startAt !== null && system.startAt <= now)
        .map((system) => system.id)
      for (const systemId of due) {
        try {
          await this.enqueue(systemId, async () => {
            const system = this.systemRecord(systemId)
            if (!system || system.phase !== 'pending' || system.startAt === null || system.startAt > this.now()) return
            const outcome = this.mutateRecord<EnrollSystem>(systemId, (sys) => ({
              value: this.systemView(sys), persist: false, broadcast: false,
            }))
            if (outcome.broadcast) this.notify(systemId)
          })
        } catch (error) {
          log.warn('schedule-start-failed', { system: systemId, error })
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
   * 与选课/课程变更共用系统队列；清理课程、名单、幂等 nonce、本系统身份 token 并持久化，
   * 失败时整体回滚；成功后通知监听者（WS 广播会断开该系统的在线订阅）。
   */
  async deleteSystem(systemIdRaw: string): Promise<EnrollSystem> {
    const systemId = this.resolve(systemIdRaw)
    if (!systemId) throw new EnrollNotFoundError('选课系统不存在')
    return this.enqueue(systemId, async () => {
      const system = this.systems.get(systemId)
      if (!system) throw new EnrollNotFoundError('选课系统不存在')
      const beforeSystem = cloneSystemRecord(system)
      const beforeNonces = new Map(this.nonces)
      const removedIdentities = new Map<string, EnrollIdentityInfo>()
      for (const [token, info] of this.identities) {
        if (info.systemId === systemId) removedIdentities.set(token, info)
      }
      this.systems.delete(systemId)
      const prefix = `${systemId}:`
      for (const key of [...this.nonces.keys()]) {
        if (key.startsWith(prefix)) this.nonces.delete(key)
      }
      for (const token of removedIdentities.keys()) this.identities.delete(token)
      try {
        this.persist()
      } catch (error) {
        this.systems.set(systemId, beforeSystem)
        this.nonces = beforeNonces
        for (const [token, info] of removedIdentities) this.identities.set(token, info)
        throw error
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

  private pruneIdentities(now: number): void {
    for (const [token, info] of this.identities) {
      if (info.expiresAt <= now) this.identities.delete(token)
    }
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
    const finalDisplayName = verification.displayName !== undefined
      ? normalizeEnrollDisplayName(verification.displayName)
      : displayName
    const provider = verification.provider?.trim() || this.identityVerifier.name
    const provisional = verification.provisional ?? this.identityVerifier.provisional
    const now = this.now()
    this.pruneIdentities(now)
    while (this.identities.size >= MAX_ENROLL_IDENTITY_TOKENS) {
      const oldest = this.identities.keys().next().value as string | undefined
      if (oldest === undefined) break
      this.identities.delete(oldest)
    }
    const identity: EnrollIdentityInfo = {
      systemId: record.id,
      studentId: verifiedStudentId,
      ...(finalDisplayName ? { displayName: finalDisplayName } : {}),
      provider,
      provisional,
      verifiedAt: now,
      expiresAt: now + ENROLL_IDENTITY_TTL_MS,
    }
    const identityToken = randomBytes(24).toString('base64url')
    this.identities.set(identityToken, identity)
    return { ok: true, identityToken, identity: { ...identity } }
  }

  resolveIdentity(systemIdRaw: string, token: unknown): EnrollIdentityInfo | null {
    const record = this.systemRecord(systemIdRaw)
    if (!record || typeof token !== 'string' || token.length < 16 || token.length > 128) return null
    const now = this.now()
    this.pruneIdentities(now)
    const identity = this.identities.get(token)
    if (!identity || identity.systemId !== record.id || identity.expiresAt <= now) return null
    return { ...identity }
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

  /** 完整管理快照：含公示名单，只允许在创建者鉴权通过后使用 */
  adminSnapshot(systemIdRaw: string): EnrollAdminState | null {
    const record = this.systemRecord(systemIdRaw)
    if (!record) return null
    return {
      system: this.systemView(record),
      version: record.stateVersion,
      updatedAt: record.updatedAt,
      courses: record.courses.map(adminCourse),
    }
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
      course.version += 1
      course.updatedAt = now
      system.stateVersion += 1
      system.updatedAt = now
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

  private courseFailure(
    system: SystemRecord,
    courseId: string,
    studentId: string,
    reason: EnrollFailureReason,
  ): EnrollResponse {
    const course = system.courses.find((item) => item.id === courseId)
    if (!course) return { ok: false, reason, courseId, studentId }
    const rosterIndex = course.roster.indexOf(studentId)
    return {
      ok: false,
      reason,
      courseId,
      studentId,
      ...(rosterIndex >= 0 ? { seat: rosterIndex + 1 } : {}),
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
      // 新选课按创建者配置的学生标识规则校验；退课不重复校验，规则变更后已选学生仍可退课
      if (op === 'enroll' && !testStudentIdPattern(system.studentIdPattern, request.studentId)) {
        return { value: invalidEnrollResponse(request), persist: false, broadcast: false }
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
      if (op === 'enroll') {
        if (course.roster.includes(request.studentId)) return failure('DUPLICATE')
        if (course.roster.length >= course.capacity) return failure('FULL')
        const now = this.now()
        course.roster.push(request.studentId)
        course.version += 1
        course.updatedAt = now
        system.stateVersion += 1
        system.updatedAt = now
        const result: EnrollResponse = {
          ok: true,
          courseId: course.id,
          studentId: request.studentId,
          seat: course.roster.length,
          version: course.version,
          used: course.roster.length,
          capacity: course.capacity,
        }
        this.rememberNonce(key, systemId, {
          systemId, op, courseId: course.id, studentId: request.studentId, result, ts: now,
        })
        return { value: result, persist: true, broadcast: true }
      }
      const index = course.roster.indexOf(request.studentId)
      if (index < 0) return failure('NOT_ENROLLED')
      const now = this.now()
      course.roster.splice(index, 1)
      course.version += 1
      course.updatedAt = now
      system.stateVersion += 1
      system.updatedAt = now
      const result: EnrollResponse = {
        ok: true,
        courseId: course.id,
        studentId: request.studentId,
        seat: null,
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

  async enroll(systemIdRaw: string, input: unknown): Promise<EnrollResponse> {
    const parsed = parseEnrollRequest(input)
    if (typeof parsed === 'string') return invalidEnrollResponse(input)
    if (!this.systemRecord(systemIdRaw)) {
      return { ok: false, reason: 'SYSTEM_NOT_FOUND', courseId: parsed.courseId, studentId: parsed.studentId }
    }
    return this.adjudicate(this.resolve(systemIdRaw)!, 'enroll', parsed)
  }

  async drop(systemIdRaw: string, input: unknown): Promise<EnrollResponse> {
    const parsed = parseEnrollRequest(input)
    if (typeof parsed === 'string') return invalidEnrollResponse(input)
    if (!this.systemRecord(systemIdRaw)) {
      return { ok: false, reason: 'SYSTEM_NOT_FOUND', courseId: parsed.courseId, studentId: parsed.studentId }
    }
    return this.adjudicate(this.resolve(systemIdRaw)!, 'drop', parsed)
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
