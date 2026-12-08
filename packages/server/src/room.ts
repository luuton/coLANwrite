import { randomShortCode, isValidShortCode, normalizeShortCode } from '@colanwrite/shared/protocol'
import type { RoomSummary } from '@colanwrite/shared/protocol'

export interface RoomRecord {
  code: string
  /** 实际的 CRDT 文档名，与短码解耦 */
  name: string
  title: string
  createdAt: number
  updatedAt: number
  /** 最后一个连接断开的时间，用于回收 */
  idleSince: number | null
  users: number
  /**
   * 房间口令的摘要（hex）。null 表示公开房间。
   * 只存摘要不存明文，见 shared/roomAuth.ts 的说明。
   */
  passwordHash: string | null
  /**
   * 创建者凭证的摘要（SHA-256 hex）。用于「只能关闭自己创建的房间」。
   * null 表示通过匿名方式进入（未走创建流程），此类房间不可被关闭。
   */
  ownerHash: string | null
  /** 房间是否已被创建者关闭；关闭后拒绝新连接 */
  closed: boolean
  /** 关闭时间 */
  closedAt: number | null
}

/** 房间超过该时长无人，可被回收 */
const IDLE_TTL_MS = 30 * 60 * 1000
const MAX_ROOMS = 500

/**
 * 短码 <-> 房间 注册表。
 * 纯内存态：P2P 方案不需要它，服务端方案用它支撑 /api/rooms 与短码加入。
 */
export class RoomRegistry {
  private byCode = new Map<string, RoomRecord>()
  private byName = new Map<string, RoomRecord>()

  /** 取或创建房间；短码就是对外标识 */
  ensure(
    code: string,
    title?: string,
    passwordHash: string | null = null,
    ownerHash: string | null = null
  ): RoomRecord | null {
    const normalized = normalizeShortCode(code) ?? (isValidShortCode(code) ? code.toUpperCase() : null)
    if (!normalized) return null

    const existing = this.byCode.get(normalized)
    if (existing) {
      if (title !== undefined) existing.title = title
      existing.updatedAt = Date.now()
      // 已有房间不因后续访问而改变口令：只有创建时能设定
      return existing
    }

    if (this.byCode.size >= MAX_ROOMS) this.sweep()
    if (this.byCode.size >= MAX_ROOMS) return null

    const record: RoomRecord = {
      code: normalized,
      // 文档名直接使用短码。
      // 之前用 `room-${code}` 前缀，导致前端的房间标识与服务端注册表的键不一致，
      // 在线人数永远对不上（实测发现）。统一成短码后两端天然一致。
      name: normalized,
      title: title ?? `房间 ${normalized}`,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      idleSince: null,
      users: 0,
      // 使用传入的摘要，而不是写死 null——否则创建时的口令会被丢弃
      passwordHash,
      ownerHash,
      closed: false,
      closedAt: null,
    }
    this.byCode.set(normalized, record)
    this.byName.set(record.name, record)
    return record
  }

  /** 生成一个未被占用的短码 */
  allocate(
    title?: string,
    passwordHash: string | null = null,
    ownerHash: string | null = null
  ): RoomRecord | null {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = randomShortCode()
      if (!this.byCode.has(code)) return this.ensure(code, title, passwordHash, ownerHash)
    }
    return null
  }

  /** 取房间记录（只读用途） */
  get(code: string): RoomRecord | undefined {
    const normalized = normalizeShortCode(code) ?? (isValidShortCode(code) ? code.toUpperCase() : null)
    return normalized ? this.byCode.get(normalized) : undefined
  }

  /** 房间是否已被创建者关闭 */
  isClosed(name: string): boolean {
    return this.byName.get(name)?.closed === true
  }

  /**
   * 关闭房间：标记为已关闭并清空口令，阻止后续连接。
   * 不立即删除记录，便于短时间内仍能给出「房间已关闭」的明确提示。
   */
  close(name: string): boolean {
    const r = this.byName.get(name)
    if (!r || r.closed) return false
    r.closed = true
    r.closedAt = Date.now()
    r.users = 0
    r.idleSince = Date.now()
    return true
  }

  /** 修改房间标题；返回 false 表示房间不存在 */
  setTitle(name: string, title: string): boolean {
    const r = this.byName.get(name)
    if (!r) return false
    r.title = title.slice(0, 80)
    r.updatedAt = Date.now()
    return true
  }

  /** 彻底移除房间（关闭后由回收流程调用） */
  remove(name: string): boolean {
    const r = this.byName.get(name)
    if (!r) return false
    this.byName.delete(name)
    this.byCode.delete(r.code)
    return true
  }

  /** 设置房间口令摘要（创建后可改） */
  setPassword(name: string, hash: string | null): boolean {
    const r = this.byName.get(name)
    if (!r) return false
    r.passwordHash = hash
    r.updatedAt = Date.now()
    return true
  }

  /** 取房间口令摘要；房间不存在或公开时返回 null */
  passwordOf(name: string): string | null {
    return this.byName.get(name)?.passwordHash ?? null
  }

  /** 房间是否存在 */
  has(name: string): boolean {
    return this.byName.has(name)
  }

  byRoomName(name: string): RoomRecord | undefined {
    return this.byName.get(name)
  }

  /** 由文档名反查短码 */
  codeOf(name: string): string | undefined {
    return this.byName.get(name)?.code
  }

  setUsers(name: string, users: number): void {
    const r = this.byName.get(name)
    if (!r) return
    r.users = users
    r.updatedAt = Date.now()
    r.idleSince = users === 0 ? Date.now() : null
  }

  list(): RoomSummary[] {
    return [...this.byCode.values()]
      // 已关闭的房间不再出现在公开列表里
      .filter((r) => !r.closed)
      .map((r) => ({
        code: r.code,
        title: r.title,
        users: r.users,
        updatedAt: r.updatedAt,
        hasPassword: r.passwordHash !== null,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 管理面板用：包含已关闭房间，附归属与状态 */
  adminList(): Array<RoomSummary & { closed: boolean; createdAt: number; closedAt: number | null; hasOwner: boolean }> {
    return [...this.byCode.values()]
      .map((r) => ({
        code: r.code,
        title: r.title,
        users: r.users,
        updatedAt: r.updatedAt,
        hasPassword: r.passwordHash !== null,
        closed: r.closed,
        createdAt: r.createdAt,
        closedAt: r.closedAt,
        hasOwner: r.ownerHash !== null,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 回收长时间空闲的房间（不删除数据文件，仅释放注册表） */
  sweep(now = Date.now()): number {
    let removed = 0
    for (const [code, r] of this.byCode) {
      if (r.idleSince !== null && now - r.idleSince > IDLE_TTL_MS) {
        this.byCode.delete(code)
        this.byName.delete(r.name)
        removed++
      }
    }
    return removed
  }
}

export const registry = new RoomRegistry()
