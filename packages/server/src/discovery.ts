import dgram from 'node:dgram'
import { networkInterfaces } from 'node:os'
import { isValidShortCode } from '@colanwrite/shared/protocol'
import { localIPv4 } from './tls.ts'
import { logger } from './logger.ts'

const log = logger.child('discovery')

export interface DiscoveryOptions {
  /** 广播端口，需与客户端约定的端口一致 */
  port?: number
  /** 广播间隔 */
  intervalMs?: number
  /** 对外服务端口，写进广播包供其他人直接访问 */
  servicePort: number
  /** 当前活跃房间摘要的回调 */
  getRooms: () => Array<{ code: string; title: string; users: number }>
  serviceName?: string
}

export interface DiscoveryPayload {
  service: string
  host: string
  port: number
  rooms: Array<{ code: string; title: string; users: number }>
  ts: number
}

/** 使用实际网段的掩码，跳过回环与点对点接口。 */
export function broadcastAddresses(interfaces = networkInterfaces()): Set<string> {
  const targets = new Set(['255.255.255.255'])
  for (const entries of Object.values(interfaces)) {
    for (const info of entries ?? []) {
      if (info.family !== 'IPv4' || info.internal || /\/(31|32)$/.test(info.cidr ?? '')) continue
      const mask = info.netmask.split('.').map(Number)
      const address = info.address.split('.').map((part, i) => Number(part) | (255 ^ mask[i]!))
      targets.add(address.join('.'))
    }
  }
  return targets
}

/**
 * 局域网自我通告。
 *
 * 为什么放在服务端：浏览器没有任何 UDP / mDNS API，
 * "打开页面就自动发现同网段的人"在纯前端不可能实现（文档 §5.4）。
 * 因此改为服务端定期广播自身信息，客户端通过 /api/rooms 或扫码加入。
 */
export function startDiscovery(opts: DiscoveryOptions) {
  const port = opts.port ?? 41234
  const intervalMs = opts.intervalMs ?? 3000
  const serviceName = opts.serviceName ?? 'colanwrite'

  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  let timer: NodeJS.Timeout | null = null
  let started = false

  const buildPayload = (): DiscoveryPayload => ({
    service: serviceName,
    host: localIPv4()[0] ?? '127.0.0.1',
    port: opts.servicePort,
    // 广播只给出预览，完整列表由大厅读取，避免房间过多使 UDP 报文超长。
    rooms: opts.getRooms().slice(0, 10).map(r => ({ code: r.code, title: r.title.slice(0, 24), users: r.users })),
    ts: Date.now(),
  })

  const broadcast = (): void => {
    if (!started) return
    const buf = Buffer.from(JSON.stringify(buildPayload()), 'utf8')
    // 用回调接收异步错误，禁用 UDP 的网卡不应导致 HTTP 服务退出。
    for (const address of broadcastAddresses()) {
      try {
        socket.send(buf, port, address, (error) => {
          if (error) log.debug('send-failed', { address, error })
        })
      } catch (error) {
        log.debug('broadcast-failed', { address, error })
      }
    }
  }

  return {
    async start(): Promise<boolean> {
      return new Promise((resolve) => {
        socket.on('error', (error) => {
          log.warn('socket-error', { error })
          resolve(false)
        })
        socket.bind(() => {
          try {
            socket.setBroadcast(true)
            started = true
            broadcast()
            timer = setInterval(broadcast, intervalMs)
            timer.unref?.()
            resolve(true)
          } catch (error) {
            log.warn('start-failed', { error })
            resolve(false)
          }
        })
      })
    },
    stop(): void {
      started = false
      if (timer) clearInterval(timer)
      log.debug('stopped')
      try { socket.close() } catch (error) { log.debug('close-failed', { error }) }
    },
    payload: buildPayload,
  }
}

export function parseDiscovery(msg: Buffer): DiscoveryPayload | null {
  try {
    const p = JSON.parse(msg.toString('utf8')) as DiscoveryPayload
    if (p?.service !== 'colanwrite' || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535 ||
        typeof p.host !== 'string' || !Number.isFinite(p.ts) || !Array.isArray(p.rooms)) return null
    if (!p.rooms.every(r => typeof r?.code === 'string' && isValidShortCode(r.code) &&
      typeof r.title === 'string' && Number.isInteger(r.users) && r.users >= 0)) return null
    return p
  } catch { return null }
}

/** 客户端侧探针：接收广播，用于命令行诊断或桌面辅助工具 */
export function listenForBroadcasts(
  onFound: (p: DiscoveryPayload, addr: string) => void,
  port = 41234,
  onError?: (error: Error) => void
) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  socket.on('error', error => onError?.(error))
  socket.on('message', (msg, rinfo) => {
    const p = parseDiscovery(msg)
    if (p) onFound(p, rinfo.address)
  })
  socket.bind(port)
  return { close: () => { try { socket.close() } catch { /* ignore */ } } }
}
