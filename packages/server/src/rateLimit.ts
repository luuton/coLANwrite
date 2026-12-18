/**
 * 应用层通用防护组件（纯内存，可注入时钟，便于测试）。
 *
 * 导出内容：
 * - TokenBucketLimiter：按 key 的令牌桶限流，支持突发 + 稳态回填、空闲清理与容量上限；
 * - FailureCooldown：按 key 统计窗口内失败次数并临时封禁（鉴权失败冷却）；
 * - ExportGate：按资源的互斥锁，供导出等耗时操作使用；
 * - FeatureGuards：把上述三者与动作阈值预设打包，供 feature-api 直接复用；
 * - rateLimitEnv：解析 RATE_LIMIT_* 环境变量。
 *
 * 环境变量（均可在构造时通过 options.env 注入，便于测试）：
 *   RATE_LIMIT_DISABLED=1                 全局关闭限流（冷却与导出互斥仍可用）
 *   RATE_LIMIT_MAX_ENTRIES=<n>            限流器条目上限（默认 10000）
 *   RATE_LIMIT_<ACTION>_PER_MIN=<n>       各动作每分钟阈值；0 表示该动作不限流
 *   RATE_LIMIT_COOLDOWN_MAX_FAILURES=<n>  冷却阈值（默认 5）
 *   RATE_LIMIT_COOLDOWN_WINDOW_MS=<ms>    冷却统计窗口（默认 60000）
 *   RATE_LIMIT_COOLDOWN_BLOCK_MS=<ms>     封禁时长（默认 300000）
 * 其中 <ACTION> 为 IDENTIFY / ENROLL / DROP / FORM_SUBMIT / CREATE / SETTINGS /
 * COLUMNS / EXPORT / OWNER_TRANSFER。
 */

/** consume 的返回：允许时附带剩余令牌数，拒绝时给出建议重试等待毫秒数 */
export type ConsumeResult =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterMs: number }

export interface TokenBucketPolicy {
  /** 突发容量（令牌数），也是单次 consume 允许的最大 cost */
  capacity: number
  /** 稳态回填速率（每秒令牌数） */
  refillPerSecond: number
}

export interface TokenBucketOptions {
  /** 未指定 resolvePolicy 时的默认突发容量，默认 30 */
  capacity?: number
  /** 未指定 resolvePolicy 时的默认回填速率（令牌/秒），默认 0.5（即 30/分钟） */
  refillPerSecond?: number
  /** 可注入时钟（毫秒），默认 Date.now */
  now?: () => number
  /** 最多保留的 key 数量，超出时淘汰最久未访问的条目，默认 10000 */
  maxEntries?: number
  /** 某个 key 已回满且超过该时长未访问则清理，默认 10 分钟 */
  idleTtlMs?: number
  /** 按 key 动态选择限流策略（FeatureGuards 用于区分不同动作） */
  resolvePolicy?: (key: string) => TokenBucketPolicy
}

interface BucketEntry {
  tokens: number
  updatedAt: number
  lastSeenAt: number
  capacity: number
  refillPerSecond: number
}

const DEFAULT_CAPACITY = 30
const DEFAULT_REFILL_PER_SECOND = 0.5
const DEFAULT_MAX_ENTRIES = 10_000
const DEFAULT_IDLE_TTL_MS = 10 * 60_000
const SWEEP_INTERVAL_MS = 30_000

function positiveNumber(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : fallback
}

export class TokenBucketLimiter {
  private readonly buckets = new Map<string, BucketEntry>()
  private readonly defaultCapacity: number
  private readonly defaultRefillPerSecond: number
  private readonly now: () => number
  private readonly maxEntries: number
  private readonly idleTtlMs: number
  private readonly resolvePolicy: ((key: string) => TokenBucketPolicy) | undefined
  private lastSweepAt: number

  // 显式字段赋值而非构造函数参数属性：Node 的 --experimental-strip-types 不支持 parameter properties
  constructor(options: TokenBucketOptions = {}) {
    this.now = options.now ?? Date.now
    this.defaultCapacity = positiveNumber(options.capacity, DEFAULT_CAPACITY)
    this.defaultRefillPerSecond = positiveNumber(options.refillPerSecond, DEFAULT_REFILL_PER_SECOND)
    this.maxEntries = positiveInt(options.maxEntries, DEFAULT_MAX_ENTRIES)
    this.idleTtlMs = positiveNumber(options.idleTtlMs, DEFAULT_IDLE_TTL_MS)
    this.resolvePolicy = options.resolvePolicy
    this.lastSweepAt = this.now()
  }

