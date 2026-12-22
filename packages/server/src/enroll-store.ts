import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { isValidShortCode } from '@colanwrite/shared/protocol'
import {
  DEFAULT_STUDENT_ID_PATTERN,
  ENROLL_NONCE_TTL_MS,
  MAX_COURSES,
  MAX_COURSE_CAPACITY,
  MAX_COURSE_WAITLIST,
  MAX_ENROLL_ADMINS,
  MAX_ENROLL_ADMIN_LABEL_LENGTH,
  MAX_ENROLL_ALLOWLIST,
  MAX_ENROLL_NONCES,
  MAX_ENROLL_SYSTEMS,
  MAX_ENROLL_TITLE_LENGTH,
  MAX_STUDENT_ID_HINT_LENGTH,
  isEnrollAdminRole,
  isValidCapacity,
  isValidCourseId,
  isValidNonce,
  normalizeEnrollAdminLabel,
  normalizeEnrollTitle,
  normalizeStudentIdCandidate,
  normalizeStudentIdHint,
  validateStudentIdPattern,
  type EnrollAdminRole,
  type EnrollFailureReason,
  type EnrollPhase,
  type EnrollResponse,
} from '@colanwrite/shared/enroll'
import { logger } from './logger.ts'

const log = logger.child('enroll-store')

/** 持久化失败时状态必须回滚，接口层据此返回 503，而不是给出虚假的成功。 */
export class EnrollPersistenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'EnrollPersistenceError'
  }
}

export interface CourseRecord {
  id: string
  title: string
  capacity: number
  roster: string[]
  waitlist: string[]
  version: number
  updatedAt: number
}

export type NonceKind = 'enroll' | 'drop' | 'waitlist' | 'cancelWaitlist'

export interface NonceEntry {
  systemId: string
  op: NonceKind
  courseId: string
  studentId: string
  result: EnrollResponse
  ts: number
}

export interface EnrollAdminRecord {
  id: string
  label: string
  role: EnrollAdminRole
  /** 管理员 token 摘要（与创建者凭证同样只存 SHA-256 摘要） */
  tokenHash: string
  createdAt: number
}

export interface SystemRecord {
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
  /** pending/open 阶段的定时结束时间；未设置/已结束时为 null */
  closeAt: number | null
  closedAt: number | null
  studentIdPattern: string
  studentIdHint: string
  /** 允许名单（学号列表）；空数组表示未启用名单，任何符合正则的学号都可识别 */
  allowedStudentIds: string[]
  /** 学生端二次确认策略（默认均为 true，兼容旧数据） */
  confirmDrop: boolean
  confirmCancelWaitlist: boolean
  /** 非创建者的管理成员（按角色授权，不保存明文凭证） */
  admins: EnrollAdminRecord[]
  courses: CourseRecord[]
  /**
   * 系统实例标识：随系统创建生成并持久化。
   * 删除后用同一短码重建系统会得到新的实例标识，旧身份 token 因此失效。
   */
  instanceId: string
}

export interface StoredFile {
  systems: SystemRecord[]
  nonces: Map<string, NonceEntry>
}

export const LEGACY_SYSTEM_ID = 'ARCH24'
const LEGACY_SYSTEM_TITLE = '旧版选课系统（存档）'
const OWNER_HASH_RE = /^[0-9a-f]{64}$/
const ADMIN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const CHECKSUM_RE = /^[0-9a-f]{64}$/
const INSTANCE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/
const SNAPSHOT_VERSION = 2
const WAL_VERSION = 1
const MAX_WAL_OPS = 100_000
const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80] as const
const waitState = new Int32Array(new SharedArrayBuffer(4))

export const DEFAULT_WAL_COMPACT_BYTES = 1024 * 1024
export const DEFAULT_WAL_COMPACT_RECORDS = 500
export const DEFAULT_WAL_IDLE_COMPACT_MS = 30_000
export const DEFAULT_WAL_COMPACT_INTERVAL_MS = 5 * 60 * 1000

export interface EnrollStoreOptions {
  /** WAL 字节数达到该阈值后压实；默认 1 MiB */
  compactAfterBytes?: number
  /** WAL 记录数达到该阈值后压实；默认 500 条 */
  compactAfterRecords?: number
  /** 最后一次写入后空闲多久压实；默认 30 秒；<=0 关闭 */
  idleCompactMs?: number
  /** 周期压实间隔；默认 5 分钟；<=0 关闭 */
  compactIntervalMs?: number
}

