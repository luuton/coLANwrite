import { makeNonce } from './protocol.ts'

/**
 * 选课配额协议的纯数据定义（服务端与客户端共用）。
 *
 * 名额和候补由服务端按选课系统串行裁决，持久化成功后才广播；
 * CRDT 文档不能承担名额计数。这里只放请求/响应结构与输入校验，不包含状态机。
 *
 * 多系统模型：每个选课系统有独立短码、创建者凭证（服务端只存摘要）与课程表。
 * 学生端只拿到脱敏公开状态（无名单、无他人信息），管理后台只给创建者。
 */

export type EnrollFailureReason =
  | 'FULL'
  | 'DUPLICATE'
  | 'NOT_ENROLLED'
  | 'SEATS_AVAILABLE'
  | 'ALREADY_WAITING'
  | 'NOT_WAITING'
  | 'WAITLIST_FULL'
  | 'NOT_ELIGIBLE'
  | 'COURSE_NOT_FOUND'
  | 'INVALID'
  | 'NONCE_REUSED'
  | 'SYSTEM_NOT_FOUND'
  | 'IDENTITY_REQUIRED'
  | 'NOT_STARTED'
  | 'CLOSED'

/** 选课系统生命周期：未开始（可查看课程）→ 进行中 → 已结束（可查看个人结果） */
export type EnrollPhase = 'pending' | 'open' | 'closed'

/** 服务内部裁决请求；HTTP 层不会信任请求体中的 studentId，而是由身份 token 解析 */
export interface EnrollRequest {
  courseId: string
  studentId: string
  nonce: string
}

export interface EnrollResponse {
  ok: boolean
  reason?: EnrollFailureReason
  courseId: string
  studentId: string
  /** 选课成功时是 1 起的座位序号；退课或失败时为空 */
  seat?: number | null
  /** 加入候补时的顺序号（从 1 开始），取消后为 null。最新排名以 viewer 为准。 */
  position?: number | null
  /** 该课程最近一次名额变更后的版本号；成功和业务失败都会带上当前值 */
  version?: number
  used?: number
  capacity?: number
  /** 同一 nonce 重放时标记，提示调用方这是缓存的裁决结果 */
  idempotent?: boolean
}

export interface EnrollCourseSeed {
  id: string
  title: string
  capacity: number
}

/** 创建者后台看到的完整课程状态（包含公示名单） */
export interface EnrollCourseState extends EnrollCourseSeed {
  used: number
  remaining: number
  version: number
  /** 按选课成功顺序排列的学号；仅在管理后台返回 */
  roster: string[]
  /** 创建者管理接口专用，按进入候补队列的先后排序。 */
  waitlist?: string[]
  updatedAt: number
}

/** 完整快照：仅创建者管理接口使用，绝不经公开接口/广播发送 */
export interface EnrollState {
  version: number
  updatedAt: number
  courses: EnrollCourseState[]
}

export interface EnrollSystem {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  phase: EnrollPhase
  /** 定时的自动开始时间（毫秒时间戳）；仅 pending 且已设置定时时非 null */
  startAt: number | null
  /** 实际开始时间；手动开始为操作时间，定时开始为计划时间；从未开始则为 null */
  startedAt: number | null
  /** 定时的自动结束时间（毫秒时间戳）；仅 pending/open 且已设置定时时非 null */
  closeAt: number | null
  /** 结束时间；未结束时为 null */
  closedAt: number | null
  /** 创建者配置的学生标识正则（整串匹配，无需自己加 ^ $）；默认保持旧版学号规则 */
  studentIdPattern: string
  /** 学生端展示的格式提示；空串表示不展示自定义提示 */
  studentIdHint: string
  /** 是否启用了允许名单；公开快照只暴露这个布尔值，不包含任何学号 */
  allowlistEnabled: boolean
  /** 学生退课时是否需要二次确认；旧服务未返回时按 true 处理 */
  confirmDrop?: boolean
  /** 学生退出候补时是否需要二次确认；旧服务未返回时按 true 处理 */
  confirmCancelWaitlist?: boolean
}

/** 选课系统管理员角色：仅查看 → 可管理（课程/规则/时间/候补）→ 可删除（含删除系统） */
export type EnrollAdminRole = 'view' | 'manage' | 'delete'
/** 管理权限主体：创建者（owner）拥有全部权限（含管理员管理与转移码） */
export type EnrollAdminPermission = EnrollAdminRole | 'owner'