  private policyFor(key: string): TokenBucketPolicy {
    const resolved = this.resolvePolicy?.(key)
    if (!resolved) {
      return { capacity: this.defaultCapacity, refillPerSecond: this.defaultRefillPerSecond }
    }
    return {
      capacity: positiveNumber(resolved.capacity, this.defaultCapacity),
      refillPerSecond: positiveNumber(resolved.refillPerSecond, this.defaultRefillPerSecond),
    }
  }

  private refill(entry: BucketEntry, now: number): void {
    const elapsed = now - entry.updatedAt
    if (elapsed <= 0) return
    entry.tokens = Math.min(entry.capacity, entry.tokens + (elapsed * entry.refillPerSecond) / 1000)
    entry.updatedAt = now
  }

  private maybeSweep(now: number): void {
    const interval = Math.min(SWEEP_INTERVAL_MS, this.idleTtlMs)
    if (now - this.lastSweepAt < interval) return
    this.sweep(now)
  }

  /**
   * 尝试消费令牌。
   * - allowed: true 时返回扣减后的剩余整数令牌数
   * - allowed: false 时返回补足缺口所需毫秒数（至少 1）
   * cost 非法（非正数/非有限）按 1 处理；cost 大于桶容量时永远拒绝。
   */
  consume(key: string, cost = 1): ConsumeResult {
    const now = this.now()
    this.maybeSweep(now)
    const normalizedCost = typeof cost === 'number' && Number.isFinite(cost) && cost > 0 ? cost : 1

    let entry = this.buckets.get(key)
    if (entry) {
      // Map 的插入顺序充当 LRU：访问后移到末尾
      this.buckets.delete(key)
    } else {
      while (this.buckets.size >= this.maxEntries) {
        const oldest = this.buckets.keys().next().value
        if (oldest === undefined) break
        this.buckets.delete(oldest)
      }
      const policy = this.policyFor(key)
      entry = {
        tokens: policy.capacity,
        updatedAt: now,
        lastSeenAt: now,
        capacity: policy.capacity,
        refillPerSecond: policy.refillPerSecond,
      }
    }
    this.buckets.set(key, entry)

    this.refill(entry, now)
    entry.lastSeenAt = now

    if (normalizedCost > entry.capacity) {
      // 单次成本超过桶容量，永远无法满足；返回回满整桶所需时间作为提示
      const ms = (entry.capacity * 1000) / entry.refillPerSecond
      return { allowed: false, retryAfterMs: Math.max(1, Math.ceil(ms - 1e-9)) }
    }

    if (entry.tokens >= normalizedCost) {
      entry.tokens -= normalizedCost
      return { allowed: true, remaining: Math.floor(entry.tokens + 1e-9) }
    }

    const deficit = normalizedCost - entry.tokens
    const retryAfterMs = Math.max(1, Math.ceil((deficit * 1000) / entry.refillPerSecond - 1e-9))
    return { allowed: false, retryAfterMs }
  }

  /**
   * 清理空闲条目：只有「按当前时间已回满」且超过 idleTtlMs 未访问的条目才会移除，
   * 避免提前清理未回满的桶导致攻击者获得额外令牌。返回清理数量。
   */
  sweep(now = this.now()): number {
    let removed = 0
    for (const [key, entry] of this.buckets) {
      const elapsed = Math.max(0, now - entry.updatedAt)
      const tokensAtNow = Math.min(entry.capacity, entry.tokens + (elapsed * entry.refillPerSecond) / 1000)
      const full = tokensAtNow >= entry.capacity - 1e-9
      if (full && now - entry.lastSeenAt >= this.idleTtlMs) {
        this.buckets.delete(key)
        removed += 1
      }
    }
    this.lastSweepAt = now
    return removed
  }

  /** 重置指定 key 的计数；不传 key 时清空全部 */
  reset(key?: string): void {
    if (key === undefined) this.buckets.clear()
    else this.buckets.delete(key)
  }

  /** 测试与诊断用 */
  stats(): { entries: number; maxEntries: number } {
    return { entries: this.buckets.size, maxEntries: this.maxEntries }
  }
}

