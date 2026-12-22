import type { IncomingMessage, ServerResponse } from 'node:http'
import { registry } from './room.ts'
import { isRoomKind, normalizeShortCode, type RoomKind } from '@colanwrite/shared/protocol'
import { collectShardDocName } from '@colanwrite/shared/collect'
import { hashPassword, validatePassword, timingSafeEqual } from '@colanwrite/shared/roomAuth'
import { generateOwnerToken } from '@colanwrite/shared/roomOwner'
import { verifyAdmin } from './adminAuth.ts'
import { clientAddressForPolicy, isAdminNetworkAllowed } from './adminGuard.ts'
import { FailureCooldown } from './rateLimit.ts'
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './data-dir.ts'
import { handleLanAddresses } from './lan-addresses.ts'
import {
  handleEnrollApi, handleExportArchiveApi, handleFormsApi, handleOwnerTransferApi,
  acquireExport, getDefaultFeatureApiContext, type FeatureApiContext,
} from './feature-api.ts'
import { EnrollNotFoundError, EnrollPersistenceError, type EnrollService } from './enroll.ts'
import { CollectPersistenceError, type CollectService } from './forms.ts'
import { RoomPersistenceError } from './room-store.ts'
import { parseAuditQueryParams } from './audit-store.ts'
import { logger } from './logger.ts'
import { requestIp } from './request.ts'

const log = logger.child('api')
const audit = logger.child('audit')

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/** 管理令牌失败冷却（按来源 IP）：默认 1 分钟内失败 5 次封禁 5 分钟 */
const adminTokenFailures = new FailureCooldown({
  maxFailures: envPositiveInt('ADMIN_MAX_FAILURES', 5),
  windowMs: envPositiveInt('ADMIN_WINDOW_MS', 60_000),
  blockMs: envPositiveInt('ADMIN_BLOCK_MS', 5 * 60_000),
})

/** 房间创建者凭证失败冷却（按 `${ip}|${code}`）：默认 1 分钟内失败 5 次封禁 5 分钟 */
const ownerAuthFailures = new FailureCooldown({
  maxFailures: envPositiveInt('OWNER_MAX_FAILURES', 5),
  windowMs: envPositiveInt('OWNER_WINDOW_MS', 60_000),
  blockMs: envPositiveInt('OWNER_BLOCK_MS', 5 * 60_000),
})

/**
 * 统计各房间磁盘占用（字节）。
 * 文档以 `<短码>.ydoc` 落盘（文件名经 encodeURIComponent 编码）。
 * 返回 Map<短码, 字节数>；目录不存在时返回空 Map。
 */
function diskUsageByRoom(): Map<string, number> {
  const out = new Map<string, number>()
  if (!existsSync(DATA_DIR)) return out
  let files: string[]
  try {
    files = readdirSync(DATA_DIR)
  } catch (error) {
    log.warn('disk-scan-failed', { error })
    return out
  }
  for (const f of files) {
    if (!f.endsWith('.ydoc')) continue
    const code = decodeURIComponent(f.slice(0, -5))
    try {
      out.set(code, statSync(join(DATA_DIR, f)).size)
    } catch (error) {
      // 文件在遍历中被删除等情况，记录 debug 便于排查磁盘统计异常
      log.debug('disk-stat-failed', { file: f, error })
    }
  }
  return out
}

/**
 * 删除某房间的磁盘文档。
 *
 * 必须在 remove() 时一并调用：否则删除只是从注册表摘掉记录，
 * 磁盘上的 .ydoc 会永久残留——既悄悄占满磁盘，
 * 又埋下「短码复用时恢复旧内容」的隐患。
 *
 * 返回是否真的删除了文件。
 */