export function enrollSiblingPath(filePath: string, suffix: string): string {
  const resolved = resolve(filePath)
  const file = basename(resolved)
  const stem = file.toLowerCase().endsWith('.json') ? file.slice(0, -5) : file
  return join(dirname(resolved), `${stem}${suffix}`)
}

export function enrollWalPathFor(filePath: string): string {
  return enrollSiblingPath(filePath, '.wal')
}

export function newSystemInstanceId(): string {
  return randomBytes(16).toString('hex')
}

export function legacySystemInstanceId(id: string, createdAt: number): string {
  return `legacy:${id}:${createdAt}`
}

export function systemInstanceId(system: Pick<SystemRecord, 'id' | 'createdAt' | 'instanceId'>): string {
  return system.instanceId || legacySystemInstanceId(system.id, system.createdAt)
}

export function replaceFileSync(source: string, target: string): void {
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

/**
 * 稳定的 JSON 序列化：对象键按字典序排序，数组保持顺序，undefined 字段省略。
 * 用于快照/密钥环/WAL 的 SHA-256 校验和，避免受 JSON 字段顺序影响。
 */
export function stableStringify(value: unknown): string {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (type === 'number') return Number.isFinite(value as number) ? JSON.stringify(value) : 'null'
  if (type !== 'object') return 'null'
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : stableStringify(item))).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

export function serializeSystem(system: SystemRecord): Record<string, unknown> {
  return {
    id: system.id,
    title: system.title,
    ownerHash: system.ownerHash,
    createdAt: system.createdAt,
    updatedAt: system.updatedAt,
    stateVersion: system.stateVersion,
    phase: system.phase,
    startAt: system.startAt,
    startedAt: system.startedAt,
    closeAt: system.closeAt,
    closedAt: system.closedAt,
    studentIdPattern: system.studentIdPattern,
    studentIdHint: system.studentIdHint,
    allowedStudentIds: [...system.allowedStudentIds],
    confirmDrop: system.confirmDrop,
    confirmCancelWaitlist: system.confirmCancelWaitlist,
    admins: system.admins.map(cloneAdminRecord),
    courses: system.courses.map(cloneCourse),
    instanceId: system.instanceId,
  }
}

export function serializeNonce(entry: NonceEntry): Record<string, unknown> {
  const result: Record<string, unknown> = {
    ok: entry.result.ok,
    courseId: entry.result.courseId,
    studentId: entry.result.studentId,
  }
  if (entry.result.reason !== undefined) result.reason = entry.result.reason
  if (entry.result.seat !== undefined) result.seat = entry.result.seat
  if (entry.result.position !== undefined) result.position = entry.result.position
  if (entry.result.version !== undefined) result.version = entry.result.version
  if (entry.result.used !== undefined) result.used = entry.result.used
  if (entry.result.capacity !== undefined) result.capacity = entry.result.capacity
  return {
    systemId: entry.systemId,
    op: entry.op,
    courseId: entry.courseId,
    studentId: entry.studentId,
    result,
    ts: entry.ts,
  }
}

export function cloneCourse(course: CourseRecord): CourseRecord {
  return { ...course, roster: [...course.roster], waitlist: [...course.waitlist] }
}

export function cloneAdminRecord(admin: EnrollAdminRecord): EnrollAdminRecord {
  return { ...admin }
}

export function cloneSystemRecord(system: SystemRecord): SystemRecord {
  return {
    ...system,
    allowedStudentIds: [...system.allowedStudentIds],
    admins: (system.admins ?? []).map(cloneAdminRecord),
    courses: system.courses.map(cloneCourse),
  }
}

export function cloneStoredFile(file: StoredFile): StoredFile {
  return {
    systems: file.systems.map(cloneSystemRecord),
    nonces: new Map(file.nonces),
  }
}