export interface FailureCooldownOptions {
  /** 窗口内累计多少次失败后触发封禁，默认 5 */
  maxFailures?: number
  /** 失败计数的滑动窗口（毫秒），默认 60000 */
  windowMs?: number
  /** 封禁时长（毫秒），默认 300000 */
  blockMs?: number
  /** 可注入时钟（毫秒），默认 Date.now */
  now?: () => number
  /** 超过该时长无任何记录的条目会被清理，默认 1 小时 */
  idleTtlMs?: number
  /** 最多保留的 key 数量，默认 10000 */
  maxEntries?: number
}

interface CooldownBucket {
  failures: number[]
  blockedUntil: number
  lastSeenAt: number
}

export const DEFAULT_COOLDOWN_MAX_FAILURES = 5
export const DEFAULT_COOLDOWN_WINDOW_MS = 60_000
export const DEFAULT_COOLDOWN_BLOCK_MS = 5 * 60_000
const DEFAULT_COOLDOWN_IDLE_TTL_MS = 3_600_000
const COOLDOWN_SWEEP_INTERVAL_MS = 60_000

/**
 * 失败冷却：按 key 统计滑动窗口内失败次数，达到阈值后封禁一段时间。
 * 与 AuthThrottle 语义一致，但 key 为单个字符串，且时钟可注入。
 */
export class FailureCooldown {
  private readonly buckets = new Map<string, CooldownBucket>()
  private readonly maxFailures: number
  private readonly windowMs: number
  private readonly blockMs: number
  private readonly now: () => number
  private readonly idleTtlMs: number
  private readonly maxEntries: number
  private lastSweepAt: number

  constructor(options: FailureCooldownOptions = {}) {
    this.maxFailures = positiveInt(options.maxFailures, DEFAULT_COOLDOWN_MAX_FAILURES)
    this.windowMs = positiveNumber(options.windowMs, DEFAULT_COOLDOWN_WINDOW_MS)
    this.blockMs = positiveNumber(options.blockMs, DEFAULT_COOLDOWN_BLOCK_MS)
    this.now = options.now ?? Date.now
    this.idleTtlMs = positiveNumber(options.idleTtlMs, DEFAULT_COOLDOWN_IDLE_TTL_MS)
    this.maxEntries = positiveInt(options.maxEntries, DEFAULT_MAX_ENTRIES)
    this.lastSweepAt = this.now()
  }

  private maybeSweep(now: number): void {
    const interval = Math.min(COOLDOWN_SWEEP_INTERVAL_MS, this.idleTtlMs)
    if (now - this.lastSweepAt < interval) return
    this.sweep(now)
  }

  /** 剩余封禁毫秒数；未封禁或已到期返回 0 */
  blockedFor(key: string): number {
    const now = this.now()
    this.maybeSweep(now)
    const bucket = this.buckets.get(key)
    if (!bucket || bucket.blockedUntil === 0) return 0
    const left = bucket.blockedUntil - now
    if (left <= 0) {
      bucket.blockedUntil = 0
      bucket.failures = []
      return 0
    }
    return left
  }

  /** 记录一次失败；返回是否因此进入（或刷新）封禁状态 */
  recordFailure(key: string): boolean {
    const now = this.now()
    this.maybeSweep(now)
    let bucket = this.buckets.get(key)
    if (bucket) {
      // 访问后移到 Map 末尾，容量淘汰时优先丢弃最久未访问的 key
      this.buckets.delete(key)
    } else {
      while (this.buckets.size >= this.maxEntries) {
        const oldest = this.buckets.keys().next().value
        if (oldest === undefined) break
        this.buckets.delete(oldest)
      }
      bucket = { failures: [], blockedUntil: 0, lastSeenAt: now }
    }
    this.buckets.set(key, bucket)

    bucket.lastSeenAt = now
    bucket.failures = bucket.failures.filter((t) => now - t < this.windowMs)
    bucket.failures.push(now)

    if (bucket.failures.length >= this.maxFailures) {
      bucket.blockedUntil = now + this.blockMs
      bucket.failures = []
      return true
    }
    return false
  }

  /** 成功后清空该 key 的失败记录 */
  recordSuccess(key: string): void {
    this.buckets.delete(key)
  }