function removeRoomFile(code: string): boolean {
  const file = join(DATA_DIR, `${encodeURIComponent(code)}.ydoc`)
  if (!existsSync(file)) return false
  try {
    unlinkSync(file)
    return true
  } catch (error) {
    // 删除记录成功但文件残留，会让短码复用时恢复旧正文，必须留下告警
    log.warn('room-file-remove-failed', { room: code, error })
    return false
  }
}

/** 管理端删除房间用的严格删文件：失败时抛错，由调用方回滚注册表并保留可恢复状态。 */
function removeRoomFileStrict(code: string): boolean {
  const file = join(DATA_DIR, `${encodeURIComponent(code)}.ydoc`)
  try {
    unlinkSync(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return false
    log.warn('room-file-remove-failed', { room: code, error })
    throw new RoomPersistenceError('无法删除房间文档，原文件已保留以便重试', { cause: error })
  }
}

/** 汇总 data 目录总占用 */
function totalDiskUsage(): number {
  let total = 0
  for (const v of diskUsageByRoom().values()) total += v
  return total
}

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    // 同源部署时其实不需要，但便于本机调试与独立前端
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
    ...(extraHeaders ?? {}),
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

/** 请求体异常：只记录原因与来源，不记录原始内容 */
function logBadBody(req: IncomingMessage, pathname: string, error: unknown): void {
  const tooLarge = error instanceof Error && error.message === 'payload too large'
  log.warn('bad-request', {
    ip: requestIp(req),
    method: req.method,
    path: pathname,
    reason: tooLarge ? 'payload-too-large' : 'invalid-json',
  })
}

/**
 * 房间相关 API。
 * 返回 true 表示已处理，false 表示不是本模块负责的路径。
 */
export interface ApiFeatureServices {
  enroll?: EnrollService | null
  forms?: CollectService | null
  /** 由 stack 注入：安全断连、卸载并删除 Hocuspocus 文档（收集表后台删除分片时使用） */
  dropDocument?: (documentName: string) => Promise<boolean>
  /** 应用层限流/冷却/导出互斥与转移码存储；省略时由 feature-api 使用默认值 */
  featureContext?: FeatureApiContext
}

export async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  /** 查询某文档当前的实时连接数；未提供时回退到注册表缓存 */
  countOf?: (documentName: string) => number,
  /** 断开某房间的全部在线连接；关闭房间时使用 */
  disconnectRoom?: (documentName: string) => number,
  /** F14/F15 业务接口；未提供时对应路径落入 404 */
  features?: ApiFeatureServices
): Promise<boolean> {
  if (!pathname.startsWith('/api/')) return false

  try {
    return await handleRoomApi(req, res, pathname, countOf, disconnectRoom, features)
  } catch (error) {
    const fields = {
      method: req.method,
      path: pathname,
      ip: requestIp(req),
      error,
    }
    if (error instanceof RoomPersistenceError) {
      // 本地保留系统错误码和操作名，响应仍只给可重试提示，不泄漏文件路径。
      log.error('persist-failed', fields)
      if (!res.headersSent) json(res, 503, { error: '房间信息暂时无法保存，请稍后重试' })
      return true
    }
    // 未预期异常不能把请求挂在半空，也不能让异常逃逸成 unhandledRejection。
    log.error('unhandled', fields)
    if (!res.headersSent) json(res, 500, { error: '服务器内部错误' })
    else res.end()
    return true
  }
}

