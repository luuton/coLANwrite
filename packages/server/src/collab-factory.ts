import { createRequire } from 'node:module'
import type { Document as CollabDocument } from '@hocuspocus/server'
import { parseToken, verifyRoomPassword } from '@colanwrite/shared/roomAuth'
import { looksLikeCollectDocumentName, type CollectRowData } from '@colanwrite/shared/collect'
import { authThrottle } from './authThrottle.ts'
import { storeCollectDocument } from './collect-rows.ts'
import { CollectPersistenceError } from './forms-store.ts'
import { logger } from './logger.ts'
import { requestIp } from './request.ts'
import { wsCompressionOptions } from './wsCompression.ts'

const log = logger.child('collab')
const authLog = logger.child('auth')
const clientIpHeader = 'x-colanwrite-resolved-ip'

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
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.ts'
import { atomicWriteFileSync, RoomPersistenceError } from './room-store.ts'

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
  // 删除流程进行中：拒绝新连接/加载并抑制落盘，直到卸载与删文件完成。
  const deletingDocuments = new Set<string>()
  // 已删除/卸载的旧文档对象：其待处理或卸载触发的落盘永远跳过，防止 .ydoc 复活。
  // 按对象而不是仅按名称标记，避免短码复用后误伤同名的新文档。
  const discardedDocuments = new WeakSet<InstanceType<typeof Y.Doc>>()
  // 加载损坏文件失败的文档：fail-closed，绝不把空/部分内容写回覆盖原文件。
  const failedLoadDocuments = new WeakSet<InstanceType<typeof Y.Doc>>()
  // 同一文档名的删除请求合并，避免并发删除互相干扰。
  const dropTasks = new Map<string, Promise<boolean>>()
  // DirectConnection.disconnect() 即使事务失败也会触发保存。只跳过已落盘的
  // 文档，任何来自创建者 WebSocket 的后续修改都要重新进入常规保存流程。
  const cleanShards = new WeakSet<InstanceType<typeof Y.Doc>>()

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
      if (deletingDocuments.has(documentName)) {
        throw new RoomPersistenceError('房间正在删除，暂时无法加载')
      }
      if (!persist) return
      const file = fileOf(documentName)
      const collect = looksLikeCollectDocumentName(documentName)
      try {
        Y.applyUpdate(document, readFileSync(file))
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          log.error('document-load-failed', { room: documentName, error: cause })
          failedLoadDocuments.add(document)
          if (collect) throw new CollectPersistenceError('无法加载收集表分片', { cause })
          // 损坏/不可读的文档不能被当成空文档继续，更不能随后覆盖原文件。
          throw new RoomPersistenceError('无法加载房间文档；请保留原文件并检查数据目录', { cause })
        }
      }
      if (collect) {
        cleanShards.add(document)
        document.on('update', () => cleanShards.delete(document))
      }
    },

    async onStoreDocument({ documentName, document }) {
      if (deletingDocuments.has(documentName)) return
      if (discardedDocuments.has(document) || failedLoadDocuments.has(document)) return
      if (!persist) return
      try {
        if (looksLikeCollectDocumentName(documentName)) {
          if (cleanShards.has(document)) return
          storeCollectDocument(documentName, document)
          cleanShards.add(document)
        } else {
          atomicWriteFileSync(fileOf(documentName), Y.encodeStateAsUpdate(document))
        }
      } catch (e) {
        log.error('document-store-failed', { room: documentName, error: e })
        // 让 Hocuspocus 保留文档在内存中（避免保存失败后立即卸载导致编辑丢失）。
        throw e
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

    // 删除流程或旧文档上的在途消息一律拒绝应用，避免旧连接继续写入。
    async beforeHandleMessage({ documentName, document, connection }) {
      if (deletingDocuments.has(documentName) ||
          discardedDocuments.has(document) || failedLoadDocuments.has(document)) {
        connection.readOnly = true
        throw new Error('房间已删除')
      }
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
    async onUpgrade({ request }) {
      // Fetch Request 丢失了 socket。升级时先解析地址，并覆盖同名入站头。
      request.headers[clientIpHeader] = requestIp(request)
    },

    async onAuthenticate({ documentName, token, request, connectionConfig }) {
      const { password, readOnly } = parseToken(token ?? '')

      const ip = request.headers.get(clientIpHeader) ?? 'unknown'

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
      if (deletingDocuments.has(documentName)) {
        authLog.warn('denied', { room: documentName, ip, reason: 'room-deleted' })
        throw new Error('房间已删除')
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

  /**
   * Hocuspocus 会捕获存储钩子的异常，disconnect() 完成不能证明已写盘。
   * 在分片副本上执行一次事务，先保存，再把同一增量发布给在线创建者。
   * 从取快照到发布之间保持同步，避免并发编辑插入这段操作。
   */
  async function changeCollectRows<T>(
    name: string,
    change: (rows: InstanceType<typeof Y.Array>) => T,
  ): Promise<T> {
    const connection = await instance.hocuspocus.openDirectConnection(name, {})
    const draft = new Y.Doc()
    try {
      const live = connection.document
      if (!live || deletingDocuments.has(name) ||
          discardedDocuments.has(live) || failedLoadDocuments.has(live)) {
        throw new CollectPersistenceError('收集表分片不可用')
      }
      Y.applyUpdate(draft, Y.encodeStateAsUpdate(live))
      let delta: Uint8Array | undefined
      draft.once('update', update => { delta = update })
      const result = draft.transact(() => change(draft.getArray('rows')))
      if (delta) {
        if (persist) storeCollectDocument(name, draft)
        Y.applyUpdate(live, delta, { source: 'local', skipStoreHooks: true })
        cleanShards.add(live)
      }
      return result
    } finally {
      draft.destroy()
      await connection.disconnect()
    }
  }

  function closeDocumentConnections(doc: CollabDocument, reason: string): void {
    for (const conn of doc.getConnections()) {
      // 即使关闭帧尚未完成，也先阻止该连接继续提交写消息。
      conn.readOnly = true
      try { conn.close({ code: 1000, reason }) } catch { /* 已断开的连接可能抛错 */ }
      try {
        const ws = conn.webSocket as unknown as { close?: (code?: number, reason?: string) => void } | undefined
        ws?.close?.(1000, reason)
      } catch { /* 已关闭的 WebSocket 可能抛错 */ }
    }
  }

  async function performDropDocument(documentName: string): Promise<boolean> {
    deletingDocuments.add(documentName)
    const hp = instance.hocuspocus
    // 若删除开始时文档正在首次加载，等加载结束后把该对象也标记为丢弃并卸载，
    // 防止加载完成后的对象逃过清理或稍后写回 .ydoc。
    const pendingLoad = hp.loadingDocuments.get(documentName)
    if (pendingLoad) {
      try {
        const loaded = await pendingLoad
        discardedDocuments.add(loaded)
      } catch {
        // 加载失败或已被拒绝：没有需要卸载的活跃文档。
      }
    }
    const activeDoc = hp.documents.get(documentName)
    try {
      if (activeDoc) {
        // 删除途中失败时，恢复登记后仍能读到断开前的最新文档。
        if (persist && !looksLikeCollectDocumentName(documentName) && !failedLoadDocuments.has(activeDoc)) {
          atomicWriteFileSync(fileOf(documentName), Y.encodeStateAsUpdate(activeDoc))
        }
        discardedDocuments.add(activeDoc)
        closeDocumentConnections(activeDoc, '房间已删除')
      }
      try { await hp.closeConnections(documentName) } catch (error) {
        log.warn('document-close-failed', { room: documentName, error })
      }
      // 待处理写入对目标文档已被抑制/丢弃，这里只负责尽快执行完队列。
      try { await hp.flushPendingStores() } catch (error) {
        log.warn('document-flush-failed', { room: documentName, error })
      }

      const deadline = Date.now() + 1_000
      let doc = hp.documents.get(documentName)
      while (doc && Date.now() < deadline) {
        if (doc.getConnectionsCount() > 0) {
          closeDocumentConnections(doc, '房间已删除')
          try { await hp.closeConnections(documentName) } catch { /* 继续等待自然卸载 */ }
        }
        if (hp.shouldUnloadDocument(doc)) {
          await hp.unloadDocument(doc)
        }
        if (!hp.documents.has(documentName)) break
        await new Promise((resolve) => setTimeout(resolve, 10))
        doc = hp.documents.get(documentName)
      }
      if (hp.documents.has(documentName)) {
        throw new RoomPersistenceError('无法卸载活跃文档，已保留原文件以便重试')
      }
      // 卸载钩子或延迟任务可能再次排队；旧文档对象已标记丢弃，不会写回。
      try { await hp.flushPendingStores() } catch (error) {
        log.warn('document-flush-failed', { room: documentName, error })
      }

      const file = fileOf(documentName)
      try {
        unlinkSync(file)
        return true
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return false
        log.warn('document-remove-failed', { room: documentName, error: cause })
        throw new RoomPersistenceError('无法删除文档文件；原文件已保留以便重试', { cause })
      }
    } catch (error) {
      // 卸载失败且旧文档仍在内存时恢复其正常落盘能力，原文件未被删除，房间可恢复。
      if (activeDoc && hp.documents.get(documentName) === activeDoc) {
        discardedDocuments.delete(activeDoc)
      }
      throw error
    } finally {
      deletingDocuments.delete(documentName)
    }
  }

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

    /** 空闲回收应保留正在处理或已存盘的文档。 */
    hasRoomContent(documentName: string): boolean {
      const hp = instance.hocuspocus
      if (deletingDocuments.has(documentName) || hp.documents.has(documentName) || hp.loadingDocuments.has(documentName)) {
        return true
      }
      if (!persist) return false
      try {
        statSync(fileOf(documentName))
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw new RoomPersistenceError('无法确认房间文档是否存在', { cause: error })
      }
    },

    /** 填写者 HTTP 提交：写入分片后广播新增行。 */
    async appendCollectRow(documentName: string, row: CollectRowData): Promise<void> {
      return changeCollectRows(documentName, rows => {
        const rowMap = new Y.Map<unknown>()
        rows.push([rowMap])
        rowMap.set('_id', row.id)
        rowMap.set('_createdAt', row.createdAt)
        rowMap.set('_author', row.author)
        rowMap.set('_deleted', false)
        for (const [key, value] of Object.entries(row.cells)) {
          if (value !== null && value !== undefined) rowMap.set(key, value)
        }
      })
    },

    /** 创建者改删单行，null 清除单元格，删除只标记墓碑。 */
    async mutateCollectRow(
      documentName: string,
      rowId: string,
      op: { type: 'update'; cells: Record<string, string | number | null> } | { type: 'delete' },
    ): Promise<'ok' | 'not-found'> {
      return changeCollectRows(documentName, rows => {
        for (const row of rows) {
          if (!(row instanceof Y.Map) || row.get('_deleted') === true || row.get('_id') !== rowId) continue
          if (op.type === 'delete') {
            row.set('_deleted', true)
          } else {
            for (const [key, value] of Object.entries(op.cells)) {
              if (value === null || value === undefined) row.delete(key)
              else row.set(key, value)
            }
          }
          return 'ok'
        }
        return 'not-found'
      })
    },

    /** 压实收集表分片，物理移除已标记删除的行。 */
    async compactCollectRows(documentName: string): Promise<{ removed: number; remaining: number }> {
      return changeCollectRows(documentName, rows => {
        const length = rows.length
        for (let index = length - 1; index >= 0; index--) {
          const row = rows.get(index)
          if (row instanceof Y.Map && row.get('_deleted') === true) rows.delete(index, 1)
        }
        return { removed: length - rows.length, remaining: rows.length }
      })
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
     * 管理端删除应用/分片文档：拒绝旧连接写入、抑制延迟/卸载落盘、卸载内存文档并清理 .ydoc。
     * 返回是否删除了磁盘文件；卸载或删除文件失败会抛错并保留原文件以便重试。
     */
    async dropDocument(documentName: string): Promise<boolean> {
      const running = dropTasks.get(documentName)
      if (running) return running
      const task = performDropDocument(documentName)
      dropTasks.set(documentName, task)
      void task.then(
        () => { if (dropTasks.get(documentName) === task) dropTasks.delete(documentName) },
        () => { if (dropTasks.get(documentName) === task) dropTasks.delete(documentName) },
      )
      return task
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
