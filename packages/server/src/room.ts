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
  ensure(code: string, title?: string): RoomRecord | null {
    const normalized = normalizeShortCode(code) ?? (isValidShortCode(code) ? code.toUpperCase() : null)
    if (!normalized) return null

    const existing = this.byCode.get(normalized)
    if (existing) {
      if (title !== undefined) existing.title = title
      existing.updatedAt = Date.now()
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
    }
    this.byCode.set(normalized, record)
    this.byName.set(record.name, record)
    return record
  }

  /** 生成一个未被占用的短码 */
  allocate(title?: string): RoomRecord | null {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = randomShortCode()
      if (!this.byCode.has(code)) return this.ensure(code, title)
    }
    return null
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
      .map((r) => ({
        code: r.code,
        title: r.title,
        users: r.users,
        updatedAt: r.updatedAt,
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