async function handleRoomApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  countOf?: (documentName: string) => number,
  disconnectRoom?: (documentName: string) => number,
  features?: ApiFeatureServices
): Promise<boolean> {
  // 管理接口仅允许内网/回环地址访问；在鉴权与路由分发之前拦截，
  // 防止公网入口穷举管理令牌，也覆盖所有 /api/admin 路径及未匹配的回退路径。
  if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
    if (!isAdminNetworkAllowed(req)) {
      log.warn('admin-network-denied', { ip: requestIp(req), method: req.method, path: pathname })
      json(res, 403, { error: '管理接口仅允许内网或回环地址访问' })
      return true
    }
  }

  if (pathname === '/api/lan-addresses') {
    handleLanAddresses(req, res)
    return true
  }

  if (req.method === 'OPTIONS') {
    json(res, 204, null)
    return true
  }

  // 选课配额与收集表业务接口（F14/F15）
  const featureContext = features?.featureContext ?? getDefaultFeatureApiContext()
  if (await handleExportArchiveApi(req, res, pathname, {
    enroll: features?.enroll,
    forms: features?.forms,
  }, featureContext)) return true
  if (await handleOwnerTransferApi(req, res, pathname, {
    enroll: features?.enroll,
    forms: features?.forms,
  }, featureContext)) return true
  if (await handleEnrollApi(req, res, pathname, features?.enroll, featureContext)) return true
  if (await handleFormsApi(req, res, pathname, features?.forms, featureContext)) return true

  // 统一短码解析：「加入房间」入口据此区分文档房间 / 收集表 / 选课系统
  const joinMatch = /^\/api\/join\/([^/]+)$/.exec(pathname)
  if (joinMatch && req.method === 'GET') {
    let decoded: string
    try { decoded = decodeURIComponent(joinMatch[1]!) } catch { json(res, 400, { error: '短码格式不合法' }); return true }
    const code = normalizeShortCode(decoded)
    if (!code) { json(res, 400, { error: '短码格式不合法' }); return true }
    const room = registry.get(code)
    if (room) {
      json(res, 200, {
        kind: 'room',
        roomKind: room.kind,
        code: room.code,
        title: room.title,
        hasPassword: room.passwordHash !== null,
        closed: room.closed,
      })
      return true
    }
    const form = features?.forms?.publicForm(code)
    if (form) {
      json(res, 200, { kind: 'collect', code: form.id, title: form.title })
      return true
    }
    const system = features?.enroll?.getSystem(code)
    if (system) {
      json(res, 200, { kind: 'enroll', code: system.id, title: system.title })
      return true
    }
    json(res, 404, { error: '未找到该短码对应的房间、收集表或选课系统' })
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
    const createIp = requestIp(req)
    const decision = featureContext.guards.consume('create', createIp)
    if (!decision.allowed) {
      log.warn('feature-rate-limited', {
        ip: createIp,
        action: 'create',
        scope: 'room',
        retryAfterMs: decision.retryAfterMs,
      })
      json(res, 429, { error: '操作过于频繁，请稍后再试' }, {
        'Retry-After': String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))),
      })
      return true
    }
    let title: string | undefined
    let password: string | undefined
    let kind: RoomKind = 'doc'
    let unlisted = false
    try {
      const raw = await readBody(req)
      if (raw) {
        const body = JSON.parse(raw) as { title?: unknown; password?: unknown; kind?: unknown; unlisted?: unknown }
        if (typeof body.title === 'string') title = body.title.slice(0, 80)
        if (typeof body.password === 'string' && body.password.length > 0) {
          const err = validatePassword(body.password)
          if (err) { json(res, 400, { error: err }); return true }
          password = body.password
        }
        if (body.kind !== undefined) {
          if (!isRoomKind(body.kind)) { json(res, 400, { error: '房间类型不合法' }); return true }
          kind = body.kind
        }
        if (body.unlisted !== undefined) {
          if (typeof body.unlisted !== 'boolean') { json(res, 400, { error: '房间列表公开设置不合法' }); return true }
          unlisted = body.unlisted
        }
      }
    } catch (error) {
      logBadBody(req, pathname, error)
      json(res, 400, { error: '请求格式不正确' })
      return true
    }

    const hash = password ? await hashPassword(password) : null
    // 归属凭证：只在创建时生成并返回一次，服务端只存摘要
    const ownerToken = generateOwnerToken()
    const ownerHash = await hashPassword(ownerToken, 'owner')

    const room = registry.allocate(title, hash, ownerHash, (code) =>
      features?.forms?.hasCode(code) === true || features?.enroll?.hasCode(code) === true, kind, unlisted)
    if (!room) {
      log.warn('room-limit', { ip: createIp })
      json(res, 503, { error: '房间数量已达上限' })
      return true
    }

    audit.info('room-created', {
      room: room.code,
      kind: room.kind,
      ip: createIp,
      hasPassword: hash !== null,
      unlisted: room.unlisted,
    })

    json(res, 201, {
      code: room.code,
      name: room.name,
      title: room.title,
      kind: room.kind,
      // 只回传「是否设了口令」，绝不回传口令或摘要
      hasPassword: room.passwordHash !== null,
      unlisted: room.unlisted,
      // 仅此一次返回；客户端应存入 localStorage
      ownerToken,
    })
    return true
  }

  // 关闭房间：必须提供创建时拿到的 ownerToken
  const closeMatch = /^\/api\/rooms\/([^/]+)\/close$/.exec(pathname)
  if (closeMatch && req.method === 'POST') {
    const code = normalizeShortCode(decodeURIComponent(closeMatch[1]!))
    if (!code) { json(res, 400, { error: '短码格式不合法' }); return true }

    const room = registry.get(code)
    if (!room) { json(res, 404, { error: '房间不存在' }); return true }
    if (room.closed) { json(res, 409, { error: '房间已关闭' }); return true }

    // 没有归属凭证的房间不可被关闭（例如直接通过 URL 进入的房间）
    if (room.ownerHash === null) {
      json(res, 403, { error: '该房间没有创建者凭证，无法关闭' })
      return true
    }

    const ip = requestIp(req)
    const ownerKey = `${ip}|${code}`
    const ownerBlockedMs = ownerAuthFailures.blockedFor(ownerKey)
    if (ownerBlockedMs > 0) {
      log.warn('owner-auth-throttled', {
        room: code, action: 'close', ip, retryAfterMs: ownerBlockedMs,
      })
      json(res, 429, { error: '创建者凭证尝试过于频繁，请稍后再试' }, {
        'Retry-After': String(Math.max(1, Math.ceil(ownerBlockedMs / 1000))),
      })
      return true
    }

    let token = ''
    try {
      const raw = await readBody(req)
      if (raw) {
        const body = JSON.parse(raw) as { ownerToken?: unknown }
        if (typeof body.ownerToken === 'string') token = body.ownerToken
      }
    } catch (error) {
      logBadBody(req, pathname, error)
      json(res, 400, { error: '请求格式不正确' })
      return true
    }

    // 恒定时间比较摘要，避免时序侧信道
    const provided = await hashPassword(token, 'owner')
    if (!timingSafeEqual(provided, room.ownerHash)) {
      const justBlocked = ownerAuthFailures.recordFailure(ownerKey)
      log.warn('owner-auth-failed', {
        room: code, action: 'close', ip,
        ...(justBlocked ? { blockMs: ownerAuthFailures.blockDurationMs } : {}),
      })
      json(res, 403, { error: '只有创建者可以关闭该房间' })
      return true
    }
    ownerAuthFailures.recordSuccess(ownerKey)

    registry.close(room.name)
    // 仅标记不够：已连接的用户仍能继续编辑，必须主动断开
    const kicked = disconnectRoom?.(room.name) ?? 0
    audit.info('room-closed', {
      room: room.code,
      actor: 'owner',
      kicked,
      ip: requestIp(req),
    })
    json(res, 200, { ok: true, code: room.code, closedAt: room.closedAt, kicked })
    return true
  }