export const ENROLL_ADMIN_ROLES: readonly EnrollAdminRole[] = ['view', 'manage', 'delete']
export const MAX_ENROLL_ADMINS = 20
export const MAX_ENROLL_ADMIN_LABEL_LENGTH = 40

export interface EnrollAdminMember {
  id: string
  label: string
  role: EnrollAdminRole
  createdAt: number
}

export function isEnrollAdminRole(value: unknown): value is EnrollAdminRole {
  return typeof value === 'string' && (ENROLL_ADMIN_ROLES as readonly string[]).includes(value)
}

export function normalizeEnrollAdminLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const label = raw.trim()
  if (!label || label.length > MAX_ENROLL_ADMIN_LABEL_LENGTH) return null
  if (/[\u0000-\u001f\u007f]/.test(label)) return null
  return label
}

export function enrollAdminRoleLabel(role: EnrollAdminPermission): string {
  switch (role) {
    case 'owner': return '创建者'
    case 'view': return '仅查看'
    case 'manage': return '可管理'
    case 'delete': return '可删除'
  }
}

/** 权限是否达到所需级别；view < manage < delete < owner */
export function enrollAdminCan(
  permission: EnrollAdminPermission | undefined,
  required: EnrollAdminPermission,
): boolean {
  if (!permission) return false
  const rank: Record<EnrollAdminPermission, number> = { view: 1, manage: 2, delete: 3, owner: 4 }
  return rank[permission] >= rank[required]
}

/** 学生端可见的课程信息：不含名单、不含任何他人学号 */
export interface EnrollPublicCourse {
  id: string
  title: string
  capacity: number
  used: number
  remaining: number
  /** 仅公开人数。旧服务不返回此字段。 */
  waitingCount?: number
  version: number
  updatedAt: number
}

export interface EnrollViewerEnrollment {
  courseId: string
  seat: number
}

/** 已通过身份识别的学生自己可见的信息（只由 Authorization 身份 token 派生） */
export interface EnrollViewer {
  studentId: string
  displayName?: string
  provider: string
  enrolled: EnrollViewerEnrollment[]
  /** 只有当前学生可见的个人排名。 */
  waiting?: Array<{ courseId: string; position: number }>
}

export interface EnrollPublicIdentityInfo {
  provider: string
  /** 当前身份识别实现是否为占位实现；替换为真实认证后应为 false */
  provisional: boolean
}

export interface EnrollPublicState {
  system: EnrollSystem
  version: number
  updatedAt: number
  courses: EnrollPublicCourse[]
  /** 未携带有效身份 token 时为 null */
  viewer: EnrollViewer | null
  identity: EnrollPublicIdentityInfo
}

export interface EnrollAdminState {
  system: EnrollSystem
  version: number
  updatedAt: number
  courses: EnrollCourseState[]
  /** 本系统的允许名单（仅创建者管理接口返回，不随公开快照/广播发送） */
  allowedStudentIds: string[]
  /** 当前访问者的管理权限；旧服务未返回时客户端按 owner 兼容 */
  role?: EnrollAdminPermission
  /** 已创建的管理员（不含凭证摘要；仅创建者可见成员列表，旧服务未返回时为空） */
  admins?: EnrollAdminMember[]
}

export interface EnrollStatePush {
  type: 'enroll-state'
  state: EnrollPublicState
}

export interface EnrollSystemCreateInput {
  title: string
  /** 可选：创建时附带初始课程（管理后台也可以之后再添加） */
  courses?: EnrollCourseSeed[]
}

export interface EnrollCourseUpdateInput {
  title?: string
  capacity?: number
}

/** 预留的身份识别接口：请求体由当前 verifier 决定哪些字段有用 */
export interface EnrollIdentifyRequest {
  studentId: string
  displayName?: string
  /** 供后续接入校园统一认证/SSO 时使用的一次性凭证或票据 */
  credential?: string
}

export interface EnrollIdentityInfo {
  systemId: string
  studentId: string
  displayName?: string
  provider: string
  provisional: boolean
  verifiedAt: number
  expiresAt: number
}

export type EnrollIdentifyFailureReason =
  | 'INVALID'
  | 'REJECTED'
  | 'UNAVAILABLE'
  | 'SYSTEM_NOT_FOUND'

export type EnrollIdentifyResponse =
  | {
    ok: true
    /** 短期身份 token，仅保存在服务端内存；用来调用选课/退课与带身份的公开状态 */
    identityToken: string
    identity: EnrollIdentityInfo
  }
  | {
    ok: false
    reason: EnrollIdentifyFailureReason
    error: string
  }

