import type { IncomingMessage, ServerResponse } from 'node:http'
import { registry } from './room.ts'
import { normalizeShortCode } from '@colanwrite/shared/protocol'
import { hashPassword, validatePassword } from '@colanwrite/shared/roomAuth'

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    // 同源部署时其实不需要，但便于本机调试与独立前端
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

async function readBody(req: IncomingMessage, limit = 1 << 20): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) { reject(new Error('payload too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * 房间相关 API。
 * 返回 true 表示已处理，false 表示不是本模块负责的路径。
 */
export async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  /** 查询某文档当前的实时连接数；未提供时回退到注册表缓存 */
  countOf?: (documentName: string) => number
): Promise<boolean> {
  if (!pathname.startsWith('/api/')) return false

  if (req.method === 'OPTIONS') {
    json(res, 204, null)
    return true
  }

  // 房间列表：首页据此渲染可加入房间（文档 F5 方案 A）
  if (pathname === '/api/rooms' && req.method === 'GET') {
    const rooms = registry.list().map((r) => {
      // 优先用实时连接数，避免注册表事件延迟导致的陈旧值
      const live = countOf?.(r.code)
      return live === undefined ? r : { ...r, users: live }
    })
    json(res, 200, { rooms })
    return true
  }

  // 创建房间
  if (pathname === '/api/rooms' && req.method === 'POST') {
    let title: string | undefined
    let password: string | undefined
    try {
      const raw = await readBody(req)
      if (raw) {
        const body = JSON.parse(raw) as { title?: unknown; password?: unknown }
        if (typeof body.title === 'string') title = body.title.slice(0, 80)
        if (typeof body.password === 'string' && body.password.length > 0) {
          const err = validatePassword(body.password)
          if (err) { json(res, 400, { error: err }); return true }
          password = body.password
        }
      }
    } catch {
      json(res, 400, { error: '请求格式不正确' })
      return true
    }

    const hash = password ? await hashPassword(password) : null
    const room = registry.allocate(title, hash)
    if (!room) { json(res, 503, { error: '房间数量已达上限' }); return true }
    json(res, 201, {
      code: room.code,
      name: room.name,
      title: room.title,
      // 只回传「是否设了口令」，绝不回传口令或摘要
      hasPassword: room.passwordHash !== null,
    })
    return true
  }

  // 短码查询
  const m = /^\/api\/rooms\/([^/]+)$/.exec(pathname)
  if (m && req.method === 'GET') {
    const code = normalizeShortCode(decodeURIComponent(m[1]!))
    if (!code) { json(res, 400, { error: '短码格式不合法' }); return true }
    const room = registry.ensure(code)
    if (!room) { json(res, 404, { error: '房间不存在' }); return true }
    const live = countOf?.(room.name)
    json(res, 200, {
      code: room.code,
      name: room.name,
      title: room.title,
      users: live ?? room.users,
      hasPassword: room.passwordHash !== null,
    })
    return true
  }

  // 健康检查
  if (pathname === '/api/health' && req.method === 'GET') {
    json(res, 200, { ok: true, ts: Date.now() })
    return true
  }

  json(res, 404, { error: 'not found' })
  return true
}
