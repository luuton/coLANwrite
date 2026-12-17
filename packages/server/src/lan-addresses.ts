import type { IncomingMessage, ServerResponse } from 'node:http'
import { checkCertCoverage, localIPv4Entries } from './tls.ts'

/** 只有在服务机器上打开 localhost 时才需要把回环地址换成局域网地址。 */
export function handleLanAddresses(req: IncomingMessage, res: ServerResponse): void {
  const host = req.headers.host ?? ''
  const remote = req.socket.remoteAddress?.replace(/^::ffff:/, '')
  const headers = req.headers
  const site = headers['sec-fetch-site']
  const scheme = 'encrypted' in req.socket && req.socket.encrypted ? 'https' : 'http'
  const sameOrigin = !headers.origin || headers.origin === `${scheme}://${host}`
  res.setHeader('Cache-Control', 'no-store')
  // 不能复用开放跨域的房间 JSON 响应。反向代理和局域网客户端不需要这份列表。
  if (req.method !== 'GET' || !sameOrigin || (site && site !== 'same-origin') ||
      (remote !== '127.0.0.1' && remote !== '::1') ||
      !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host) ||
      headers.forwarded || headers['x-forwarded-for'] || headers['x-forwarded-host'] || headers['x-real-ip']) {
    res.writeHead(403).end()
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
  const missing = scheme === 'https' ? checkCertCoverage().missing : []
  const entries = localIPv4Entries().map(({ address, name }) => ({ address, name }))
  // addresses 字段保留给旧前端；entries 携带网卡名，便于邀请时识别可用地址
  const addresses = entries.map((entry) => entry.address)
  res.end(JSON.stringify({ addresses, entries, missing }))
}