/** 管理接口统一鉴权：限流封禁返回 429，令牌错误返回 401 */
  const requireAdmin = (): boolean => {
    // 与网络来源策略保持同一 IP 解析，避免直连客户端伪造 XFF 绕过限流
    const ip = clientAddressForPolicy(req) ?? requestIp(req)
    const blockedMs = adminTokenFailures.blockedFor(ip)
    if (blockedMs > 0) {
      log.warn('admin-auth-throttled', {
        ip,
        method: req.method,
        path: pathname,
        retryAfterMs: blockedMs,
      })
      json(res, 429, { error: '管理令牌尝试过于频繁，请稍后再试' }, {
        'Retry-After': String(Math.max(1, Math.ceil(blockedMs / 1000))),
      })
      return false
    }
    if (verifyAdmin(req.headers as Record<string, string | string[] | undefined>)) {
      adminTokenFailures.recordSuccess(ip)
      return true
    }
    const justBlocked = adminTokenFailures.recordFailure(ip)
    log.warn('admin-auth-failed', {
      ip,
      method: req.method,
      path: pathname,
      ...(justBlocked ? { blockMs: adminTokenFailures.blockDurationMs } : {}),
    })
    json(res, 401, { error: '需要管理令牌（Authorization: Bearer <token>）' })
    return false
  }

  // 管理端操作审计查询：复用管理令牌/网络来源限制；返回最新在前的持久化审计记录
  if (pathname === '/api/admin/audit' && req.method === 'GET') {
    if (!requireAdmin()) return true
    const url = new URL(req.url ?? '/', 'http://localhost')
    const parsed = parseAuditQueryParams(url.searchParams)
    if (!parsed.ok) { json(res, 400, { error: parsed.error }); return true }
    const auditStore = featureContext.auditStore
    if (!auditStore) { json(res, 404, { error: '操作审计未启用' }); return true }
    json(res, 200, auditStore.query(parsed.query))
    return true
  }

  // 管理端删除收集表：清理全部已登记分片文档与填写数据
  const adminRemoveCollect = /^\/api\/admin\/collect-forms\/([^/]+)$/.exec(pathname)
  if (adminRemoveCollect && req.method === 'DELETE') {
    if (!requireAdmin()) return true
    let decoded: string
    try { decoded = decodeURIComponent(adminRemoveCollect[1]!) } catch { json(res, 400, { error: '短码格式不合法' }); return true }
    const formId = normalizeShortCode(decoded)
    if (!formId) { json(res, 400, { error: '短码格式不合法' }); return true }
    const forms = features?.forms
    if (!forms) { json(res, 404, { error: '收集表服务未启用' }); return true }
    const release = acquireExport(res, featureContext.guards, 'collect', formId)
    if (!release) return true
    try {
      let removed: { id: string; shardCount: number } | null
      try {
        removed = await forms.deleteForm(formId)
      } catch (error) {
        if (error instanceof CollectPersistenceError) {
          log.error('collect-remove-persist-failed', { form: formId, error })
          json(res, 503, { error: '收集表暂时无法删除，请稍后重试' })
          return true
        }
        throw error
      }
      if (!removed) { json(res, 404, { error: '收集表不存在' }); return true }
      featureContext.exportJobs?.removeResourceJobs('collect', removed.id)
      let filesRemoved = 0
      for (let index = 0; index < removed.shardCount; index++) {
        const docName = collectShardDocName(removed.id, index)
        if (features?.dropDocument) {
          if (await features.dropDocument(docName)) filesRemoved += 1
        } else {
          disconnectRoom?.(docName)
          if (removeRoomFile(docName)) filesRemoved += 1
        }
      }
      audit.info('collect-form-removed', {
        form: removed.id, actor: 'admin', shards: removed.shardCount, filesRemoved, ip: requestIp(req),
      })
      json(res, 200, { ok: true, id: removed.id, shards: removed.shardCount, filesRemoved })
      return true
    } finally {
      release()
    }
  }

  // 管理端删除选课系统：清理课程、名单、幂等状态并断开实时订阅
  const adminRemoveEnroll = /^\/api\/admin\/enroll-systems\/([^/]+)$/.exec(pathname)
  if (adminRemoveEnroll && req.method === 'DELETE') {
    if (!requireAdmin()) return true
    let decoded: string
    try { decoded = decodeURIComponent(adminRemoveEnroll[1]!) } catch { json(res, 400, { error: '短码格式不合法' }); return true }
    const systemId = normalizeShortCode(decoded)
    if (!systemId) { json(res, 400, { error: '短码格式不合法' }); return true }
    const enroll = features?.enroll
    if (!enroll) { json(res, 404, { error: '选课服务未启用' }); return true }
    const release = acquireExport(res, featureContext.guards, 'enroll', systemId)
    if (!release) return true
    try {
      const deleted = await enroll.deleteSystem(systemId)
      featureContext.exportJobs?.removeResourceJobs('enroll', deleted.id)
      audit.info('enroll-system-deleted', { system: deleted.id, actor: 'admin', ip: requestIp(req) })
      json(res, 200, { ok: true, id: deleted.id })
    } catch (error) {
      if (error instanceof EnrollNotFoundError) { json(res, 404, { error: error.message }); return true }
      if (error instanceof EnrollPersistenceError) {
        log.error('enroll-remove-persist-failed', { system: systemId, error })
        json(res, 503, { error: '选课系统暂时无法删除，请稍后重试' })
        return true
      }
      throw error
    } finally {
      release()
    }
    return true
  }

  // 创建者修改房间标题：需 ownerToken
  const titleMatch = /^\/api\/rooms\/([^/]+)\/title$/.exec(pathname)
  if (titleMatch && req.method === 'POST') {
    const code = normalizeShortCode(decodeURIComponent(titleMatch[1]!))
    if (!code) { json(res, 400, { error: '短码格式不合法' }); return true }

    const room = registry.get(code)
    if (!room) { json(res, 404, { error: '房间不存在' }); return true }
    if (room.closed) { json(res, 409, { error: '房间已关闭' }); return true }
    if (room.ownerHash === null) {
      json(res, 403, { error: '该房间没有创建者凭证，无法修改' })
      return true
    }

    const ip = requestIp(req)
    const ownerKey = `${ip}|${code}`
    const ownerBlockedMs = ownerAuthFailures.blockedFor(ownerKey)
    if (ownerBlockedMs > 0) {
      log.warn('owner-auth-throttled', {
        room: code, action: 'title', ip, retryAfterMs: ownerBlockedMs,
      })
      json(res, 429, { error: '创建者凭证尝试过于频繁，请稍后再试' }, {
        'Retry-After': String(Math.max(1, Math.ceil(ownerBlockedMs / 1000))),
      })
      return true
    }

    let token = ''
    let title = ''
    try {
      const raw = await readBody(req)
      if (raw) {
        const body = JSON.parse(raw) as { ownerToken?: unknown; title?: unknown }
        if (typeof body.ownerToken === 'string') token = body.ownerToken
        if (typeof body.title === 'string') title = body.title.trim()
      }
    } catch (error) {
      logBadBody(req, pathname, error)
      json(res, 400, { error: '请求格式不正确' })
      return true
    }

    const provided = await hashPassword(token, 'owner')
    if (!timingSafeEqual(provided, room.ownerHash)) {
      const justBlocked = ownerAuthFailures.recordFailure(ownerKey)
      log.warn('owner-auth-failed', {
        room: code, action: 'title', ip,
        ...(justBlocked ? { blockMs: ownerAuthFailures.blockDurationMs } : {}),
      })
      json(res, 403, { error: '只有创建者可以修改该房间' })
      return true
    }
    ownerAuthFailures.recordSuccess(ownerKey)
    if (!title) { json(res, 400, { error: '标题不能为空' }); return true }

    registry.setTitle(room.name, title)
    audit.info('room-renamed', { room: code, actor: 'owner', ip: requestIp(req) })
    json(res, 200, { ok: true, code: room.code, title: registry.get(code)?.title })
    return true
  }

  // 管理端修改任意房间标题：凭管理令牌
  const adminTitle = /^\/api\/admin\/rooms\/([^/]+)\/title$/.exec(pathname)
  if (adminTitle && req.method === 'POST') {
    if (!requireAdmin()) return true
    const code = normalizeShortCode(decodeURIComponent(adminTitle[1]!))
    if (!code) { json(res, 400, { error: '短码格式不合法' }); return true }
    const room = registry.get(code)
    if (!room) { json(res, 404, { error: '房间不存在' }); return true }

    let title = ''
    try {
      const raw = await readBody(req)
      if (raw) {
        const body = JSON.parse(raw) as { title?: unknown }
        if (typeof body.title === 'string') title = body.title.trim()
      }
    } catch (error) {
      logBadBody(req, pathname, error)
      json(res, 400, { error: '请求格式不正确' })
      return true
    }
    if (!title) { json(res, 400, { error: '标题不能为空' }); return true }

    registry.setTitle(room.name, title)
    audit.info('room-renamed', { room: code, actor: 'admin', ip: requestIp(req) })
    json(res, 200, { ok: true, code: room.code, title: registry.get(code)?.title })
    return true
  }

  // 管理面板：列出全部房间（含已关闭）
  if (pathname === '/api/admin/rooms' && req.method === 'GET') {
    if (!requireAdmin()) return true
    const usage = diskUsageByRoom()
    const rooms = registry.adminList().map((r) => {
      const live = countOf?.(r.code)
      const withUsers = live === undefined ? r : { ...r, users: live }
      // 磁盘占用按房间附上，便于发现异常增长的文档
      return { ...withUsers, diskBytes: usage.get(r.code) ?? 0 }
    })
    const collectUsage = (formId: string): number => {
      const prefix = `collect-${formId}-shard-`
      let bytes = 0
      for (const [docName, size] of usage) {
        if (docName.startsWith(prefix)) bytes += size
      }
      return bytes
    }
    const collectForms = (features?.forms?.adminList() ?? []).map((form) => ({
      ...form,
      diskBytes: collectUsage(form.id),
    }))
    const enrollSystems = features?.enroll?.adminList() ?? []
    const mem = process.memoryUsage()
    const stats = {
      total: rooms.length,
      active: rooms.filter((r) => !r.closed).length,
      closed: rooms.filter((r) => r.closed).length,
      users: rooms.reduce((n, r) => n + r.users, 0),
      collectForms: collectForms.length,
      enrollSystems: enrollSystems.length,
    }
    // 运行时指标：判断服务健康与是否需要扩容
    const runtime = {
      uptimeSec: Math.floor(process.uptime()),
      rssMB: Math.round(mem.rss / 1048576),
      heapUsedMB: Math.round(mem.heapUsed / 1048576),
      nodeVersion: process.version,
      diskBytes: totalDiskUsage(),
    }
    json(res, 200, { rooms, collectForms, enrollSystems, stats, runtime, ts: Date.now() })
    return true
  }

  // 管理端强制关闭任意房间（无需创建者 token，凭管理令牌）
  const adminClose = /^\/api\/admin\/rooms\/([^/]+)\/close$/.exec(pathname)
  if (adminClose && req.method === 'POST') {
    if (!requireAdmin()) return true
    const code = normalizeShortCode(decodeURIComponent(adminClose[1]!))
    if (!code) { json(res, 400, { error: '短码格式不合法' }); return true }

    const room = registry.get(code)
    if (!room) { json(res, 404, { error: '房间不存在' }); return true }
    if (room.closed) { json(res, 409, { error: '房间已关闭' }); return true }

    registry.close(room.name)
    const kicked = disconnectRoom?.(room.name) ?? 0
    audit.info('room-closed', {
      room: room.code,
      actor: 'admin',
      kicked,
      ip: requestIp(req),
    })
    json(res, 200, { ok: true, code: room.code, closedAt: room.closedAt, kicked })
    return true
  }

  // 管理端彻底删除房间（关闭后再删除，清理列表）
  const adminRemove = /^\/api\/admin\/rooms\/([^/]+)$/.exec(pathname)
  if (adminRemove && req.method === 'DELETE') {
    if (!requireAdmin()) return true
    const code = normalizeShortCode(decodeURIComponent(adminRemove[1]!))
    if (!code) { json(res, 400, { error: '短码格式不合法' }); return true }
    const room = registry.get(code)
    if (!room) { json(res, 404, { error: '房间不存在' }); return true }
    // 先持久化移除注册表；这一步失败时什么都不改动，原房间与 .ydoc 完整保留。
    registry.remove(room.name)
    let fileRemoved = false
    try {
      if (features?.dropDocument) {
        // 拒绝旧连接写入、卸载活跃文档、抑制待处理/卸载落盘后删除 .ydoc。
        fileRemoved = await features.dropDocument(room.name)
      } else {
        // 未接入协同层（或直接调用 handleApi 的测试/嵌入场景）：断开连接并严格删除文件。
        disconnectRoom?.(room.name)
        fileRemoved = removeRoomFileStrict(room.code)
      }
    } catch (error) {
      // 删除链路中途失败：恢复注册表记录并保留原 .ydoc，便于重连或重试删除。
      let restored = false
      try {
        // 连接已被断开，恢复时把在线人数清零并重新开始空闲计时。
        room.users = 0
        room.idleSince = Date.now()
        const users = countOf?.(room.name) ?? 0
        restored = registry.restore({ ...room, users, idleSince: users ? null : Date.now() })
      } catch (restoreError) {
        log.error('room-remove-rollback-failed', { room: code, error: restoreError })
      }
      log.error('room-remove-failed', { room: code, error, restored })
      json(res, 503, { error: restored
        ? '房间删除失败，已恢复房间登记，请稍后重试'
        : '房间删除未完成，请管理员检查数据目录和服务日志' })
      return true
    }
    audit.info('room-removed', {
      room: code,
      actor: 'admin',
      fileRemoved,
      ip: requestIp(req),
    })
    json(res, 200, { ok: true, code, fileRemoved })
    return true
  }

  // 短码查询
  const m = /^\/api\/rooms\/([^/]+)$/.exec(pathname)
  if (m && req.method === 'GET') {
    const code = normalizeShortCode(decodeURIComponent(m[1]!))
    if (!code) { json(res, 400, { error: '短码格式不合法' }); return true }
    // 只查询，不创建。
    // 之前用 ensure() 有一个真实漏洞：管理端删除的房间，任何人 GET
    // 该短码就能重建出一个「无主房间」——没有创建者凭证（关不掉）、
    // 也没有口令，成为无法管理的孤儿记录。
    const room = registry.get(code)
    if (!room) { json(res, 404, { error: '房间不存在' }); return true }
    if (room.closed) { json(res, 410, { error: '房间已关闭' }); return true }
    const live = countOf?.(room.name)
    json(res, 200, {
      code: room.code,
      name: room.name,
      title: room.title,
      kind: room.kind,
      users: live ?? room.users,
      hasPassword: room.passwordHash !== null,
      unlisted: room.unlisted,
    })
    return true
  }

  // 管理令牌校验（供前端登录管理面板时确认）
  if (pathname === '/api/admin/verify' && req.method === 'GET') {
    if (!requireAdmin()) return true
    json(res, 200, { ok: true })
    return true
  }

  // 健康检查
  if (pathname === '/api/health' && req.method === 'GET') {
    json(res, 200, { ok: true, ts: Date.now() })
    return true
  }

  log.debug('not-found', { method: req.method, path: pathname, ip: requestIp(req) })
  json(res, 404, { error: 'not found' })
  return true
}
