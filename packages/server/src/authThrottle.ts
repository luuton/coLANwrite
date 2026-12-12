/**
 * 鉴权失败限流。
 *
 * 为什么需要：房间口令的校验在 onAuthenticate 里做，
 * Hocuspocus 对失败不做任何计数——攻击者可以每秒尝试无数次。
 * Nginx 的 limit_req 能缓解，但它是按 IP 的通用限流，
 * 且一旦部署时忘了配就完全失效。
 *
 * 这里做应用层的最小防护：同一 IP 对同一房间连续失败，
 * 超过阈值后在窗口期内直接拒绝（即使口令正确）。
 *
 * 设计要点：
 * - 滑动窗口计数，不是永久封禁，避免误伤
 * - 按 `${ip}|${room}` 分组，不同房间互不影响
 * - 定期清理过期条目，防止内存无限增长
 * - 阈值与窗口可通过环境变量调整
 */

interface Bucket {
  /** 最近失败的时间戳（毫秒） */
  failures: number[]
  /** 封禁到期时间；0 表示未封禁 */
  blockedUntil: number
}

const DEFAULT_MAX_FAILURES = 5
const DEFAULT_WINDOW_MS = 60_000       // 1 分钟内累计
const DEFAULT_BLOCK_MS = 5 * 60_000    // 封禁 5 分钟

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export class AuthThrottle {
  private buckets = new Map<string, Bucket>()
  private lastSweep = Date.now()

  private readonly maxFailures: number
  private readonly windowMs: number
  private readonly blockMs: number

  // 显式赋值而非构造函数参数属性：
  // Node 的 --experimental-strip-types 不支持 parameter properties
  constructor(
    maxFailures = envInt('AUTH_MAX_FAILURES', DEFAULT_MAX_FAILURES),
    windowMs = envInt('AUTH_WINDOW_MS', DEFAULT_WINDOW_MS),
    blockMs = envInt('AUTH_BLOCK_MS', DEFAULT_BLOCK_MS)
  ) {
    this.maxFailures = maxFailures
    this.windowMs = windowMs
    this.blockMs = blockMs
  }

  private key(ip: string, room: string): string {
    return `${ip}|${room}`
  }

  /**
   * 是否可以尝试鉴权。
   * 被封禁时返回剩余毫秒数，否则返回 0。
   */
  blockedFor(ip: string, room: string): number {
    this.maybeSweep()
    const b = this.buckets.get(this.key(ip, room))
    if (!b || b.blockedUntil === 0) return 0
    const left = b.blockedUntil - Date.now()
    if (left <= 0) {
      // 封禁到期，清空重新计数
      b.blockedUntil = 0
      b.failures = []
      return 0
    }
    return left
  }

  /** 记录一次失败；返回是否因此进入封禁状态 */
  recordFailure(ip: string, room: string): boolean {
    const k = this.key(ip, room)
    const now = Date.now()
    let b = this.buckets.get(k)
    if (!b) {
      b = { failures: [], blockedUntil: 0 }
      this.buckets.set(k, b)
    }
    // 只保留窗口内的失败
    b.failures = b.failures.filter((t) => now - t < this.windowMs)
    b.failures.push(now)

    if (b.failures.length >= this.maxFailures) {
      b.blockedUntil = now + this.blockMs
      b.failures = []
      return true
    }
    return false
  }

  /** 成功后清空该分组的失败记录 */
  recordSuccess(ip: string, room: string): void {
    this.buckets.delete(this.key(ip, room))
  }

  /** 定期清理：超过一小时无活动的条目直接移除 */
  private maybeSweep(): void {
    const now = Date.now()
    if (now - this.lastSweep < 60_000) return
    this.lastSweep = now
    for (const [k, b] of this.buckets) {
      const idle = b.blockedUntil > 0
        ? b.blockedUntil
        : (b.failures.length > 0 ? b.failures[b.failures.length - 1]! : 0)
      if (idle === 0 || now - idle > 3_600_000) this.buckets.delete(k)
    }
  }

  /** 测试与诊断用 */
  stats(): { buckets: number } {
    return { buckets: this.buckets.size }
  }

  /** 触发封禁时写入日志的时长（毫秒） */
  get blockDurationMs(): number {
    return this.blockMs
  }

  /** 触发封禁所需的窗口内失败次数 */
  get failureLimit(): number {
    return this.maxFailures
  }
}

/** 全局单例：整个进程共享，避免多实例各自计数 */
export const authThrottle = new AuthThrottle()
