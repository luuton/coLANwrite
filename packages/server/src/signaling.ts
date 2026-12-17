import { WebSocketServer, type WebSocket } from 'ws'
import type { Server as HttpServer } from 'node:http'
import { logger } from './logger.ts'
import { wsCompressionOptions } from './wsCompression.ts'

const log = logger.child('signaling')

/**
 * 自建 wss 信令中继。
 *
 * 为什么不用 y-webrtc 官方服务：官方 bin/server.js 内部写死 http.createServer，
 * 没有 TLS 选项。而上 HTTPS 后浏览器禁止 ws:// 连接（混合内容），
 * 所以必须自建。协议很简单，共四种消息（文档 §5.2）。
 *
 * 消息格式：
 *   { type: 'subscribe',   topics: string[] }
 *   { type: 'unsubscribe', topics: string[] }
 *   { type: 'publish',     topic: string, data: any, clients?: number }
 *   { type: 'ping' }  ->  { type: 'pong' }
 */
interface Subscribable extends WebSocket {
  _topics?: Set<string>
  _alive?: boolean
}

export interface SignalingOptions {
  path?: string
  /** 心跳间隔，用于清理僵死连接 */
  heartbeatMs?: number
  /** WebSocket per-message-deflate 压缩；省略时读取 WS_COMPRESSION（默认开启） */
  compression?: boolean
}

export function createSignalingServer(opts: SignalingOptions = {}) {
  const path = opts.path ?? '/signaling'
  const heartbeatMs = opts.heartbeatMs ?? 30_000

  const wss = new WebSocketServer({ noServer: true, ...wsCompressionOptions(opts.compression) })
  /** topic -> 订阅者集合 */
  const topics = new Map<string, Set<Subscribable>>()

  const send = (conn: Subscribable, msg: unknown): void => {
    if (conn.readyState === conn.OPEN) {
      try { conn.send(JSON.stringify(msg)) } catch { /* 发送失败即视为断开 */ }
    }
  }

  wss.on('connection', (raw, req) => {
    const conn = raw as Subscribable
    const ip = req.socket.remoteAddress ?? 'unknown'
    log.debug('connected', { ip, clients: wss.clients.size })
    conn._topics = new Set()
    // y-webrtc 先订阅再发 announce，口令加密期间两端可能恰好互发 offer。
    // 仅对显式选择此模式的客户端，等它发出首条消息才让它接收广播。
    // 先发者收到后发者的 announce，只有它发起协商，无需解读加密内容。
    const announceFirst = new URLSearchParams(req.url?.split('?')[1]).get('announceFirst') === '1'
    const pending = new Set<string>()
    const subscribe = (topic: string) => {
      let subs = topics.get(topic)
      if (!subs) { subs = new Set(); topics.set(topic, subs) }
      subs.add(conn)
      conn._topics!.add(topic)
    }
    conn._alive = true
    conn.on('pong', () => { conn._alive = true })

    conn.on('message', (raw_msg) => {
      let msg: any
      try { msg = JSON.parse(raw_msg.toString()) } catch {
        log.debug('bad-message', { ip })
        return
      }
      if (!msg || typeof msg.type !== 'string') return

      switch (msg.type) {
        case 'subscribe': {
          const list: unknown = msg.topics
          if (!Array.isArray(list)) return
          for (const topic of list) {
            if (typeof topic !== 'string') continue
            if (announceFirst && !conn._topics!.has(topic)) pending.add(topic)
            else subscribe(topic)
          }
          break
        }
        case 'unsubscribe': {
          const list: unknown = msg.topics
          if (!Array.isArray(list)) return
          for (const topic of list) {
            if (typeof topic !== 'string') continue
            pending.delete(topic)
            topics.get(topic)?.delete(conn)
            conn._topics!.delete(topic)
            if (topics.get(topic)?.size === 0) topics.delete(topic)
          }
          break
        }
        case 'publish': {
          if (typeof msg.topic !== 'string') return
          if (pending.delete(msg.topic)) subscribe(msg.topic)
          const subs = topics.get(msg.topic)
          if (!subs) return
          // 与官方实现一致：回报订阅者数量，供客户端判断是否需要继续 announce
          msg.clients = subs.size
          const payload = JSON.stringify(msg)
          for (const peer of subs) {
            if (peer !== conn && peer.readyState === peer.OPEN) {
              try { peer.send(payload) } catch (error) {
                log.debug('send-failed', { error })
              }
            }
          }
          break
        }
        case 'ping':
          send(conn, { type: 'pong' })
          break
        default:
          break
      }
    })

    conn.on('close', () => {
      for (const topic of conn._topics ?? []) {
        topics.get(topic)?.delete(conn)
        if (topics.get(topic)?.size === 0) topics.delete(topic)
      }
      conn._topics?.clear()
      log.debug('disconnected', { ip, clients: wss.clients.size })
    })

    conn.on('error', (error) => { log.debug('socket-error', { ip, error }) })
  })

  // 心跳：清理掉无响应的连接
  const timer = setInterval(() => {
    for (const conn of wss.clients as Set<Subscribable>) {
      if (conn._alive === false) {
        log.warn('heartbeat-timeout', { clients: wss.clients.size })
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
    path,
    /** 把 HTTP upgrade 交给本信令服务处理 */
    handleUpgrade(req: any, socket: any, head: Buffer): void {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
    },
    stats(): { topics: number; clients: number } {
      return { topics: topics.size, clients: wss.clients.size }
    },
    close(): void {
      clearInterval(timer)
      log.info('closed', { clients: wss.clients.size })
      for (const conn of wss.clients) conn.close(1001, '服务关闭')
      wss.close()
    },
  }
}

/** 判断该 upgrade 请求是否属于本信令服务 */
export function isSignalingRequest(url: string | undefined, path: string): boolean {
  if (!url) return false
  return url.split('?')[0] === path
}
