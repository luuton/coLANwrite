import dgram from 'node:dgram'
import { localIPv4 } from './tls.ts'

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
    rooms: opts.getRooms(),
    ts: Date.now(),
  })

  const broadcast = (): void => {
    if (!started) return
    const buf = Buffer.from(JSON.stringify(buildPayload()), 'utf8')
    try {
      socket.send(buf, port, '255.255.255.255')
    } catch (e) {
      // 某些网络设备会拦截广播，失败不影响主流程，客户端可用短码兜底
    }
    // 同时向各网段的定向广播地址发一份，提高跨网卡成功率
    for (const ip of localIPv4()) {
      const prefix = ip.split('.').slice(0, 3).join('.')
      try { socket.send(buf, port, `${prefix}.255`) } catch { /* ignore */ }
    }
  }

  return {
    async start(): Promise<boolean> {
      return new Promise((resolve) => {
        socket.once('error', () => { resolve(false) })
        socket.bind(() => {
          try {
            socket.setBroadcast(true)
            started = true
            broadcast()
            timer = setInterval(broadcast, intervalMs)
            timer.unref?.()
            resolve(true)
          } catch {
            resolve(false)
          }
        })
      })
    },
    stop(): void {
      started = false
      if (timer) clearInterval(timer)
      try { socket.close() } catch { /* ignore */ }
    },
    payload: buildPayload,
  }
}

/** 客户端侧探针：接收广播，用于命令行诊断或桌面辅助工具 */
export function listenForBroadcasts(
  onFound: (p: DiscoveryPayload, addr: string) => void,
  port = 41234
) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  socket.on('message', (msg, rinfo) => {
    try {
      const p = JSON.parse(msg.toString('utf8')) as DiscoveryPayload
      if (p && p.service === 'colanwrite') onFound(p, rinfo.address)
    } catch { /* 忽略非本协议的包 */ }
  })
  socket.bind(port)
  return { close: () => { try { socket.close() } catch { /* ignore */ } } }
}
