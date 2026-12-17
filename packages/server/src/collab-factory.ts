import { createRequire } from 'node:module'
import { parseToken, verifyRoomPassword } from '@colanwrite/shared/roomAuth'
import type { CollectRowData } from '@colanwrite/shared/collect'
import { authThrottle } from './authThrottle.ts'
import { logger } from './logger.ts'
import { ipFromForwarded } from './request.ts'
import { wsCompressionOptions } from './wsCompression.ts'

const log = logger.child('collab')
const authLog = logger.child('auth')

/**
 * 必须拿与 Hocuspocus 完全相同的 Yjs 实例。
 *
 * 背景（实测）：
 * @hocuspocus/server 的 package.json 同时提供 CJS 与 ESM 入口。
 * 若这里用 `import * as Y from 'yjs'`（走 ESM 的 yjs.mjs），
 * 而 Hocuspocus 内部走 CJS 的 yjs.cjs，Node 会加载两份 Yjs，
 * 导致 Y.Doc 是两个不同的类：
 *   - instanceof 判断失效
 *   - Yjs 本身会打印 "Yjs was already imported" 警告
 *   - CRDT 类型检查可能出现难以排查的异常
 *
 * 因此服务端统一走 CJS 入口，与 Hocuspocus 保持同一实例。
 * 客户端（浏览器）不受影响，仍走 ESM 打包。
 */
const require = createRequire(import.meta.url)
// 统一走 CJS：Hocuspocus 与 Yjs 必须来自同一模块系统，
// 否则会出现两个 Y.Doc 类（见下方注释）
const { Server } = require('@hocuspocus/server') as typeof import('@hocuspocus/server')
const Y = require('yjs') as typeof import('yjs')
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.ts'

export interface CollabOptions {
  /** Hocuspocus 监听的内部端口（只绑 127.0.0.1，对外由 TLS 服务暴露） */
  internalPort?: number
  /** 是否把文档落盘，默认开启：服务端重启后可从磁盘恢复（文档 §7.3） */
  persist?: boolean
  /** 只读房间判定：返回 true 表示该连接不允许写 */
  isReadOnly?: (documentName: string, token: string) => boolean
  /**
   * 房间连接数变化回调。
   * 用于把在线人数同步给房间注册表，让 /api/rooms 返回真实的 users。
   * 注意：documentName 是 Hocuspocus 的文档名（形如 room-ABC234）。
   */
  onConnectionCountChange?: (documentName: string, count: number) => void
  /**
   * 查询房间的口令摘要。返回 null 表示公开房间。
   * 房间不存在时也应返回 null 并由 allowUnknownRoom 决定是否放行。
   */
  passwordOf?: (documentName: string) => string | null
  /** 房间是否已存在；用于阻止匿名创建任意房间 */
  roomExists?: (documentName: string) => boolean
  /** 房间是否已被创建者关闭；关闭后拒绝新连接 */
  isRoomClosed?: (documentName: string) => boolean
  /**
   * 允许连接到尚未注册的房间（默认 true）。
   * 设为 false 时，只有通过 POST /api/rooms 创建过的房间才能连入，
   * 可防止攻击者用随机短码堆积空文档。
   */
  allowUnknownRoom?: boolean
  /**
   * 受管文档命名空间（如 collect-*）：必须由服务端登记后才允许连接，
   * 不受 allowUnknownRoom 的匿名放行影响。
   */
  mustExist?: (documentName: string) => boolean
  /** WebSocket per-message-deflate 压缩；省略时读取 WS_COMPRESSION（默认开启） */
  compression?: boolean
}

/**
 * 创建 Hocuspocus 实例。
 * 注意：Hocuspocus 内部自建 http.createServer，没有 HTTPS 选项，
 * 所以这里只让它绑在 127.0.0.1 的内部端口上，
 * 由 tls 服务把 request / upgrade 转发进来（文档 §5.5）。
 */
