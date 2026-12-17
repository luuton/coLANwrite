import { WebSocketServer, type WebSocket } from 'ws'
import { normalizeShortCode } from '@colanwrite/shared/protocol'
import type { EnrollStatePush } from '@colanwrite/shared/enroll'
import type { EnrollService } from './enroll.ts'
import { logger } from './logger.ts'
import { wsCompressionOptions } from './wsCompression.ts'

const log = logger.child('enroll-ws')
const ENROLL_WS_PATH = '/enroll-ws'

interface Trackable extends WebSocket {
  _alive?: boolean
  _systemId?: string
}

function systemFromUrl(url: string | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url, 'http://local')
    if (parsed.pathname !== ENROLL_WS_PATH) return null
    const raw = parsed.searchParams.get('system')
    if (typeof raw !== 'string') return null
    return normalizeShortCode(raw)
  } catch {
    return null
  }
}

/**
 * 选课名额变更 WebSocket 广播（按系统隔离）。
 *
 * 只推送脱敏公开快照（课程容量/已选/剩余/版本，无名单、无任何他人学号），
 * 不接收客户端写操作：选课/退课必须走 HTTP POST，由服务端串行队列裁决。
 * 连接时需带 `?system=<短码>`；不同系统互不订阅。
 */
export function createEnrollEvents(
  service: EnrollService,
  opts: { heartbeatMs?: number; compression?: boolean } = {},
) {
  const heartbeatMs = opts.heartbeatMs ?? 30_000
  const wss = new WebSocketServer({ noServer: true, ...wsCompressionOptions(opts.compression) })

  const send = (conn: WebSocket, payload: EnrollStatePush): void => {
    if (conn.readyState !== conn.OPEN) return
    try { conn.send(JSON.stringify(payload)) } catch (error) { log.debug('send-failed', { error }) }
  }
  const broadcast = (systemId: string): void => {
    const state = service.publicSnapshot(systemId, null)
    for (const raw of wss.clients) {
      const conn = raw as Trackable
      if (conn._systemId !== systemId) continue
      if (!state) {
        // 系统被创建者或服务端后台删除：主动关闭订阅该系统的连接
        try { conn.close(1008, '选课系统已删除') } catch { /* 已断开 */ }
        continue
      }
      send(conn, { type: 'enroll-state', state })
    }
  }

  const unsubscribe = service.subscribe(broadcast)

  wss.on('connection', (raw, req) => {
    const conn = raw as Trackable
    const systemId = conn._systemId ?? systemFromUrl(req?.url)
    const state = systemId ? service.publicSnapshot(systemId, null) : null
    if (!systemId || !state) {
      try { conn.close(1008, '选课系统不存在') } catch { /* 已断开 */ }
      return
    }
    conn._systemId = systemId
    conn._alive = true
    conn.on('pong', () => { conn._alive = true })
    conn.on('error', (error) => { log.debug('socket-error', { error }) })
    // 首帧下发当前系统的公开快照；后续仅在有成功名额变更时广播同一系统
    send(conn, { type: 'enroll-state', state })
  })

  const timer = setInterval(() => {
    for (const raw of wss.clients) {
      const conn = raw as Trackable
      if (conn._alive === false) {
        conn.terminate()
        continue
      }
      conn._alive = false
      try { conn.ping() } catch (error) { log.debug('ping-failed', { error }) }
    }
  }, heartbeatMs)
  timer.unref?.()

  return {
    wss,
    path: ENROLL_WS_PATH,
    handleUpgrade(req: any, socket: any, head: Buffer): void {
      const systemId = systemFromUrl(req?.url)
      if (!systemId || !service.hasSystem(systemId)) {
        try {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        } catch { /* socket 可能已断开 */ }
        socket.destroy?.()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ;(ws as Trackable)._systemId = systemId
        wss.emit('connection', ws, req)
      })
    },
    stats(): { clients: number } {
      return { clients: wss.clients.size }
    },
    close(): void {
      unsubscribe()
      clearInterval(timer)
      for (const conn of wss.clients) {
        try { conn.close(1001, '服务关闭') } catch { /* 已断开 */ }
      }
      wss.close()
    },
  }
}

export function isEnrollRequest(url: string | undefined, path = ENROLL_WS_PATH): boolean {
  if (!url) return false
  return url.split('?')[0] === path
}