/** 学生端选退课、加入或取消候补的 HTTP 请求体。学号由 identityToken 解析。 */
export interface EnrollActionRequest {
  courseId: string
  identityToken: string
  nonce: string
}

export const MAX_COURSE_CAPACITY = 1000
export const MAX_COURSE_WAITLIST = 2000
export const MAX_COURSES = 100
export const MAX_ENROLL_SYSTEMS = 100
export const MAX_ENROLL_TITLE_LENGTH = 80
export const MAX_ENROLL_DISPLAY_NAME_LENGTH = 32
/** 每个系统允许的最大并发排队/在场学生数（仅影响内存与持久化上限） */
export const MAX_ENROLL_NONCES = 2000
export const ENROLL_NONCE_TTL_MS = 24 * 60 * 60 * 1000
export const ENROLL_IDENTITY_TTL_MS = 2 * 60 * 60 * 1000
export const MAX_ENROLL_IDENTITY_TOKENS = 5000
export const MAX_ENROLL_STUDENT_ID_LENGTH = 64
export const MAX_STUDENT_ID_PATTERN_LENGTH = 120
export const MAX_STUDENT_ID_HINT_LENGTH = 80
/** 每个系统允许名单的最大条目数 */
export const MAX_ENROLL_ALLOWLIST = 2000
export const DEFAULT_STUDENT_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$'

/** 演示用默认课程；管理后台新建系统时可参考，服务端不再自动播种 */
export const DEFAULT_ENROLL_COURSES: readonly EnrollCourseSeed[] = [
  { id: 'cs101', title: '分布式系统（演示容量 10）', capacity: 10 },
  { id: 'cs102', title: '协同编辑实践（演示容量 5）', capacity: 5 },
  { id: 'cs103', title: '数据库原理（演示容量 3）', capacity: 3 },
]

const STUDENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/
const NONCE_RE = /^[A-Za-z0-9_-]{8,64}$/
const COURSE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

/** 可选：创建者后台的“可视化配置”预设，避免手写正则的常见错误 */
export interface StudentIdPatternPreset {
  id: string
  label: string
  pattern: string
  example: string
}

export const STUDENT_ID_PATTERN_PRESETS: readonly StudentIdPatternPreset[] = [
  { id: 'default', label: '默认学号（字母数字，1-32 位）', pattern: DEFAULT_STUDENT_ID_PATTERN, example: '2026001' },
  { id: 'digits', label: '纯数字（6-20 位）', pattern: '^\\d{6,20}$', example: '20260001' },
  { id: 'campus', label: '字母开头 + 字母数字（4-32 位）', pattern: '^[A-Za-z][A-Za-z0-9]{3,31}$', example: 'S2026001' },
  { id: 'email', label: '邮箱格式（最长 64 位）', pattern: '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$', example: 'student@example.edu' },
]

/** 有界量词的重复次数上限（无上界写法如 a+、a*、a{2,} 允许） */
const MAX_STUDENT_ID_REPEAT = 256

const PATTERN_ERROR_BACKREFERENCE = '正则规则不能使用反向引用（例如 \\1、\\k<name>）'
const PATTERN_ERROR_LOOKBEHIND = '正则规则不支持后行断言（例如 (?<=a)、(?<!a)）'
const PATTERN_ERROR_UNICODE_PROPERTY = '正则规则不能使用 Unicode 属性转义（例如 \\p{L}、\\P{L}）'
const PATTERN_ERROR_NESTED_QUANTIFIER = '正则规则包含嵌套量词（例如 (a+)+），可能导致性能问题，请简化写法'
const PATTERN_ERROR_REPEATED_ALTERNATION = '正则规则不能重复匹配含分支的分组（例如 (a|aa)+），可能导致性能问题，请简化写法'
const PATTERN_ERROR_CHAINED_QUANTIFIER = '正则规则包含连续的量词，请简化写法'
const PATTERN_ERROR_REPEAT_LIMIT = `正则规则中的量词重复次数不能超过 ${MAX_STUDENT_ID_REPEAT}`
const PATTERN_ERROR_REPEAT_RANGE = '正则规则中的量词范围无效（最小值不能大于最大值）'
const PATTERN_ERROR_REPEAT_FORMAT = '正则规则中的量词范围格式不正确'

type QuantifierParse =
  | { kind: 'none' }
  | { kind: 'quant'; end: number }
  | { kind: 'error'; error: string }