  /** 清理长时间无活动的条目；返回清理数量 */
  sweep(now = this.now()): number {
    let removed = 0
    for (const [key, bucket] of this.buckets) {
      // 封禁期内即使长时间无活动也不能清理；封禁结束后再按空闲时长判断
      const activeUntil = Math.max(bucket.blockedUntil, bucket.lastSeenAt)
      if (activeUntil <= now && now - activeUntil >= this.idleTtlMs) {
        this.buckets.delete(key)
        removed += 1
      }
    }
    this.lastSweepAt = now
    return removed
  }

  /** 重置指定 key；不传 key 时清空全部 */
  reset(key?: string): void {
    if (key === undefined) this.buckets.clear()
    else this.buckets.delete(key)
  }

  /** 测试与诊断用 */
  stats(): { buckets: number } {
    return { buckets: this.buckets.size }
  }

  /** 触发封禁所需的窗口内失败次数 */
  get failureLimit(): number {
    return this.maxFailures
  }

  /** 封禁时长（毫秒） */
  get blockDurationMs(): number {
    return this.blockMs
  }

  /** 失败统计窗口（毫秒） */
  get windowDurationMs(): number {
    return this.windowMs
  }
}

/**
 * 按资源的导出互斥锁：同一 key 同时只允许一个导出任务。
 * tryAcquire 返回释放函数（幂等，重复调用安全）；已被占用时返回 null。
 */
export class ExportGate {
  private readonly active = new Set<string>()

  tryAcquire(key: string): (() => void) | null {
    if (this.active.has(key)) return null
    this.active.add(key)
    let released = false
    return () => {
      if (released) return
      released = true
      this.active.delete(key)
    }
  }

  isBusy(key: string): boolean {
    return this.active.has(key)
  }

  /** 测试与诊断用 */
  stats(): { active: number } {
    return { active: this.active.size }
  }
}

export type FeatureAction =
  | 'identify'
  | 'enroll'
  | 'drop'
  | 'formSubmit'
  | 'create'
  | 'settings'
  | 'columns'
  | 'export'
  | 'ownerTransfer'

export const FEATURE_ACTIONS: readonly FeatureAction[] = [
  'identify',
  'enroll',
  'drop',
  'formSubmit',
  'create',
  'settings',
  'columns',
  'export',
  'ownerTransfer',
]

/** 默认阈值（次/分钟），对课堂突发较宽松，可按动作覆盖 */
export const DEFAULT_FEATURE_LIMITS_PER_MINUTE: Readonly<Record<FeatureAction, number>> = {
  identify: 60,
  enroll: 120,
  drop: 120,
  formSubmit: 60,
  create: 30,
  settings: 30,
  columns: 30,
  export: 12,
  ownerTransfer: 20,
}

export const FEATURE_LIMIT_ENV_KEYS: Readonly<Record<FeatureAction, string>> = {
  identify: 'RATE_LIMIT_IDENTIFY_PER_MIN',
  enroll: 'RATE_LIMIT_ENROLL_PER_MIN',
  drop: 'RATE_LIMIT_DROP_PER_MIN',
  formSubmit: 'RATE_LIMIT_FORM_SUBMIT_PER_MIN',
  create: 'RATE_LIMIT_CREATE_PER_MIN',
  settings: 'RATE_LIMIT_SETTINGS_PER_MIN',
  columns: 'RATE_LIMIT_COLUMNS_PER_MIN',
  export: 'RATE_LIMIT_EXPORT_PER_MIN',
  ownerTransfer: 'RATE_LIMIT_OWNER_TRANSFER_PER_MIN',
}

export const RATE_LIMIT_ENV_KEYS = {
  disabled: 'RATE_LIMIT_DISABLED',
  maxEntries: 'RATE_LIMIT_MAX_ENTRIES',
  cooldownMaxFailures: 'RATE_LIMIT_COOLDOWN_MAX_FAILURES',
  cooldownWindowMs: 'RATE_LIMIT_COOLDOWN_WINDOW_MS',
  cooldownBlockMs: 'RATE_LIMIT_COOLDOWN_BLOCK_MS',
} as const

export type EnvLike = Record<string, string | undefined>