export async function createCollaboration(opts: CollabOptions = {}) {
  const persist = opts.persist ?? true
  if (persist && !existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true })

  const fileOf = (name: string): string =>
    join(DATA_DIR, `${encodeURIComponent(name)}.ydoc`)
  // 管理端彻底删除应用文档后，禁止延迟落盘把旧内容重新写回磁盘
  const suppressedStores = new Set<string>()

  const instance = new Server({
    port: opts.internalPort ?? 0,
    address: '127.0.0.1',
    quiet: true,
    // 由启动脚本统一关闭整套服务，避免内部服务收到同一信号后提前退出进程。
    stopOnSignals: false,
    // 落盘节流：100ms 内的多次修改合并写一次，最多拖 500ms
    debounce: 100,
    maxDebounce: 500,
    // 传给 Hocuspocus 内部 crossws 节点适配器，最终落到 ws WebSocketServer
    websocketOptions: wsCompressionOptions(opts.compression),

    async onLoadDocument({ documentName, document }) {
      if (!persist) return
      const file = fileOf(documentName)
      if (!existsSync(file)) return
      try {
        Y.applyUpdate(document, new Uint8Array(readFileSync(file)))
      } catch (e) {
        log.error('document-load-failed', { room: documentName, error: e })
      }
    },

    async onStoreDocument({ documentName, document }) {
      if (suppressedStores.has(documentName)) return
      if (!persist) return
      const file = fileOf(documentName)
      try {
        writeFileSync(file, Y.encodeStateAsUpdate(document))
      } catch (e) {
        log.error('document-store-failed', { room: documentName, error: e })
      }
    },

    // 连接建立：connected 的 payload 不含 document，需要经 instance 取
    async connected({ documentName, instance }) {
      const doc = instance.documents.get(documentName)
      if (doc) {
        const count = doc.getConnectionsCount()
        opts.onConnectionCountChange?.(documentName, count)
        log.debug('connection-count', { room: documentName, connections: count })
      }
    },

    // 连接断开：此时该连接已从文档移除，计数是断开后的值
    async onDisconnect({ documentName, document }) {
      const count = document.getConnectionsCount()
      opts.onConnectionCountChange?.(documentName, count)
      log.debug('connection-count', { room: documentName, connections: count })
    },

    /**
     * 房间鉴权。
     *
     * token 格式（见 shared/roomAuth.ts）：
     *   "口令"      普通参与者
     *   "ro:口令"   只读观察者
     *
     * 拒绝策略：抛错即断开连接，客户端会收到 authenticationFailed。
     */
    async onAuthenticate({ documentName, token, request, connectionConfig }) {
      const { password, readOnly } = parseToken(token ?? '')

      // 客户端 IP。
      // Hocuspocus 的 request 是 Web Fetch API 的 Request，headers 用 .get()。
      // 优先取代理注入的转发头（X-Forwarded-For / CF-Connecting-IP / X-Real-IP）；
      // 直连时底层 socket 地址不可见，退化为 unknown——此时同房间失败共享
      // 一个计数桶，仍比完全不限流强，但会误伤同房间的其他用户。
      const headers = request?.headers
      const ip = ipFromForwarded(
        headers?.get?.('x-forwarded-for') ??
        headers?.get?.('cf-connecting-ip') ??
        headers?.get?.('x-real-ip')
      )

      // -1) 失败次数过多时直接拒绝，即使口令正确
      const blocked = authThrottle.blockedFor(ip, documentName)
      if (blocked > 0) {
        authLog.warn('blocked', { room: documentName, ip, retryAfterMs: blocked })
        const sec = Math.ceil(blocked / 1000)
        throw new Error('尝试过于频繁，请 ' + sec + ' 秒后重试')
      }

      // 0) 已关闭的房间拒绝任何连接
      if (opts.isRoomClosed?.(documentName)) {
        authLog.warn('denied', { room: documentName, ip, reason: 'room-closed' })
        throw new Error('房间已关闭')
      }

      // 1) 房间必须已存在（除非显式允许匿名建房）
      const allowUnknown = opts.allowUnknownRoom ?? true
      if (opts.mustExist?.(documentName)) {
        if (!opts.roomExists || !opts.roomExists(documentName)) {
          authLog.warn('denied', { room: documentName, ip, reason: 'document-not-registered' })
          throw new Error('房间不存在')
        }
      } else if (!allowUnknown && opts.roomExists && !opts.roomExists(documentName)) {
        authLog.warn('denied', { room: documentName, ip, reason: 'room-not-found' })
        throw new Error('房间不存在')
      }

      // 2) 校验口令（失败计入限流）
      const stored = opts.passwordOf?.(documentName) ?? null
      const ok = await verifyRoomPassword(password, stored)
      if (!ok) {
        const justBlocked = authThrottle.recordFailure(ip, documentName)
        authLog.warn('denied', {
          room: documentName,
          ip,
          reason: password ? 'bad-password' : 'password-required',
        })
        if (justBlocked) {
          authLog.warn('throttled', {
            room: documentName,
            ip,
            blockMs: authThrottle.blockDurationMs,
          })
        }
        throw new Error('房间口令错误')
      }
      authThrottle.recordSuccess(ip, documentName)

      // 3) 在同一 connectionConfig 上显式写入权限。
      // Hocuspocus 不会把 onAuthenticate 的返回值合并到 connectionConfig；
      // 只 return { readOnly: true } 会继续以 read-write 建立连接（实测确认）。
      const effectiveReadOnly = readOnly || (opts.isReadOnly?.(documentName, token) ?? false)
      connectionConfig.readOnly = effectiveReadOnly
      authLog.info('accepted', {
        room: documentName,
        ip,
        scope: effectiveReadOnly ? 'readonly' : 'read-write',
      })
      return {}
    },
  })

  // Hocuspocus 内部会自建 http 服务；这里让它绑在内网回环的随机端口，
  // 对外一律由 stack 的 TLS 服务转发，避免额外暴露一个明文端口。
  await instance.listen()

  return {
    instance,
    /** 转发普通 HTTP 请求 */
    requestHandler: instance.requestHandler,
    /** 转发 upgrade 事件 */
    handleUpgrade(req: any, socket: any, head: Buffer): void {
      instance.httpServer.emit('upgrade', req, socket, head)
    },
    async destroy(): Promise<void> {
      // Hocuspocus 只断开逻辑文档，复用它们的 WebSocket 也需主动关闭。
      for (const doc of instance.hocuspocus.documents.values()) {
        for (const conn of doc.getConnections()) conn.webSocket.close(1001, '服务关闭')
      }
      await instance.destroy()
    },
    /** 供 API 层直接查询某文档的实时连接数 */
    connectionCount(documentName: string): number {
      return instance.hocuspocus.documents.get(documentName)?.getConnectionsCount() ?? 0
    },
    /** 供收集表汇总读取活跃文档（未加载时返回 undefined，由调用方回退磁盘） */
    activeDocument(documentName: string): InstanceType<typeof Y.Doc> | undefined {
      return instance.hocuspocus.documents.get(documentName)
    },

    /** 供收集表填写者 HTTP 提交写入：经 DirectConnection 追加一行并广播/落盘 */
    async appendCollectRow(documentName: string, row: CollectRowData): Promise<void> {
      const connection = await instance.hocuspocus.openDirectConnection(documentName, {})
      try {
        await connection.transact((document: unknown) => {
          const doc = document as { getArray: (name: string) => InstanceType<typeof Y.Array> }
          const rows = doc.getArray('rows')
          const rowMap = new Y.Map<unknown>()
          rows.push([rowMap])
          rowMap.set('_id', row.id)
          rowMap.set('_createdAt', row.createdAt)
          rowMap.set('_author', row.author)
          rowMap.set('_deleted', false)
          for (const [key, value] of Object.entries(row.cells)) {
            if (value === null || value === undefined) continue
            rowMap.set(key, value)
          }
        })
      } finally {
        await connection.disconnect()
      }
    },

    /**
     * 创建者编辑/删除单条收集表记录（经 DirectConnection 写入 Y.Doc，自动广播并落盘）。
     * - update：按列 ID 覆盖给出的单元格；null 表示清除该单元格
     * - delete：标记 `_deleted=true` 墓碑（与协同端删除语义一致，后续可压实）
     * 返回 'not-found' 表示分片中不存在该存活行。
     */
    async mutateCollectRow(
      documentName: string,
      rowId: string,
      op: { type: 'update'; cells: Record<string, string | number | null> } | { type: 'delete' },
    ): Promise<'ok' | 'not-found'> {
      const connection = await instance.hocuspocus.openDirectConnection(documentName, {})
      try {
        let outcome: 'ok' | 'not-found' = 'not-found'
        await connection.transact((document: unknown) => {
          const doc = document as { getArray: (name: string) => InstanceType<typeof Y.Array> }
          const rows = doc.getArray('rows')
          for (let index = 0; index < rows.length; index++) {
            const item = rows.get(index)
            if (!item || typeof item !== 'object') continue
            const rowMap = item as {
              get?: (key: string) => unknown
              set?: (key: string, value: unknown) => void
              delete?: (key: string) => void
            }
            if (typeof rowMap.get !== 'function' || rowMap.get('_deleted') === true) continue
            if (rowMap.get('_id') !== rowId) continue
            if (op.type === 'delete') {
              rowMap.set?.('_deleted', true)
            } else {
              for (const [key, value] of Object.entries(op.cells)) {
                if (value === null || value === undefined) rowMap.delete?.(key)
                else rowMap.set?.(key, value)
              }
            }
            outcome = 'ok'
            break
          }
        })
        return outcome
      } finally {
        await connection.disconnect()
      }
    },

    /**
     * 压实收集表分片的墓碑行：把 `_deleted === true` 的行从 Y.Array 物理移除（并发协作安全，
     * 已删除行本来就对读取/统计不可见）。返回移除与剩余行数。
     */
    async compactCollectRows(documentName: string): Promise<{ removed: number; remaining: number }> {
      const connection = await instance.hocuspocus.openDirectConnection(documentName, {})
      try {
        let removed = 0
        let remaining = 0
        await connection.transact((document: unknown) => {
          const doc = document as { getArray: (name: string) => InstanceType<typeof Y.Array> }
          const rows = doc.getArray('rows')
          const length = rows.length
          for (let index = length - 1; index >= 0; index--) {
            const item = rows.get(index)
            const isDeleted = !!item && typeof item === 'object' &&
              typeof (item as { get?: (key: string) => unknown }).get === 'function' &&
              (item as { get: (key: string) => unknown }).get('_deleted') === true
            if (isDeleted) {
              rows.delete(index, 1)
              removed += 1
            }
          }
          remaining = rows.length
        })
        return { removed, remaining }
      } finally {
        await connection.disconnect()
      }
    },

    /**
     * 断开某房间的全部在线连接。
     *
     * 用于「关闭房间」：仅标记 closed 只能拒绝新连接，
     * 已连接的用户仍能继续编辑，与「关闭」的语义不符。
     *
     * 这里逐个调用 connection.close()，客户端会收到断开事件并停止同步。
     * 返回被断开的连接数，便于调用方记录日志或返回给管理界面。
     */
    /**
     * 管理端删除应用/分片文档：断开连接、抑制延迟落盘、卸载内存文档并清理 .ydoc。
     * 返回是否删除了磁盘文件；用于收集表删除时清理所有分片。
     */
    async dropDocument(documentName: string): Promise<boolean> {
      suppressedStores.add(documentName)
      let fileRemoved = false
      const hp = instance.hocuspocus
      try {
        hp.closeConnections(documentName)
        // 给关闭连接事件一点时间移出文档，再立即执行待落盘任务（会被抑制跳过）
        for (let i = 0; i < 20; i++) {
          const doc = hp.documents.get(documentName)
          if (!doc || doc.getConnectionsCount() === 0) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        hp.flushPendingStores()
        for (let i = 0; i < 50; i++) {
          const doc = hp.documents.get(documentName)
          if (!doc) break
          if (hp.shouldUnloadDocument(doc)) await hp.unloadDocument(doc)
          else await new Promise((resolve) => setTimeout(resolve, 10))
        }
      } finally {
        const file = fileOf(documentName)
        try {
          unlinkSync(file)
          fileRemoved = true
        } catch (e) {
          if ((e as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
            log.warn('document-remove-failed', { room: documentName, error: e })
          }
        }
        // 确认文档已卸载后再解除抑制，避免复用同一短码时误伤新文档
        if (!hp.documents.has(documentName)) suppressedStores.delete(documentName)
      }
      return fileRemoved
    },

    disconnectRoom(documentName: string): number {
      const doc = instance.hocuspocus.documents.get(documentName)
      if (!doc) return 0
      const conns = doc.getConnections()
      let closed = 0
      for (const conn of conns) {
        try {
          conn.close({ code: 1000, reason: '房间已关闭' } as never)
          closed++
        } catch {
          // 已断开的连接可能抛错，忽略
        }
      }
      return closed
    },
    stats(): { documents: number } {
      return { documents: instance.hocuspocus.getDocumentsCount() }
    },
  }
}