/** 解析位置 start 处的量词（* / + / ? / {m,n}）；未匹配时不把普通 { 当量词 */
function parseQuantifier(pattern: string, start: number): QuantifierParse {
  const ch = pattern[start]
  if (ch === '*' || ch === '+' || ch === '?') {
    let end = start + 1
    // 惰性修饰符（*? / +? / ?? / {m,n}?）合法
    if (pattern[end] === '?') end += 1
    return { kind: 'quant', end }
  }
  if (ch !== '{') return { kind: 'none' }
  const rest = pattern.slice(start)
  const matched = /^\{(\d+)(?:,(\d*))?\}/.exec(rest)
  if (!matched) {
    // 以数字或逗号开头的残缺量词（如 a{5、a{,3}）按非法量词拒绝
    if (/^\{[\d,]/.test(rest)) return { kind: 'error', error: PATTERN_ERROR_REPEAT_FORMAT }
    return { kind: 'none' }
  }
  const min = Number(matched[1])
  const hasComma = matched[2] !== undefined
  const max = hasComma ? (matched[2] === '' ? Infinity : Number(matched[2])) : min
  if (!Number.isSafeInteger(min) || min > MAX_STUDENT_ID_REPEAT) {
    return { kind: 'error', error: PATTERN_ERROR_REPEAT_LIMIT }
  }
  if (max !== Infinity) {
    if (!Number.isSafeInteger(max) || max > MAX_STUDENT_ID_REPEAT) {
      return { kind: 'error', error: PATTERN_ERROR_REPEAT_LIMIT }
    }
    if (max < min) return { kind: 'error', error: PATTERN_ERROR_REPEAT_RANGE }
  }
  let end = start + matched[0].length
  if (pattern[end] === '?') end += 1
  return { kind: 'quant', end }
}

/** 校验转义序列（位置 index 指向反斜杠）；返回中文错误或 null */
function validatePatternEscape(pattern: string, index: number): string | null {
  const next = pattern[index + 1]
  if (next === undefined) return null // 末尾裸反斜杠由 RegExp 编译报语法错误
  if (next === 'k') return PATTERN_ERROR_BACKREFERENCE
  if (next === 'p' || next === 'P') return PATTERN_ERROR_UNICODE_PROPERTY
  if (next >= '1' && next <= '9') return PATTERN_ERROR_BACKREFERENCE
  return null
}

/**
 * 保守的安全正则结构校验：拒绝可能导致灾难性回溯或行为异常的写法，
 * 包括反向引用、后行断言、Unicode 属性转义、含量词/分支的重复分组、
 * 连续量词以及过大或范围无效的有界量词。安全预设（含邮箱与 ^(?:ab)+$）均可通过。
 */
function validateSafeRegexStructure(pattern: string): string | null {
  interface Frame { hasQuantifier: boolean; hasAlternation: boolean }
  const stack: Frame[] = [{ hasQuantifier: false, hasAlternation: false }]
  const top = (): Frame => stack[stack.length - 1]!

  // 检查位置 index 是否紧跟了另一个量词（惰性 ? 已在 parseQuantifier 内消费）
  const checkChainedQuantifier = (index: number): string | null => {
    if (index >= pattern.length) return null
    const ch = pattern[index]
    if (ch !== '*' && ch !== '+' && ch !== '?' && ch !== '{') return null
    const parsed = parseQuantifier(pattern, index)
    if (parsed.kind === 'error') return parsed.error
    if (parsed.kind === 'quant') return PATTERN_ERROR_CHAINED_QUANTIFIER
    return null
  }

  let i = 0
  /** 消费简单原子之后的量词并标记当前分组含量词；返回错误或 null */
  const consumeQuantifierAfterSimpleAtom = (): string | null => {
    if (i >= pattern.length) return null
    const ch = pattern[i]
    if (ch !== '*' && ch !== '+' && ch !== '?' && ch !== '{') return null
    const parsed = parseQuantifier(pattern, i)
    if (parsed.kind === 'error') return parsed.error
    if (parsed.kind === 'none') return null
    top().hasQuantifier = true
    const chained = checkChainedQuantifier(parsed.end)
    if (chained) return chained
    i = parsed.end
    return null
  }

  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '\\') {
      const escapeError = validatePatternEscape(pattern, i)
      if (escapeError) return escapeError
      i += pattern[i + 1] === undefined ? 1 : 2
      const quantifierError = consumeQuantifierAfterSimpleAtom()
      if (quantifierError) return quantifierError
      continue
    }
    if (ch === '[') {
      let j = i + 1
      while (j < pattern.length) {
        const c = pattern[j]!
        if (c === '\\') {
          const escapeError = validatePatternEscape(pattern, j)
          if (escapeError) return escapeError
          j += pattern[j + 1] === undefined ? 1 : 2
          continue
        }
        j += 1
        if (c === ']') break
      }
      i = j
      const quantifierError = consumeQuantifierAfterSimpleAtom()
      if (quantifierError) return quantifierError
      continue
    }
    if (ch === '(') {
      let j = i + 1
      if (pattern[j] === '?') {
        j += 1
        const next = pattern[j]
        if (next === '<') {
          const after = pattern[j + 1]
          if (after === '=' || after === '!') return PATTERN_ERROR_LOOKBEHIND
          // 命名捕获组 (?<name>...)：跳过组名直到 >
          j += 1
          while (j < pattern.length && pattern[j] !== '>') j += 1
          if (j < pattern.length) j += 1
        } else if (next === ':' || next === '=' || next === '!') {
          j += 1
        } else {
          // 未识别的组前缀交由 RegExp 编译报语法错误
          j = i + 2
        }
      }
      stack.push({ hasQuantifier: false, hasAlternation: false })
      i = j
      continue
    }
    if (ch === '|') {
      top().hasAlternation = true
      i += 1
      continue
    }
    if (ch === ')') {
      const frame = stack.length > 1
        ? stack.pop()!
        : { hasQuantifier: false, hasAlternation: false }
      const parsed = parseQuantifier(pattern, i + 1)
      if (parsed.kind === 'error') return parsed.error
      if (parsed.kind === 'quant') {
        if (frame.hasQuantifier) return PATTERN_ERROR_NESTED_QUANTIFIER
        if (frame.hasAlternation) return PATTERN_ERROR_REPEATED_ALTERNATION
        top().hasQuantifier = true
        const chained = checkChainedQuantifier(parsed.end)
        if (chained) return chained
        i = parsed.end
      } else {
        if (frame.hasQuantifier) top().hasQuantifier = true
        if (frame.hasAlternation) top().hasAlternation = true
        i += 1
      }
      continue
    }
    if (ch === '*' || ch === '+' || ch === '?') {
      // 没有前置原子的裸量词属于语法错误，交给 RegExp 编译校验
      i += 1
      continue
    }
    // 普通字符 / 锚点 / 点号等单字符原子
    i += 1
    const quantifierError = consumeQuantifierAfterSimpleAtom()
    if (quantifierError) return quantifierError
  }
  return null
}

