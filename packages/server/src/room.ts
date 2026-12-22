import { randomShortCode, isValidShortCode, normalizeShortCode } from '@colanwrite/shared/protocol'
import type { RoomKind, RoomSummary } from '@colanwrite/shared/protocol'
import { FileRoomStore } from './room-store.ts'

export interface RoomRecord {
  code: string
  /** 实际的 CRDT 文档名，与短码解耦 */
  name: string
  title: string
  /** 房间类型在创建时确定，之后不可更改 */
  kind: RoomKind
  createdAt: number
  updatedAt: number
  /**
   * 空闲开始时间，用于回收。
   * 在线期间为 null；最后一个连接断开后更新为断开时间。
   * 从未连接过的房间保持 null，由 sweep 按 createdAt 计算空闲时长。
   */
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
  /** 是否不在公开房间列表中显示；仍可通过短码或邀请链接加入 */
  unlisted: boolean
  /** 房间是否已被创建者关闭；关闭后拒绝新连接 */
  closed: boolean
  /** 关闭时间 */
  closedAt: number | null
}

/** 没有正文的房间超过该空闲时长后可回收。 */
export const ROOM_IDLE_TTL_MS = 30 * 60 * 1000
/** 注册表房间数量上限；达到上限时创建前会先 sweep 回收空闲房间 */
export const ROOM_MAX_COUNT = 500

/**
 * 短码 <-> 房间 注册表。
 * 默认纯内存。完整服务启动时显式启用持久化，测试与 P2P 不会触碰真实数据。
 */
export class RoomRegistry {
  private byCode = new Map<string, RoomRecord>()
  private byName = new Map<string, RoomRecord>()
  private store: FileRoomStore | null = null

  /** 必须在监听前调用；损坏的元数据不能被静默覆盖成空注册表。 */
  enablePersistence(filePath: string): { restored: number; orphanedDocuments: number } {
    if (this.store || this.byCode.size > 0) {
      throw new Error('请在创建房间和启动监听前启用房间持久化')
    }
    const store = new FileRoomStore(filePath)
    const now = Date.now()
    const rooms = store.load().map((room): RoomRecord => ({
      ...room,
      users: 0,
      // 重启前仍在线的房间从现在开始计空闲，不继承已失效的在线人数。
      idleSince: room.idleSince ?? now,
    }))
    const orphanedDocuments = store.orphanedDocuments(new Set(rooms.map((room) => room.code)))
    // 同时检查写权限。写入成功后才安装新状态，失败时保持原对象不变。
    store.save(rooms)
    this.byCode = new Map(rooms.map((room) => [room.code, room]))
    this.byName = new Map(rooms.map((room) => [room.name, room]))
    this.store = store
    return { restored: rooms.length, orphanedDocuments }
  }

  private persist(): void {
    this.store?.save(this.byCode.values())
  }

  /** 保留记录对象的引用；磁盘失败时 API 不能返回一个只存在于内存的成功状态。 */
  private update(room: RoomRecord, change: () => void): void {
    const before = { ...room }
    change()
    try { this.persist() } catch (error) {
      Object.assign(room, before)
      throw error
    }
  }

  /** 取或创建房间；短码就是对外标识 */
  ensure(
    code: string,
    title?: string,
    passwordHash: string | null = null,
    ownerHash: string | null = null,
    kind: RoomKind = 'doc',
    unlisted = false
  ): RoomRecord | null {
    const normalized = normalizeShortCode(code) ?? (isValidShortCode(code) ? code.toUpperCase() : null)
    if (!normalized) return null

    const existing = this.byCode.get(normalized)
    if (existing) {
      const nextTitle = title?.slice(0, 80)
      if (nextTitle !== undefined && nextTitle !== existing.title) {
        this.update(existing, () => {
          existing.title = nextTitle
          existing.updatedAt = Date.now()
        })
      } else {
        // 连接建立时经常调用 ensure，刷新活动时间不值得重写整个注册表。
        existing.updatedAt = Date.now()
      }
      // 已有房间不因后续访问而改变口令：只有创建时能设定
      return existing
    }

    if (this.byCode.size >= ROOM_MAX_COUNT) this.sweep()
    if (this.byCode.size >= ROOM_MAX_COUNT) return null
    // 旧文档无法推断口令/归属，不能自动重建成一个公开房间。
    if (this.store?.hasDocument(normalized)) return null

    const record: RoomRecord = {
      code: normalized,
      // 文档名直接使用短码。
      // 之前用 `room-${code}` 前缀，导致前端的房间标识与服务端注册表的键不一致，
      // 在线人数永远对不上（实测发现）。统一成短码后两端天然一致。
      name: normalized,
      title: title?.slice(0, 80) ?? `房间 ${normalized}`,
      kind,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      idleSince: null,
      users: 0,
      // 使用传入的摘要，而不是写死 null——否则创建时的口令会被丢弃
      passwordHash,
      ownerHash,
      unlisted,
      closed: false,
      closedAt: null,
    }
    this.byCode.set(normalized, record)
    this.byName.set(record.name, record)
    try { this.persist() } catch (error) {
      this.byCode.delete(normalized)
      this.byName.delete(record.name)
      throw error
    }
    return record
  }