const FAILURE_REASONS = new Set<EnrollFailureReason>([
  'FULL', 'DUPLICATE', 'NOT_ENROLLED', 'COURSE_NOT_FOUND', 'INVALID', 'NONCE_REUSED', 'SYSTEM_NOT_FOUND',
  'NOT_STARTED', 'CLOSED',
  'SEATS_AVAILABLE', 'ALREADY_WAITING', 'NOT_WAITING', 'WAITLIST_FULL', 'NOT_ELIGIBLE',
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
  if (value.position !== undefined) {
    if (value.position !== null && !isInt(value.position, 1, MAX_COURSE_WAITLIST)) return null
    result.position = value.position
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
  // 旧快照和旧 WAL 不含候补字段。共用 seen，防止同一学生同时占座和候补。
  const waitlist: string[] = []
  if (value.waitlist !== undefined) {
    if (!Array.isArray(value.waitlist) || value.waitlist.length > MAX_COURSE_WAITLIST) {
      throw new Error('课程候补队列格式不正确')
    }
    for (const raw of value.waitlist) {
      if (typeof raw !== 'string' || normalizeStudentIdCandidate(raw) !== raw || seen.has(raw)) {
        throw new Error('课程候补名单格式不正确')
      }
      seen.add(raw)
      waitlist.push(raw)
    }
  }
  return {
    id: value.id,
    title: value.title,
    capacity: value.capacity,
    roster,
    waitlist,
    version: value.version,
    updatedAt: value.updatedAt,
  }
}

export function parseSeedCourses(raw: unknown, now: number): CourseRecord[] {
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
    courses.push({ id: item.id, title, capacity: item.capacity, roster: [], waitlist: [], version: 0, updatedAt: now })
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
  if (value.op !== 'enroll' && value.op !== 'drop' &&
      value.op !== 'waitlist' && value.op !== 'cancelWaitlist') return null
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

function isValidNonceKey(key: string): boolean {
  const sep = key.indexOf(':')
  if (sep <= 0) return false
  const systemId = key.slice(0, sep)
  const nonce = key.slice(sep + 1)
  return isValidShortCode(systemId) && systemId === systemId.toUpperCase() && isValidNonce(nonce)
}

export function parseStoredNonce(key: unknown, value: unknown): [string, NonceEntry] | null {
  if (typeof key !== 'string') return null
  const sep = key.indexOf(':')
  if (sep <= 0) return null
  const systemId = key.slice(0, sep)
  const nonce = key.slice(sep + 1)
  if (!isValidShortCode(systemId) || systemId !== systemId.toUpperCase()) return null
  const entry = parseNonceValue(nonce, value, systemId, true)
  return entry ? [key, entry] : null
}

export function parseStoredSystem(value: unknown): SystemRecord {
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
  // 旧版数据没有 closeAt 字段：视为未设置定时结束
  const closeAt = parseOptionalTs(value.closeAt, '定时结束时间')
  const closedAt = parseOptionalTs(value.closedAt, '关闭时间')
  if (phase === 'pending' && startedAt !== null) throw new Error('未开始系统不应有开始时间')
  if (phase !== 'closed' && closedAt !== null) throw new Error('未结束系统不应有关闭时间')
  if (phase === 'closed' && closedAt === null) throw new Error('已结束系统缺少关闭时间')
  if (phase !== 'pending' && startAt !== null) throw new Error('已开始系统不应保留定时开始时间')
  if (phase === 'closed' && closeAt !== null) throw new Error('已结束系统不应保留定时结束时间')
  if (phase === 'pending' && startAt !== null && closeAt !== null && closeAt <= startAt) {
    throw new Error('定时结束时间必须晚于定时开始时间')
  }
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
  // 旧版 v2 文件没有允许名单字段：视为未启用（空名单）
  let allowedStudentIds: string[] = []
  if (value.allowedStudentIds !== undefined) {
    if (!Array.isArray(value.allowedStudentIds) || value.allowedStudentIds.length > MAX_ENROLL_ALLOWLIST) {
      throw new Error('允许名单格式不正确')
    }
    const seenAllowed = new Set<string>()
    for (const raw of value.allowedStudentIds) {
      if (typeof raw !== 'string' || normalizeStudentIdCandidate(raw) !== raw) {
        throw new Error('允许名单格式不正确')
      }
      if (seenAllowed.has(raw)) continue
      seenAllowed.add(raw)
      allowedStudentIds.push(raw)
    }
  }
  let instanceId: string
  if (value.instanceId === undefined) {
    instanceId = legacySystemInstanceId(value.id, value.createdAt)
  } else if (typeof value.instanceId === 'string' && INSTANCE_ID_RE.test(value.instanceId)) {
    instanceId = value.instanceId
  } else {
    throw new Error('选课系统实例标识格式不正确')
  }
  // 旧数据没有二次确认策略：保持既有始终确认的行为
  const parseConfirmFlag = (raw: unknown, label: string): boolean => {
    if (raw === undefined) return true
    if (typeof raw !== 'boolean') throw new Error(`${label}格式不正确`)
    return raw
  }
  const confirmDrop = parseConfirmFlag(value.confirmDrop, '退课二次确认策略')
  const confirmCancelWaitlist = parseConfirmFlag(value.confirmCancelWaitlist, '退出候补二次确认策略')
  const admins: EnrollAdminRecord[] = []
  if (value.admins !== undefined) {
    if (!Array.isArray(value.admins) || value.admins.length > MAX_ENROLL_ADMINS) {
      throw new Error('管理员列表格式不正确')
    }
    const seenIds = new Set<string>()
    const seenHashes = new Set<string>()
    for (const raw of value.admins) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('管理员记录格式不正确')
      const item = raw as Record<string, unknown>
      const adminId = item['id']
      const label = normalizeEnrollAdminLabel(item['label'])
      const role = item['role']
      const tokenHash = item['tokenHash']
      const createdAt = item['createdAt']
      if (typeof adminId !== 'string' || !ADMIN_ID_RE.test(adminId) ||
          label === null || label.length > MAX_ENROLL_ADMIN_LABEL_LENGTH ||
          !isEnrollAdminRole(role) ||
          typeof tokenHash !== 'string' || !OWNER_HASH_RE.test(tokenHash) ||
          !isTimestamp(createdAt)) {
        throw new Error('管理员记录格式不正确')
      }
      if (seenIds.has(adminId) || seenHashes.has(tokenHash)) throw new Error('管理员记录重复')
      seenIds.add(adminId)
      seenHashes.add(tokenHash)
      admins.push({ id: adminId, label, role, tokenHash, createdAt })
    }
  }
  const courses = value.courses.map(parseCourse)
  if (phase !== 'closed' && courses.some(course => course.waitlist.length &&
    (phase !== 'open' || course.roster.length < course.capacity))) {
    throw new Error('未开始或仍有余量的课程不能包含候补')
  }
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
    closeAt,
    closedAt,
    studentIdPattern,
    studentIdHint,
    allowedStudentIds,
    confirmDrop,
    confirmCancelWaitlist,
    admins,
    courses,
    instanceId,
  }
}

function parseLegacyFile(data: Record<string, unknown>, now: number): StoredFile {
  if (!isInt(data.stateVersion, 0, Number.MAX_SAFE_INTEGER) || !isTimestamp(data.updatedAt) ||
      !Array.isArray(data.courses) || data.courses.length > MAX_COURSES) {
    throw new Error('旧版选课状态格式不正确')
  }
  const courses = data.courses.map(parseCourse)
  if (new Set(courses.map((course) => course.id)).size !== courses.length) throw new Error('课程 ID 重复')
  const updatedAt = data.updatedAt
  const systems: SystemRecord[] = [{
    id: LEGACY_SYSTEM_ID,
    title: LEGACY_SYSTEM_TITLE,
    ownerHash: null,
    createdAt: updatedAt,
    updatedAt,
    stateVersion: data.stateVersion,
    phase: 'open',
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
    instanceId: legacySystemInstanceId(LEGACY_SYSTEM_ID, updatedAt),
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

function parseVersion2File(data: Record<string, unknown>, now: number): StoredFile {
  if (!Array.isArray(data.systems) || data.systems.length > MAX_ENROLL_SYSTEMS) {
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

interface ParsedSnapshot {
  file: StoredFile
  version: 1 | 2
  hasChecksum: boolean
}

function snapshotChecksum(version: unknown, systems: unknown, nonces: unknown): string {
  return sha256Hex(stableStringify({ version, systems, nonces }))
}

function parseSnapshot(data: unknown, now: number): ParsedSnapshot {
  if (!isRecord(data)) throw new Error('选课状态文件格式不正确')
  if (data.version === 1) {
    return { file: parseLegacyFile(data, now), version: 1, hasChecksum: false }
  }
  if (data.version !== 2) throw new Error('选课状态文件版本或格式不支持')
  if (data.checksum !== undefined) {
    if (typeof data.checksum !== 'string' || !CHECKSUM_RE.test(data.checksum)) {
      throw new Error('选课状态校验和格式不正确')
    }
    const expected = snapshotChecksum(data.version, data.systems, data.nonces)
    if (expected !== data.checksum) throw new Error('选课状态校验和不匹配')
  }
  if (!Array.isArray(data.systems) || data.systems.length > MAX_ENROLL_SYSTEMS) {
    throw new Error('选课状态文件版本或格式不支持')
  }
  return {
    file: parseVersion2File(data, now),
    version: 2,
    hasChecksum: data.checksum !== undefined,
  }
}

type WalOp =
  | { type: 'putSystem'; system: Record<string, unknown> }
  | { type: 'deleteSystem'; systemId: string }
  | { type: 'putNonce'; key: string; nonce: Record<string, unknown> }
  | { type: 'deleteNonce'; key: string }

interface ParsedWalRecord {
  v: 1
  seq: number
  ops: WalOp[]
  checksum: string
}

function parseWalOp(raw: unknown): WalOp {
  if (!isRecord(raw) || typeof raw.type !== 'string') throw new Error('选课日志操作格式不正确')
  if (raw.type === 'putSystem') {
    if (!isRecord(raw.system)) throw new Error('选课日志操作格式不正确')
    return { type: 'putSystem', system: raw.system }
  }
  if (raw.type === 'deleteSystem') {
    if (typeof raw.systemId !== 'string' || !isValidShortCode(raw.systemId) ||
        raw.systemId !== raw.systemId.toUpperCase()) {
      throw new Error('选课日志操作格式不正确')
    }
    return { type: 'deleteSystem', systemId: raw.systemId }
  }
  if (raw.type === 'putNonce') {
    if (typeof raw.key !== 'string' || !isValidNonceKey(raw.key) || !isRecord(raw.nonce)) {
      throw new Error('选课日志操作格式不正确')
    }
    return { type: 'putNonce', key: raw.key, nonce: raw.nonce }
  }
  if (raw.type === 'deleteNonce') {
    if (typeof raw.key !== 'string' || !isValidNonceKey(raw.key)) {
      throw new Error('选课日志操作格式不正确')
    }
    return { type: 'deleteNonce', key: raw.key }
  }
  throw new Error('选课日志操作格式不正确')
}

function parseWalRecord(raw: unknown): ParsedWalRecord {
  if (!isRecord(raw) ||
      raw.v !== WAL_VERSION ||
      !isInt(raw.seq, 1, Number.MAX_SAFE_INTEGER) ||
      !Array.isArray(raw.ops) || raw.ops.length === 0 || raw.ops.length > MAX_WAL_OPS ||
      typeof raw.checksum !== 'string' || !CHECKSUM_RE.test(raw.checksum)) {
    throw new Error('选课日志记录格式不正确')
  }
  const expected = sha256Hex(stableStringify({ v: raw.v, seq: raw.seq, ops: raw.ops }))
  if (expected !== raw.checksum) throw new Error('选课日志校验和不匹配')
  const ops = raw.ops.map(parseWalOp)
  return { v: WAL_VERSION, seq: raw.seq, ops, checksum: raw.checksum }
}

function applyWalRecord(
  systems: Map<string, SystemRecord>,
  nonces: Map<string, NonceEntry>,
  record: ParsedWalRecord,
): void {
  for (const op of record.ops) {
    switch (op.type) {
      case 'putSystem': {
        const system = parseStoredSystem(op.system)
        systems.set(system.id, system)
        break
      }
      case 'deleteSystem': {
        systems.delete(op.systemId)
        const prefix = `${op.systemId}:`
        for (const key of [...nonces.keys()]) {
          if (key.startsWith(prefix)) nonces.delete(key)
        }
        break
      }
      case 'putNonce': {
        const parsed = parseStoredNonce(op.key, op.nonce)
        if (!parsed) throw new Error('选课日志幂等缓存格式不正确')
        nonces.set(parsed[0], parsed[1])
        break
      }
      case 'deleteNonce': {
        nonces.delete(op.key)
        break
      }
    }
  }
}

interface WalReadResult {
  applied: boolean
  lastSeq: number
  records: number
  size: number
  pendingTruncateAt: number | null
}

function detailFromCause(cause: unknown): string {
  const native = cause as NodeJS.ErrnoException | undefined
  return [native?.code, native?.syscall].filter(Boolean).join(' / ')
}

function persistenceError(action: string, cause: unknown): EnrollPersistenceError {
  const detail = detailFromCause(cause)
  return new EnrollPersistenceError(
    `${action}${detail ? `（${detail}）` : ''}；请检查数据目录是否可写或文件是否被占用`,
    { cause },
  )
}

/**
 * 选课状态持久化：快照（enroll.json）+ 追加日志（enroll.wal）。
 *
 * - 快照保留 v2 结构并可选带 `checksum`（SHA-256，覆盖 {version,systems,nonces}）；
 *   旧 v1/v2 无校验和文件仍可加载。
 * - 每次变更在持久化基线之上计算最小差异（仅变更的系统与 nonce 增删），
 *   作为单条带校验和的 WAL 记录追加并 fsync；失败时调用方回滚内存。
 * - 读取时先加载快照，再按顺序重放 WAL；末尾截断的半行记录会被忽略并截断（警告），
 *   非末尾损坏或校验和不匹配则抛出 EnrollPersistenceError 且不改动任何文件。
 * - 压实会原子替换快照（含校验和）后删除 WAL；若压实失败保留 WAL 以便恢复。
 */
export class FileEnrollStore {
  readonly filePath: string
  readonly walPath: string
  private readonly compactAfterBytes: number
  private readonly compactAfterRecords: number
  private readonly idleCompactMs: number
  private readonly compactIntervalMs: number
  private baseline: StoredFile | null = null
  private baselineSystemSigs = new Map<string, string>()
  private lastSeq = 0
  private walRecords = 0
  private walSize = 0
  private pendingTruncateAt: number | null = null
  private appendNeedsNewline = false
  private snapshotNeedsRewrite = false
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private intervalTimer: ReturnType<typeof setInterval> | null = null

  constructor(filePath: string, options: EnrollStoreOptions = {}) {
    this.filePath = resolve(filePath)
    this.walPath = enrollWalPathFor(this.filePath)
    this.compactAfterBytes = options.compactAfterBytes ?? DEFAULT_WAL_COMPACT_BYTES
    this.compactAfterRecords = options.compactAfterRecords ?? DEFAULT_WAL_COMPACT_RECORDS
    this.idleCompactMs = options.idleCompactMs ?? DEFAULT_WAL_IDLE_COMPACT_MS
    this.compactIntervalMs = options.compactIntervalMs ?? DEFAULT_WAL_COMPACT_INTERVAL_MS
  }

  load(now: number): StoredFile | null {
    try {
      const snapshotResult = this.readSnapshot(now)
      let snapshot: StoredFile | null = null
      let snapshotVersion: 1 | 2 = 2
      if (snapshotResult !== null) {
        snapshot = snapshotResult.file
        snapshotVersion = snapshotResult.version
      }
      const walStat = statSync(this.walPath, { throwIfNoEntry: false })
      const walSize = walStat?.isFile() ? walStat.size : 0
      if (!snapshot && walSize > 0) {
        throw new Error('选课日志存在但缺少状态快照')
      }
      if (!snapshot) {
        this.baseline = null
        return null
      }
      let systems = new Map(snapshot.systems.map((system) => [system.id, system]))
      let nonces = new Map(snapshot.nonces)
      this.lastSeq = 0
      this.walRecords = 0
      this.walSize = walSize
      this.pendingTruncateAt = null
      this.appendNeedsNewline = false
      if (walSize > 0) {
        const result = this.readWal()
        for (const record of result.records) {
          applyWalRecord(systems, nonces, record)
        }
        this.lastSeq = result.lastSeq
        this.walRecords = result.records.length
        this.walSize = result.size
        this.pendingTruncateAt = result.pendingTruncateAt
        this.appendNeedsNewline = result.needsNewline
      }
      const known = new Set(systems.keys())
      for (const [key, entry] of [...nonces.entries()]) {
        if (!known.has(entry.systemId) || now - entry.ts > ENROLL_NONCE_TTL_MS) nonces.delete(key)
      }
      const loaded: StoredFile = { systems: [...systems.values()], nonces }
      this.snapshotNeedsRewrite = snapshotVersion === 1
      this.setBaseline(loaded)
      return loaded
    } catch (cause) {
      if (cause instanceof EnrollPersistenceError) throw cause
      throw new EnrollPersistenceError('无法读取选课状态；请保留原文件并检查数据目录', { cause })
    }
  }

  private readSnapshot(now: number): ParsedSnapshot | null {
    let raw: string
    try {
      raw = readFileSync(this.filePath, 'utf8')
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null
      throw cause
    }
    return parseSnapshot(JSON.parse(raw) as unknown, now)
  }

  /**
   * 读取 WAL 原始字节并按行解析；仅最后一行 JSON 不完整时视为写盘中途崩溃的残行并截断/忽略。
   * 校验和错误或非末尾坏行会抛错且不修改文件。
   */
  private readWal(): {
    records: ParsedWalRecord[]
    lastSeq: number
    size: number
    pendingTruncateAt: number | null
    needsNewline: boolean
  } {
    const buffer = readFileSync(this.walPath)
    const segments: Array<{ start: number; end: number; hasNewline: boolean }> = []
    let start = 0
    for (let i = 0; i < buffer.length; i++) {
      if (buffer[i] === 0x0A) {
        segments.push({ start, end: i, hasNewline: true })
        start = i + 1
      }
    }
    if (start < buffer.length) segments.push({ start, end: buffer.length, hasNewline: false })

    const records: ParsedWalRecord[] = []
    let lastSeq = 0
    let tornAt: number | null = null
    let needsNewline = false
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index]!
      let text = buffer.subarray(segment.start, segment.end).toString('utf8')
      if (text.endsWith('\r')) text = text.slice(0, -1)
      if (!text.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (cause) {
        // 只有末尾且未以换行结束的半行才视为崩溃残行；完整行损坏必须报错并保留原文件
        const isIncompleteFinal = index === segments.length - 1 && !segment.hasNewline
        if (!isIncompleteFinal) {
          throw new EnrollPersistenceError('选课日志包含损坏记录；请保留原文件并检查数据目录', { cause })
        }
        tornAt = segment.start
        log.warn('enroll-wal-torn-tail', {
          file: this.walPath,
          droppedBytes: buffer.length - segment.start,
          committedRecords: records.length,
        })
        break
      }
      const record = parseWalRecord(parsed)
      if (record.seq > lastSeq) lastSeq = record.seq
      records.push(record)
      if (index === segments.length - 1 && !segment.hasNewline) needsNewline = true
    }
    let pendingTruncateAt: number | null = null
    if (tornAt !== null) {
      try {
        truncateSync(this.walPath, tornAt)
      } catch (error) {
        pendingTruncateAt = tornAt
        log.warn('enroll-wal-truncate-failed', { file: this.walPath, error })
      }
    }
    return {
      records,
      lastSeq,
      size: tornAt ?? buffer.length,
      pendingTruncateAt,
      needsNewline,
    }
  }

  private setBaseline(file: StoredFile): void {
    this.baseline = cloneStoredFile(file)
    const sigs = new Map<string, string>()
    for (const system of this.baseline.systems) {
      sigs.set(system.id, stableStringify(serializeSystem(system)))
    }
    this.baselineSystemSigs = sigs
  }

  private computeOps(file: StoredFile): WalOp[] {
    const baseline = this.baseline
    if (!baseline) throw new Error('选课存储缺少持久化基线')
    const ops: WalOp[] = []
    const nextIds = new Set<string>()
    for (const system of file.systems) {
      nextIds.add(system.id)
      const signature = stableStringify(serializeSystem(system))
      if (this.baselineSystemSigs.get(system.id) !== signature) {
        ops.push({ type: 'putSystem', system: serializeSystem(system) })
      }
    }
    for (const id of this.baselineSystemSigs.keys()) {
      if (!nextIds.has(id)) ops.push({ type: 'deleteSystem', systemId: id })
    }
    for (const [key, entry] of file.nonces) {
      if (baseline.nonces.get(key) !== entry) {
        ops.push({ type: 'putNonce', key, nonce: serializeNonce(entry) })
      }
    }
    for (const key of baseline.nonces.keys()) {
      if (!file.nonces.has(key)) ops.push({ type: 'deleteNonce', key })
    }
    return ops
  }

  private writeSnapshotAtomic(file: StoredFile): void {
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`
    let fd: number | undefined
    let ownsTemp = false
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      fd = openSync(tempPath, 'wx', 0o600)
      ownsTemp = true
      const systems = file.systems.map(serializeSystem)
      const nonces = [...file.nonces.entries()].map(([key, entry]) => [key, serializeNonce(entry)])
      const checksum = snapshotChecksum(SNAPSHOT_VERSION, systems, nonces)
      const payload = { version: SNAPSHOT_VERSION, checksum, systems, nonces }
      writeFileSync(fd, JSON.stringify(payload) + '\n', 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      replaceFileSync(tempPath, this.filePath)
      ownsTemp = false
    } catch (cause) {
      throw persistenceError('无法保存选课状态', cause)
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* 保留原始持久化错误 */ }
      }
      if (ownsTemp) {
        try { unlinkSync(tempPath) } catch { /* 清理失败不覆盖原错误 */ }
      }
    }
  }

  private tryTruncateWal(offset: number): boolean {
    try {
      truncateSync(this.walPath, offset)
      return true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return true
      return false
    }
  }

  private appendWal(ops: WalOp[]): void {
    if (this.pendingTruncateAt !== null) {
      if (!this.tryTruncateWal(this.pendingTruncateAt)) {
        throw new EnrollPersistenceError('无法修复选课日志尾部残留；请检查数据目录')
      }
      this.pendingTruncateAt = null
    }
    const seq = this.lastSeq + 1
    const recordBase = { v: WAL_VERSION, seq, ops }
    const checksum = sha256Hex(stableStringify(recordBase))
    const prefix = this.appendNeedsNewline ? '\n' : ''
    const line = prefix + JSON.stringify({ v: WAL_VERSION, seq, ops, checksum }) + '\n'
    let fd: number | undefined
    let previousSize = 0
    let canRollback = false
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      previousSize = statSync(this.walPath, { throwIfNoEntry: false })?.size ?? 0
      fd = openSync(this.walPath, 'a', 0o600)
      canRollback = true
      writeFileSync(fd, line, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
    } catch (cause) {
      if (fd !== undefined) {
        try { closeSync(fd) } catch { /* 保留原始持久化错误 */ }
      }
      if (canRollback && !this.tryTruncateWal(previousSize)) {
        this.pendingTruncateAt = previousSize
        log.warn('enroll-wal-rollback-truncate-failed', { file: this.walPath })
      }
      throw persistenceError('无法保存选课状态', cause)
    }
    this.lastSeq = seq
    this.walRecords += 1
    this.walSize = previousSize + Buffer.byteLength(line, 'utf8')
    this.appendNeedsNewline = false
  }

  private removeWal(): boolean {
    try {
      unlinkSync(this.walPath)
      return true
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return true
      return false
    }
  }

  private resetWalState(): void {
    this.lastSeq = 0
    this.walRecords = 0
    this.walSize = 0
    this.pendingTruncateAt = null
    this.appendNeedsNewline = false
  }

  private hasPendingWal(): boolean {
    return this.walRecords > 0 || this.walSize > 0
  }

  /** 立即把当前已持久化状态压实为带校验和的新快照并清理 WAL；失败时保留 WAL。 */
  compact(file?: StoredFile): void {
    const target = file ?? this.baseline
    if (!target) return
    if (!this.hasPendingWal() && !this.snapshotNeedsRewrite && file === undefined) return
    this.writeSnapshotAtomic(target)
    this.setBaseline(target)
    this.snapshotNeedsRewrite = false
    if (this.hasPendingWal()) {
      if (this.removeWal()) {
        this.resetWalState()
      } else {
        log.warn('enroll-wal-unlink-failed', { file: this.walPath })
        throw new EnrollPersistenceError('选课状态已写入快照，但无法清理旧日志；请检查数据目录')
      }
    } else {
      this.resetWalState()
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private safeCompact(): void {
    if (!this.baseline) return
    if (!this.hasPendingWal() && !this.snapshotNeedsRewrite) return
    try {
      this.compact()
    } catch (error) {
      log.warn('enroll-wal-compact-failed', { file: this.filePath, error })
    }
  }

  private ensureIntervalTimer(): void {
    if (this.intervalTimer !== null || this.compactIntervalMs <= 0) return
    this.intervalTimer = setInterval(() => this.safeCompact(), this.compactIntervalMs)
    this.intervalTimer.unref?.()
  }

  private scheduleIdleCompact(): void {
    if (this.idleCompactMs <= 0) return
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.safeCompact()
    }, this.idleCompactMs)
    this.idleTimer.unref?.()
  }

  private maybeCompactAfterAppend(): void {
    if (this.walRecords >= this.compactAfterRecords || this.walSize >= this.compactAfterBytes) {
      this.safeCompact()
      return
    }
    this.scheduleIdleCompact()
  }

  save(file: StoredFile): void {
    if (!this.baseline || this.snapshotNeedsRewrite) {
      // 首次落盘（或从 v1 迁移）：直接原子写快照，避免无基线可重放的 WAL。
      this.writeSnapshotAtomic(file)
      this.setBaseline(file)
      this.snapshotNeedsRewrite = false
      if (this.hasPendingWal()) {
        if (this.removeWal()) this.resetWalState()
        else log.warn('enroll-wal-unlink-failed', { file: this.walPath })
      } else {
        this.resetWalState()
      }
      return
    }
    const ops = this.computeOps(file)
    if (ops.length === 0) {
      this.setBaseline(file)
      return
    }
    this.appendWal(ops)
    this.setBaseline(file)
    this.ensureIntervalTimer()
    this.maybeCompactAfterAppend()
  }

  /** 关停时停止定时压实，并尽力把未压实的 WAL 合并进快照；失败只记录警告。 */
  close(file?: StoredFile): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (!this.baseline) return
    if (this.pendingTruncateAt !== null) {
      if (this.tryTruncateWal(this.pendingTruncateAt)) {
        this.pendingTruncateAt = null
      } else {
        log.warn('enroll-wal-truncate-failed', { file: this.walPath })
        return
      }
    }
    const target = file ?? this.baseline
    if (!this.hasPendingWal()) return
    try {
      this.writeSnapshotAtomic(target)
      this.setBaseline(target)
      if (!this.removeWal()) {
        log.warn('enroll-wal-unlink-failed', { file: this.walPath })
        return
      }
      this.resetWalState()
    } catch (error) {
      log.warn('enroll-wal-close-compact-failed', { file: this.filePath, error })
    }
  }
}