export interface RateLimitEnvConfig {
  disabled: boolean
  limitsPerMinute: Partial<Record<FeatureAction, number>>
  maxEntries?: number
  cooldown: {
    maxFailures?: number
    windowMs?: number
    blockMs?: number
  }
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const text = raw.trim()
  if (!/^\d+$/.test(text)) return undefined
  const value = Number(text)
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  const value = parseNonNegativeInt(raw)
  return value !== undefined && value > 0 ? value : undefined
}

/**
 * 解析 RATE_LIMIT_* 环境变量。
 * 非法值会被忽略（回退默认值）；动作阈值为 0 表示该动作不限流。
 */
export function rateLimitEnv(env: EnvLike = process.env): RateLimitEnvConfig {
  const limitsPerMinute: Partial<Record<FeatureAction, number>> = {}
  for (const action of FEATURE_ACTIONS) {
    const value = parseNonNegativeInt(env[FEATURE_LIMIT_ENV_KEYS[action]])
    if (value !== undefined) limitsPerMinute[action] = value
  }
  const maxEntries = parsePositiveInt(env[RATE_LIMIT_ENV_KEYS.maxEntries])
  const cooldown: RateLimitEnvConfig['cooldown'] = {}
  const maxFailures = parsePositiveInt(env[RATE_LIMIT_ENV_KEYS.cooldownMaxFailures])
  if (maxFailures !== undefined) cooldown.maxFailures = maxFailures
  const windowMs = parsePositiveInt(env[RATE_LIMIT_ENV_KEYS.cooldownWindowMs])
  if (windowMs !== undefined) cooldown.windowMs = windowMs
  const blockMs = parsePositiveInt(env[RATE_LIMIT_ENV_KEYS.cooldownBlockMs])
  if (blockMs !== undefined) cooldown.blockMs = blockMs

  const result: RateLimitEnvConfig = {
    disabled: env[RATE_LIMIT_ENV_KEYS.disabled] === '1',
    limitsPerMinute,
    cooldown,
  }
  if (maxEntries !== undefined) result.maxEntries = maxEntries
  return result
}

export interface FeatureGuardOptions {
  /** 注入环境变量，默认 process.env */
  env?: EnvLike
  /** 全局关闭动作限流（冷却与导出互斥仍可用） */
  disabled?: boolean
  /** 按动作覆盖默认阈值（次/分钟；0 表示该动作不限流）；优先级高于环境变量 */
  limitsPerMinute?: Partial<Record<FeatureAction, number>>
  maxEntries?: number
  idleTtlMs?: number
  now?: () => number
  cooldown?: Partial<FailureCooldownOptions>
  exportGate?: ExportGate
}

export interface ResolvedFeatureGuardConfig {
  disabled: boolean
  limitsPerMinute: Record<FeatureAction, number>
  maxEntries: number
  idleTtlMs: number
  cooldown: {
    maxFailures: number
    windowMs: number
    blockMs: number
  }
}

const DEFAULT_GUARD_MAX_ENTRIES = 10_000
const DEFAULT_GUARD_IDLE_TTL_MS = 10 * 60_000

/** 生成限流 key：`<action>|<identifier>`，identifier 可以是 IP、IP|系统码等 */
export function featureGuardKey(action: FeatureAction, identifier: string): string {
  return `${action}|${identifier}`
}

/**
 * 功能接口防护集合。
 *
 * 用法（feature-api 集成示例）：
 *   const guards = createFeatureGuards()
 *   const r = guards.consume('identify', `${ip}|${systemId}`)
 *   if (!r.allowed) { 响应 429，带 Retry-After: Math.ceil(r.retryAfterMs / 1000) }
 *
 * 鉴权失败类接口可配合 guards.cooldown：
 *   const wait = guards.cooldown.blockedFor(`owner|${ip}|${id}`)
 *   guards.cooldown.recordFailure(key) / recordSuccess(key)
 *
 * 导出接口可配合 guards.exportGate：
 *   const release = guards.exportGate.tryAcquire(`${kind}|${id}`)
 *   if (!release) 响应 409/429；finally { release() }
 */
export class FeatureGuards {
  readonly config: ResolvedFeatureGuardConfig
  readonly limiter: TokenBucketLimiter
  readonly cooldown: FailureCooldown
  readonly exportGate: ExportGate