export type StudentIdPatternValidation = { ok: true; value: string } | { ok: false; error: string }

/** 校验学生标识正则：非空、长度受限、可编译、整串匹配，并拒绝明显危险的回溯结构 */
export function validateStudentIdPattern(input: unknown): StudentIdPatternValidation {
  if (typeof input !== 'string') return { ok: false, error: '正则规则必须是文本' }
  const pattern = input.trim()
  if (!pattern) return { ok: false, error: '正则规则不能为空' }
  if (pattern.length > MAX_STUDENT_ID_PATTERN_LENGTH) {
    return { ok: false, error: `正则规则不能超过 ${MAX_STUDENT_ID_PATTERN_LENGTH} 个字符` }
  }
  if (/[\r\n\u0000-\u001F\u007F]/.test(pattern)) {
    return { ok: false, error: '正则规则不能包含换行或控制字符' }
  }
  const structureError = validateSafeRegexStructure(pattern)
  if (structureError) {
    return { ok: false, error: structureError }
  }
  try {
    // 统一按整串匹配：创建者无需自己补 ^ 与 $；已带锚点也兼容
    new RegExp(`^(?:${pattern})$`)
  } catch (error) {
    return { ok: false, error: `正则语法错误：${error instanceof Error ? error.message : String(error)}` }
  }
  return { ok: true, value: pattern }
}

/** 展示提示：去首尾空白并截断；空串表示不展示 */
export function normalizeStudentIdHint(input: unknown): string | null {
  if (input === undefined || input === null) return ''
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (trimmed.length > MAX_STUDENT_ID_HINT_LENGTH) return null
  return trimmed
}

/**
 * 通用学生标识规范化：只负责去首尾空白、限制总长度与控制字符，不施加格式正则。
 * 具体系统是否接受该标识由创建者配置的 studentIdPattern 决定。
 */
export function normalizeStudentIdCandidate(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (!trimmed || trimmed.length > MAX_ENROLL_STUDENT_ID_LENGTH) return null
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null
  return trimmed
}

