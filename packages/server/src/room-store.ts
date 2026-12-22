import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { isRoomKind, isValidShortCode } from '@colanwrite/shared/protocol'
import { looksLikeCollectDocumentName } from '@colanwrite/shared/collect'
import type { RoomRecord } from './room.ts'
import { logger } from './logger.ts'

const log = logger.child('store')

export type StoredRoom = Omit<RoomRecord, 'users'>

const RENAME_RETRY_DELAYS_MS = [10, 20, 40, 80] as const
const waitState = new Int32Array(new SharedArrayBuffer(4))

/** Windows 的目标文件可能被其他进程短暂占用，只重试原子替换这一步。 */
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
      // 目录占位等明确的结构错误无需等待，检查失败也保留原 rename 错误。
      try {
        if (statSync(target, { throwIfNoEntry: false })?.isDirectory()) throw error
      } catch {
        throw error
      }
      log.debug('rename-retry', { attempt: attempt + 1, code, delayMs: delay })
      // save 与 RoomRegistry 的内存回滚保持同步，重试最多额外等待 150ms。
      // 其他进程可在等待期间释放句柄，不依赖当前事件循环的定时器。
      Atomics.wait(waitState, 0, 0, delay)
    }
  }
}

/**
 * 独占临时文件写入并 fsync 后同目录原子替换。
 * 替换失败时保留目标旧文件并清理临时文件；沿用 replaceFileSync 的 Windows 重试语义。
 */
export function atomicWriteFileSync(
  target: string,
  data: string | Uint8Array,
  options: { mode?: number } = {},
): void {
  const tempPath = `${target}.${randomUUID()}.tmp`
  let fd: number | undefined
  let ownsTemp = false
  try {
    fd = openSync(tempPath, 'wx', options.mode ?? 0o600)
    ownsTemp = true
    writeFileSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    // 写完并刷盘后才覆盖旧版本，失败时保留旧文件。
    replaceFileSync(tempPath, target)
    ownsTemp = false
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* 保留原始错误 */ }
    }
    if (ownsTemp) {
      try { unlinkSync(tempPath) } catch { /* 清理失败不覆盖原错误，不删除旧文件 */ }
    }
  }
}

/** 持久化失败时不能降级成空注册表，否则原有口令与归属会丢失。 */
export class RoomPersistenceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'RoomPersistenceError'
  }
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function nullableTimestamp(value: unknown): value is number | null {
  return value === null || timestamp(value)
}

function digest(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value))
}

const ROOM_STORE_VERSION = 3

function parseRoom(value: unknown, version: number): StoredRoom {
  if (!value || typeof value !== 'object') throw new Error('房间记录格式不正确')
  const room = value as Record<string, unknown>
  // 版本 1 没有 kind 字段，按普通文档处理；一旦出现就必须是合法值。
  const kind = room.kind === undefined ? (version === 1 ? 'doc' : undefined) : room.kind
  // 版本 1/2 没有 unlisted 字段，按公开在房间列表处理；版本 3 起必须显式保存。
  const unlisted = room.unlisted === undefined ? (version < 3 ? false : undefined) : room.unlisted
  if (
    typeof room.code !== 'string' || !isValidShortCode(room.code) ||
    room.code !== room.code.toUpperCase() || room.name !== room.code ||
    typeof room.title !== 'string' || room.title.length > 80 ||
    !isRoomKind(kind) ||
    typeof unlisted !== 'boolean' ||
    !timestamp(room.createdAt) || !timestamp(room.updatedAt) ||
    !nullableTimestamp(room.idleSince) || !nullableTimestamp(room.closedAt) ||
    !digest(room.passwordHash) || !digest(room.ownerHash) ||
    typeof room.closed !== 'boolean' ||
    (room.closed && room.closedAt === null) || (!room.closed && room.closedAt !== null)
  ) throw new Error('房间记录格式不正确')

  return {
    code: room.code,
    name: room.code,
    title: room.title,
    kind,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    idleSince: room.idleSince,
    passwordHash: room.passwordHash,
    ownerHash: room.ownerHash,
    unlisted,
    closed: room.closed,
    closedAt: room.closedAt,
  }
}

/**
 * 注册表与 Y.Doc 存在同一数据目录中，但各自独立落盘。
 * 构造函数不访问文件；只有显式启用持久化才会读写。
 */
export class FileRoomStore {
  readonly filePath: string

  constructor(filePath: string) {
    this.filePath = resolve(filePath)
  }

  load(): StoredRoom[] {
    try {
      const data = JSON.parse(readFileSync(this.filePath, 'utf8')) as Record<string, unknown> | null
      const version = data?.version
      const rawRooms = data?.rooms
      if ((version !== 1 && version !== 2 && version !== ROOM_STORE_VERSION) ||
          !Array.isArray(rawRooms) || rawRooms.length > 500) {
        throw new Error('房间注册表版本或格式不支持')
      }
      const rooms = rawRooms.map((room) => parseRoom(room, version))
      if (new Set(rooms.map((room) => room.code)).size !== rooms.length) {
        throw new Error('房间注册表包含重复短码')
      }
      return rooms
    } catch (cause) {
      // existsSync 也会在访问失败时返回 false。只把真正不存在当成空表，
      // 避免启用持久化时将一次读权限故障误判为全新数据目录。
      if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return []
      throw new RoomPersistenceError('无法读取房间注册表；请保留原文件并检查数据目录', { cause })
    }
  }

  save(rooms: Iterable<RoomRecord>): void {
    try {
      // 显式选字段，在线人数和未来新增的连接状态不得被写入文件。
      const entries: StoredRoom[] = [...rooms].map(({ users: _users, ...room }) => parseRoom(room, ROOM_STORE_VERSION))
      mkdirSync(dirname(this.filePath), { recursive: true })
      atomicWriteFileSync(
        this.filePath,
        JSON.stringify({ version: ROOM_STORE_VERSION, rooms: entries }) + '\n',
        { mode: 0o600 },
      )
    } catch (cause) {
      const native = cause as NodeJS.ErrnoException | undefined
      const detail = [native?.code, native?.syscall].filter(Boolean).join(' / ')
      throw new RoomPersistenceError(
        `无法保存房间注册表${detail ? `（${detail}）` : ''}；请检查数据目录是否可写或文件是否被占用`,
        { cause },
      )
    }
  }

  /** 避开已回收/旧版本留下的文档，防止短码复用时恢复旧内容。 */
  hasDocument(code: string): boolean {
    try {
      statSync(join(dirname(this.filePath), `${encodeURIComponent(code)}.ydoc`))
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw new RoomPersistenceError('无法确认房间文档是否存在', { cause: error })
    }
  }

  orphanedDocuments(knownCodes: Set<string>): number {
    const dir = dirname(this.filePath)
    if (!existsSync(dir)) return 0
    return readdirSync(dir).filter((name) => {
      if (!name.endsWith('.ydoc')) return false
      try {
        const docName = decodeURIComponent(name.slice(0, -5))
        // 收集表分片文档由自己的索引管理，不算房间孤儿文档
        if (looksLikeCollectDocumentName(docName)) return false
        return !knownCodes.has(docName)
      } catch { return true }
    }).length
  }
}