  /** 生成一个未被占用的短码 */
  allocate(
    title?: string,
    passwordHash: string | null = null,
    ownerHash: string | null = null,
    /** 其他命名空间（收集表/选课系统）已占用的短码也必须避开 */
    isTaken?: (code: string) => boolean,
    /** 创建时的房间类型，默认普通文档房间 */
    kind: RoomKind = 'doc',
    /** 创建时选择不在公开房间列表中显示 */
    unlisted = false
  ): RoomRecord | null {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = randomShortCode()
      if (!this.byCode.has(code) && !this.store?.hasDocument(code) && !isTaken?.(code)) {
        return this.ensure(code, title, passwordHash, ownerHash, kind, unlisted)
      }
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
   * 关闭房间：持久化关闭状态，阻止后续连接。
   * 不立即删除记录，便于短时间内仍能给出「房间已关闭」的明确提示。
   */
  close(name: string): boolean {
    const r = this.byName.get(name)
    if (!r || r.closed) return false
    this.update(r, () => {
      r.closed = true
      r.closedAt = Date.now()
      r.users = 0
      r.idleSince = Date.now()
    })
    return true
  }

  /** 修改房间标题；返回 false 表示房间不存在 */
  setTitle(name: string, title: string): boolean {
    const r = this.byName.get(name)
    if (!r) return false
    this.update(r, () => {
      r.title = title.slice(0, 80)
      r.updatedAt = Date.now()
    })
    return true
  }

  /** 彻底移除房间（关闭后由回收流程调用） */
  remove(name: string): boolean {
    const r = this.byName.get(name)
    if (!r) return false
    this.byName.delete(name)
    this.byCode.delete(r.code)
    try { this.persist() } catch (error) {
      this.byCode.set(r.code, r)
      this.byName.set(name, r)
      throw error
    }
    return true
  }

  /**
   * 删除流程中途失败时恢复原记录并落盘；写盘失败回滚内存，避免内存与磁盘不一致。
   */
  restore(record: RoomRecord): boolean {
    if (this.byCode.has(record.code) || this.byName.has(record.name)) return false
    this.byCode.set(record.code, record)
    this.byName.set(record.name, record)
    try {
      this.persist()
    } catch (error) {
      this.byCode.delete(record.code)
      this.byName.delete(record.name)
      throw error
    }
    return true
  }

  /** 设置房间口令摘要（创建后可改） */
  setPassword(name: string, hash: string | null): boolean {
    const r = this.byName.get(name)
    if (!r) return false
    this.update(r, () => {
      r.passwordHash = hash
      r.updatedAt = Date.now()
    })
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

  /** 旧文档缺少原口令/归属时，即便允许匿名建房也不能将它当公开房间恢复。 */
  hasOrphanedDocument(name: string): boolean {
    return !this.byName.has(name) && (this.store?.hasDocument(name) ?? false)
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
    // 在线状态由连接回调高频更新；只在内存中维护，不能阻塞或使断开钩子失败。
    // 下次元数据变更时会顺带保存活动时间；重启后旧连接一律视为离线。
    r.users = users
    r.updatedAt = Date.now()
    r.idleSince = users === 0 ? Date.now() : null
  }

  list(): RoomSummary[] {
    return [...this.byCode.values()]
      // 已关闭或选择不公开的房间不再出现在公开列表里
      .filter((r) => !r.closed && !r.unlisted)
      .map((r) => ({
        code: r.code,
        title: r.title,
        kind: r.kind,
        users: r.users,
        updatedAt: r.updatedAt,
        hasPassword: r.passwordHash !== null,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 管理面板用：包含已关闭与不公开房间，附归属与状态 */
  adminList(): Array<RoomSummary & {
    closed: boolean
    createdAt: number
    closedAt: number | null
    hasOwner: boolean
    unlisted: boolean
  }> {
    return [...this.byCode.values()]
      .map((r) => ({
        code: r.code,
        title: r.title,
        kind: r.kind,
        users: r.users,
        updatedAt: r.updatedAt,
        hasPassword: r.passwordHash !== null,
        closed: r.closed,
        createdAt: r.createdAt,
        closedAt: r.closedAt,
        hasOwner: r.ownerHash !== null,
        unlisted: r.unlisted,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 回收空闲的空房间。已落盘的文档及其归属信息保留，等待显式删除。 */
  sweep(now = Date.now(), keepDocument?: (name: string) => boolean): number {
    const removed: RoomRecord[] = []
    for (const r of this.byCode.values()) {
      // 在线房间 idleSince=null 且 users>0，不回收；创建后从未使用过的房间从 createdAt 起算。
      const idleStart = r.idleSince ?? (r.users === 0 ? r.createdAt : null)
      if (r.users > 0 || idleStart === null || now - idleStart <= ROOM_IDLE_TTL_MS) continue
      if (this.store?.hasDocument(r.name) || keepDocument?.(r.name)) continue
      removed.push(r)
    }
    if (removed.length > 0) {
      for (const room of removed) {
        this.byCode.delete(room.code)
        this.byName.delete(room.name)
      }
      try { this.persist() } catch (error) {
        for (const room of removed) {
          this.byCode.set(room.code, room)
          this.byName.set(room.name, room)
        }
        throw error
      }
    }
    return removed.length
  }
}

export const registry = new RoomRegistry()