  constructor(options: FeatureGuardOptions = {}) {
    const envConfig = rateLimitEnv(options.env ?? process.env)

    const limits: Record<FeatureAction, number> = { ...DEFAULT_FEATURE_LIMITS_PER_MINUTE }
    for (const action of FEATURE_ACTIONS) {
      const fromEnv = envConfig.limitsPerMinute[action]
      if (fromEnv !== undefined) limits[action] = fromEnv
      const fromOptions = options.limitsPerMinute?.[action]
      if (fromOptions !== undefined && Number.isFinite(fromOptions) && fromOptions >= 0) {
        limits[action] = Math.floor(fromOptions)
      }
    }

    const maxEntries = positiveInt(
      options.maxEntries ?? envConfig.maxEntries,
      DEFAULT_GUARD_MAX_ENTRIES
    )
    const idleTtlMs = positiveNumber(options.idleTtlMs, DEFAULT_GUARD_IDLE_TTL_MS)

    const cooldownMaxFailures = positiveInt(
      options.cooldown?.maxFailures ?? envConfig.cooldown.maxFailures,
      DEFAULT_COOLDOWN_MAX_FAILURES
    )
    const cooldownWindowMs = positiveNumber(
      options.cooldown?.windowMs ?? envConfig.cooldown.windowMs,
      DEFAULT_COOLDOWN_WINDOW_MS
    )
    const cooldownBlockMs = positiveNumber(
      options.cooldown?.blockMs ?? envConfig.cooldown.blockMs,
      DEFAULT_COOLDOWN_BLOCK_MS
    )

    const now = options.now ?? Date.now

    this.config = {
      disabled: options.disabled ?? envConfig.disabled,
      limitsPerMinute: limits,
      maxEntries,
      idleTtlMs,
      cooldown: {
        maxFailures: cooldownMaxFailures,
        windowMs: cooldownWindowMs,
        blockMs: cooldownBlockMs,
      },
    }

    this.exportGate = options.exportGate ?? new ExportGate()
    this.cooldown = new FailureCooldown({
      maxFailures: cooldownMaxFailures,
      windowMs: cooldownWindowMs,
      blockMs: cooldownBlockMs,
      now: options.cooldown?.now ?? now,
      idleTtlMs: options.cooldown?.idleTtlMs,
      maxEntries: options.cooldown?.maxEntries ?? maxEntries,
    })
    this.limiter = new TokenBucketLimiter({
      capacity: DEFAULT_FEATURE_LIMITS_PER_MINUTE.create,
      refillPerSecond: DEFAULT_FEATURE_LIMITS_PER_MINUTE.create / 60,
      now,
      maxEntries,
      idleTtlMs,
      resolvePolicy: (key: string) => this.policyForKey(key),
    })
  }

  private policyForKey(key: string): TokenBucketPolicy {
    const separator = key.indexOf('|')
    const action = (separator >= 0 ? key.slice(0, separator) : key) as FeatureAction
    const configured = Object.prototype.hasOwnProperty.call(this.config.limitsPerMinute, action)
      ? this.config.limitsPerMinute[action]
      : DEFAULT_FEATURE_LIMITS_PER_MINUTE.create
    const perMinute = configured > 0 ? configured : 1
    // 突发容量 = 每分钟阈值，回填速率 = 阈值/60 秒，课堂集中操作可一次性通过
    return { capacity: perMinute, refillPerSecond: perMinute / 60 }
  }

  /**
   * 对动作限流。
   * identifier 应包含调用方身份（例如 `${ip}` 或 `${ip}|${systemId}`）。
   */
  consume(action: FeatureAction, identifier: string, cost = 1): ConsumeResult {
    if (this.config.disabled) return { allowed: true, remaining: Number.MAX_SAFE_INTEGER }
    if (this.config.limitsPerMinute[action] <= 0) {
      return { allowed: true, remaining: Number.MAX_SAFE_INTEGER }
    }
    return this.limiter.consume(featureGuardKey(action, identifier), cost)
  }

  /** 清空指定动作+身份的限流计数 */
  resetRateLimit(action: FeatureAction, identifier: string): void {
    this.limiter.reset(featureGuardKey(action, identifier))
  }

  /** 清空全部限流与冷却状态（测试/维护用） */
  resetAll(): void {
    this.limiter.reset()
    this.cooldown.reset()
  }
}

/** 便捷工厂，等价于 new FeatureGuards(options) */
export function createFeatureGuards(options: FeatureGuardOptions = {}): FeatureGuards {
  return new FeatureGuards(options)
}