/** 旧版默认学号/学生标识规范化：保留给默认系统与兼容校验使用 */
export function normalizeStudentId(input: unknown): string | null {
  const candidate = normalizeStudentIdCandidate(input)
  if (!candidate) return null
  return STUDENT_ID_RE.test(candidate) ? candidate : null
}

/** 用某个正则规则测试候选学生标识（整串匹配；输入会先规范化为候选值） */
export function testStudentIdPattern(pattern: string, input: unknown): boolean {
  const validated = validateStudentIdPattern(pattern)
  if (!validated.ok) return false
  const candidate = normalizeStudentIdCandidate(input)
  if (!candidate) return false
  try {
    return new RegExp(`^(?:${validated.value})$`).test(candidate)
  } catch {
    return false
  }
}

/** 按指定规则校验并规范化学生标识；不匹配返回 null */
export function normalizeStudentIdForPattern(input: unknown, pattern: string): string | null {
  const candidate = normalizeStudentIdCandidate(input)
  if (!candidate) return null
  return testStudentIdPattern(pattern, candidate) ? candidate : null
}

/** 学生标识不合法时给学生的可读说明（优先使用创建者配置的提示） */
export function studentIdRuleErrorText(hint?: string): string {
  const trimmed = typeof hint === 'string' ? hint.trim() : ''
  return trimmed ? `学号格式不正确：${trimmed}` : '学号格式不正确，请按老师要求的格式填写'
}

/** 可选显示名：去空白 + 截断到允许长度；空串返回 undefined */
export function normalizeEnrollDisplayName(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined
  const trimmed = input.trim().slice(0, MAX_ENROLL_DISPLAY_NAME_LENGTH)
  return trimmed.length > 0 ? trimmed : undefined
}

export function normalizeEnrollTitle(input: unknown): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (!trimmed || trimmed.length > MAX_ENROLL_TITLE_LENGTH) return null
  return trimmed
}

/** 客户端生成的幂等随机串；要求足以避免日常碰撞 */
export function isValidNonce(input: unknown): input is string {
  return typeof input === 'string' && NONCE_RE.test(input)
}

export function isValidCourseId(input: unknown): input is string {
  return typeof input === 'string' && COURSE_ID_RE.test(input)
}

export function isValidCapacity(input: unknown): input is number {
  return typeof input === 'number' && Number.isInteger(input) && input >= 1 && input <= MAX_COURSE_CAPACITY
}

/** 定时开始/结束时间：正的毫秒时间戳整数 */
function isValidEnrollScheduleTime(input: unknown): input is number {
  return typeof input === 'number' && Number.isFinite(input) && Number.isInteger(input) && input > 0
}

/** 定时开始时间：正的毫秒时间戳整数 */
export function isValidEnrollStartAt(input: unknown): input is number {
  return isValidEnrollScheduleTime(input)
}

/** 定时结束时间：正的毫秒时间戳整数 */
export function isValidEnrollCloseAt(input: unknown): input is number {
  return isValidEnrollScheduleTime(input)
}

export function enrollPhaseText(phase: EnrollPhase): string {
  switch (phase) {
    case 'pending': return '未开始'
    case 'open': return '进行中'
    case 'closed': return '已结束'
    default: return '未开始'
  }
}

export function createEnrollNonce(): string {
  return makeNonce()
}

export function enrollReasonText(reason: EnrollFailureReason | undefined): string {
  switch (reason) {
    case 'FULL': return '名额已满'
    case 'DUPLICATE': return '该学生已选过这门课'
    case 'NOT_ENROLLED': return '该学生尚未选这门课'
    case 'SEATS_AVAILABLE': return '课程还有空位，请直接选课'
    case 'ALREADY_WAITING': return '已在这门课的候补队列中'
    case 'NOT_WAITING': return '你已不在这门课的候补队列中，请查看最新选课结果'
    case 'WAITLIST_FULL': return '候补队列已满'
    case 'NOT_ELIGIBLE': return '当前身份不在允许名单中，请联系课程管理员'
    case 'COURSE_NOT_FOUND': return '课程不存在'
    case 'NONCE_REUSED': return '操作已失效，请重试'
    case 'SYSTEM_NOT_FOUND': return '选课系统不存在'
    case 'IDENTITY_REQUIRED': return '请先完成身份识别'
    case 'NOT_STARTED': return '选课尚未开始'
    case 'CLOSED': return '选课已结束'
    case 'INVALID': return '操作未成功，请重试'
    default: return '操作未成功'
  }
}
