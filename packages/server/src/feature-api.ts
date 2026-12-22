import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { normalizeShortCode } from '@colanwrite/shared/protocol'
import { generateOwnerToken } from '@colanwrite/shared/roomOwner'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import { collectShardDocName } from '@colanwrite/shared/collect'
import { enrollAdminCan, type EnrollAdminPermission } from '@colanwrite/shared/enroll'
import {
  normalizeOwnerTransferCode, OWNER_TRANSFER_CODE_LENGTH,
  type OwnerTransferKind, type OwnerTransferRedeemResponse,
} from '@colanwrite/shared/ownerTransfer'
import {
  isExportJobFormat, isExportJobId,
  type ExportJobFormat, type ExportJobKind,
} from '@colanwrite/shared/exportJobs'
import {
  ExportJobBusyError, ExportJobLimitError, ExportJobPersistenceError,
  type ExportJobActor, type ExportJobDownloadInfo, type ExportJobService,
} from './export-jobs.ts'
import {
  EnrollConflictError, EnrollNotFoundError, EnrollPersistenceError, EnrollValidationError,
  MAX_ENROLL_IDENTITY_TOKEN_LENGTH,
  type EnrollService,
} from './enroll.ts'
import {
  CollectClosedError, CollectLimitError, CollectNotFoundError, CollectPersistenceError,
  CollectValidationError, type CollectService,
} from './forms.ts'
import { createFeatureGuards, type FeatureAction, type FeatureGuards } from './rateLimit.ts'
import { OwnerTransferLimitError, OwnerTransferStore } from './ownerTransfer.ts'
import { hideAuditFields, parseAuditQueryParams, type AuditQuery, type AuditStore } from './audit-store.ts'
import { logger } from './logger.ts'
import { requestIp } from './request.ts'
import { streamCollectWorkbook, streamEnrollWorkbook, type StreamingExportWorkbook } from './excel-export.ts'
import { CSV_MIME, streamCollectCsv, streamEnrollCsv } from './csv-export.ts'
import { XLSX_MIME, streamZip } from '@colanwrite/shared/xlsx'
import {
  EXPORT_ARCHIVE_MAX_RESOURCES, EXPORT_ARCHIVE_MAX_TOKEN_LENGTH,
  exportArchiveFilename, isExportArchiveFormat, isExportArchiveKind,
  type ExportArchiveFormat,
} from '@colanwrite/shared/exportArchive'

const log = logger.child('api')
const audit = logger.child('audit')

function json(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
    ...(extraHeaders ?? {}),
  })
  res.end(payload)
}

export interface FeatureApiContext {
  guards: FeatureGuards
  ownerTransfers: OwnerTransferStore
  /** 由 stack 注入：物理移除分片中的墓碑行（未连接协同层时不可用） */
  compactRows?: (documentName: string) => Promise<{ removed: number; remaining: number }>
  /** 由 stack 注入：断开分片连接并清理 .ydoc（未连接协同层时不可用） */
  dropDocument?: (documentName: string) => Promise<boolean>
  /** 由 stack 注入：持久化操作审计存储（未启用时为 null/undefined） */
  auditStore?: AuditStore | null
  /** 由 stack 注入：后台导出任务持久化队列（未启用时为 null/undefined） */
  exportJobs?: ExportJobService | null
}

/** 每个服务栈可注入自己的防护/转移码存储；直接调用处理函数时退化为模块级默认值 */
export function createFeatureApiContext(): FeatureApiContext {
  return { guards: createFeatureGuards(), ownerTransfers: new OwnerTransferStore() }
}

let defaultContext: FeatureApiContext | null = null
export function getDefaultFeatureApiContext(): FeatureApiContext {
  defaultContext ??= createFeatureApiContext()
  return defaultContext
}

const MAX_FEATURE_OWNER_TOKEN_LENGTH = 128
const MAX_IDENTIFY_CREDENTIAL_LENGTH = 512

/** 429 限流响应：统一错误结构与 Retry-After（秒） */
function rateLimited(res: ServerResponse, message: string, retryAfterMs: number): void {
  json(res, 429, { error: message }, {
    'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
  })
}

/** 按 IP + 操作 + 可选作用域限流；超限直接写 429 并返回 false */
function allowFeatureRequest(
  req: IncomingMessage,
  res: ServerResponse,
  guards: FeatureGuards,
  action: FeatureAction,
  scope = '',
): boolean {
  const ip = requestIp(req)
  const scopePart = scope ? `|${scope}` : ''
  const decision = guards.consume(action, `${ip}${scopePart}`)
  if (decision.allowed) return true
  log.warn('feature-rate-limited', {
    ip,
    action,
    scope: scope || undefined,
    retryAfterMs: decision.retryAfterMs,
  })
  rateLimited(res, '操作过于频繁，请稍后再试', decision.retryAfterMs)
  return false
}

/**
 * 带 ETag 的 JSON 响应：高频只读公开快照/公开表头在内容未变时返回 304，
 * 减少重复序列化传输；仍保留 no-store，客户端必须显式带 If-None-Match 才会命中。
 */
function jsonEtag(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  const etag = `"${createHash('sha1').update(payload).digest('base64url')}"`
  const rawInm = req.headers['if-none-match']
  const inm = Array.isArray(rawInm) ? rawInm.join(',') : rawInm
  const matched = typeof inm === 'string' && inm.split(',').some((tag) => {
    const trimmed = tag.trim()
    return trimmed === '*' || trimmed === etag
  })
  const headers: Record<string, string | number> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
    ETag: etag,
  }
  if (status === 200 && matched) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  headers['Content-Type'] = 'application/json; charset=utf-8'
  headers['Content-Length'] = Buffer.byteLength(payload)
  res.writeHead(status, headers)
  res.end(payload)
}

/** 下载 .xlsx：二进制响应必须显式给长度与 Content-Disposition，中文名用 RFC 5987 编码 */
/** RFC 5987 的 attr-char 不包含 ' ( ) * !，encodeURIComponent 会保留它们，需要额外编码 */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** 流式发送 .xlsx / .csv：分块写出，无 Content-Length；返回实际写入字节数供审计与测试 */
async function sendStreamingExport(
  res: ServerResponse,
  payload: Pick<StreamingExportWorkbook, 'filename' | 'asciiFilename' | 'chunks'>,
  contentType: string,
): Promise<number> {
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${payload.asciiFilename}"; filename*=UTF-8''${encodeRfc5987(payload.filename)}`,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Disposition',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  })
  let bytes = 0
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk))
      callback(null, chunk)
    },
  })
  await pipeline(Readable.from(payload.chunks), counter, res)
  return bytes
}

/** 发送后台任务已生成到磁盘的导出文件：带 Content-Length、Content-Disposition 与 no-store */
async function sendStoredExport(
  res: ServerResponse,
  info: Extract<ExportJobDownloadInfo, { state: 'ready' }>,
  contentType: string,
): Promise<number> {
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(info.bytes),
    'Content-Disposition': `attachment; filename="${info.asciiFilename}"; filename*=UTF-8''${encodeRfc5987(info.filename)}`,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Disposition',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  })
  let bytes = 0
  const counter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk))
      callback(null, chunk)
    },
  })
  await pipeline(createReadStream(info.filePath), counter, res)
  return bytes
}

function respondExportJobError(res: ServerResponse, error: unknown): void {
  if (error instanceof ExportJobBusyError) {
    json(res, 409, { error: error.message })
    return
  }
  if (error instanceof ExportJobLimitError) {
    log.warn('export-job-limit', { error: error.message })
    json(res, 503, { error: error.message })
    return
  }
  if (error instanceof ExportJobPersistenceError) {
    log.error('export-job-persist-failed', { error })
    json(res, 503, { error: error.message })
    return
  }
  throw error
}

/**
 * 后台导出任务路由（选课/收集表共用）：
 *   POST   <base>/export-jobs                 { format?: 'xlsx'|'csv' } -> 202 { job }
 *   GET    <base>/export-jobs                 列表（新→旧，最多 20）
 *   GET    <base>/export-jobs/:id             单个任务状态
 *   GET    <base>/export-jobs/:id/download    已完成任务文件；未完成/失败 409，文件丢失 410
 * 所有路由均先经过资源创建者鉴权；任务与资源短码绑定，不能跨资源读取。
 */
async function handleExportJobsRoute(params: {
  req: IncomingMessage
  res: ServerResponse
  pathname: string
  tail: string
  kind: ExportJobKind
  resourceId: string
  context: FeatureApiContext
  authorize: () => Promise<ExportJobActor | null>
}): Promise<boolean> {
  const { req, res, pathname, tail, kind, resourceId, context, authorize } = params
  const createOrList = tail === 'export-jobs'
  const jobMatch = /^export-jobs\/([^/]+)(?:\/(download))?$/.exec(tail)
  if (!createOrList && !jobMatch) return false
  if (!createOrList && req.method !== 'GET') return false

  const exportJobs = context.exportJobs
  if (!exportJobs) {
    json(res, 404, { error: '后台导出任务未启用' })
    return true
  }
  const { guards } = context
  const auditScope = kind === 'enroll' ? { system: resourceId } : { form: resourceId }

  if (createOrList && req.method === 'POST') {
    const body = await readJsonObject(req, pathname)
    if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
    const rawFormat = body['format'] ?? 'xlsx'
    if (!isExportJobFormat(rawFormat)) {
      json(res, 400, { error: '导出格式仅支持 xlsx 或 csv' })
      return true
    }
    const format: ExportJobFormat = rawFormat
    // 读完请求后再校验当前资源与角色，避免沿用读取请求体前的权限。
    const actor = await authorize()
    if (!actor) return true
    if (!allowFeatureRequest(req, res, guards, 'export', resourceId)) return true
    try {
      const job = exportJobs.create(kind, resourceId, format, actor)
      audit.info(`${kind}-export-job-created`, {
        ...auditScope, actor, job: job.id, format, ip: requestIp(req),
      })
      json(res, 202, { job })
    } catch (error) {
      respondExportJobError(res, error)
    }
    return true
  }

  if (createOrList && req.method === 'GET') {
    if (!(await authorize())) return true
    json(res, 200, { jobs: exportJobs.list(kind, resourceId) })
    return true
  }

  if (!jobMatch) return false
  const actor = await authorize()
  if (!actor) return true
  const jobId = decodeSegment(jobMatch[1] ?? '')
  if (!jobId || !isExportJobId(jobId)) {
    json(res, 404, { error: '导出任务不存在' })
    return true
  }
  const isDownload = jobMatch[2] === 'download'
  if (!isDownload) {
    const job = exportJobs.get(kind, resourceId, jobId)
    if (!job) { json(res, 404, { error: '导出任务不存在' }); return true }
    json(res, 200, { job })
    return true
  }
  if (!allowFeatureRequest(req, res, guards, 'export', resourceId)) return true
  const info = exportJobs.getDownloadInfo(kind, resourceId, jobId)
  if (!info) { json(res, 404, { error: '导出任务不存在' }); return true }
  if (info.state === 'not-ready') {
    json(res, 409, { error: '导出任务尚未完成，请稍后重试', job: info.job })
    return true
  }
  if (info.state === 'failed') {
    json(res, 409, { error: info.job.error ?? '导出任务失败，请重新创建导出任务', job: info.job })
    return true
  }
  if (info.state === 'missing') {
    json(res, 410, { error: info.job.error ?? '导出文件已丢失，请重新创建导出任务', job: info.job })
    return true
  }
  const release = acquireExport(res, guards, kind, resourceId)
  if (!release) return true
  try {
    const bytes = await sendStoredExport(
      res,
      info,
      info.job.format === 'csv' ? CSV_MIME : XLSX_MIME,
    )
    audit.info(`${kind}-export-job-downloaded`, {
      ...auditScope, actor, job: info.job.id, format: info.job.format, bytes, ip: requestIp(req),
    })
  } catch (error) {
    if (!res.headersSent) throw error
    log.warn(`${kind}-export-job-download-failed`, {
      ...auditScope, actor, job: info.job.id, format: info.job.format, ip: requestIp(req), error,
    })
    res.destroy()
  } finally {
    release()
  }
  return true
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

function logBadBody(req: IncomingMessage, pathname: string, error: unknown): void {
  const tooLarge = error instanceof Error && error.message === 'payload too large'
  log.warn('bad-request', {
    ip: requestIp(req),
    method: req.method,
    path: pathname,
    reason: tooLarge ? 'payload-too-large' : 'invalid-json',
  })
}

/** 解析 JSON 对象请求体；空体/非法 JSON 返回 null，由调用方给 400 */
async function readJsonObject(req: IncomingMessage, pathname: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readBody(req)
    if (!raw.trim()) return null
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch (error) {
    logBadBody(req, pathname, error)
    return null
  }
}

/**
 * 解析 Authorization: Bearer 头。`present` 区分“未携带认证头”和“携带了但格式/长度不合法”，
 * 供学生公开接口在后者时明确返回 401 而不是退化匿名访问。
 */
function readBearer(req: IncomingMessage, maxLength: number): { present: boolean; token: string | null } {
  const raw = req.headers['authorization']
  if (raw === undefined) return { present: false, token: null }
  if (typeof raw !== 'string') return { present: true, token: null }
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  const token = match?.[1]?.trim()
  return { present: true, token: token && token.length <= maxLength ? token : null }
}

/** 创建者凭证 Bearer 解析：沿用 128 字符上限，身份 token 不得复用此上限 */
function bearerToken(req: IncomingMessage): string | null {
  return readBearer(req, MAX_FEATURE_OWNER_TOKEN_LENGTH).token
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function decodeShortCode(raw: string): string | null {
  const decoded = decodeSegment(raw)
  return decoded === null ? null : normalizeShortCode(decoded)
}

function enrollStatus(result: { ok: boolean; reason?: string }): number {
  if (result.ok) return 200
  if (result.reason === 'SYSTEM_NOT_FOUND') return 404
  if (result.reason === 'INVALID' || result.reason === 'NONCE_REUSED') return 400
  if (result.reason === 'COURSE_NOT_FOUND') return 404
  // FULL / DUPLICATE / NOT_ENROLLED 是正常业务裁决，HTTP 层仍返回 200
  return 200
}

/** 创建者凭证失败冷却（按 IP + 应用类型 + 短码），成功校验后清除失败记录 */
async function authorizeOwner(
  req: IncomingMessage,
  res: ServerResponse,
  guards: FeatureGuards,
  kind: 'enroll' | 'collect',
  id: string,
  verify: (token: string) => Promise<boolean>,
  notFoundMessage: string,
  exists: boolean,
): Promise<boolean> {
  if (!exists) { json(res, 404, { error: notFoundMessage }); return false }
  const ip = requestIp(req)
  const key = `${kind}-owner|${ip}|${id}`
  const blockedMs = guards.cooldown.blockedFor(key)
  if (blockedMs > 0) {
    log.warn('owner-auth-throttled', { kind, id, ip, retryAfterMs: blockedMs })
    rateLimited(res, '管理权限尝试过于频繁，请稍后再试', blockedMs)
    return false
  }
  const token = bearerToken(req)
  if (!token) { json(res, 401, { error: '需要管理权限' }); return false }
  if (!(await verify(token))) {
    const justBlocked = guards.cooldown.recordFailure(key)
    audit.warn('owner-auth-failed', {
      kind, id, ip,
      ...(justBlocked ? { blockMs: guards.cooldown.blockDurationMs } : {}),
    })
    json(res, 403, { error: '管理权限无效' })
    return false
  }
  guards.cooldown.recordSuccess(key)
  return true
}

/**
 * 选课系统管理鉴权：支持创建者与管理员凭证，并按所需权限级别校验。
 * 返回实际权限（owner/view/manage/delete）；失败时已写出响应并返回 null。
 * 凭证无效计入失败冷却；凭证有效但权限不足只返回 403，不计入失败次数。
 */
async function authorizeEnrollAccess(
  req: IncomingMessage,
  res: ServerResponse,
  service: EnrollService,
  guards: FeatureGuards,
  systemId: string,
  required: EnrollAdminPermission,
): Promise<EnrollAdminPermission | null> {
  if (!service.hasSystem(systemId)) {
    json(res, 404, { error: '选课系统不存在' })
    return null
  }
  const ip = requestIp(req)
  const key = `enroll-owner|${ip}|${systemId}`
  const blockedMs = guards.cooldown.blockedFor(key)
  if (blockedMs > 0) {
    log.warn('owner-auth-throttled', { kind: 'enroll', id: systemId, ip, retryAfterMs: blockedMs })
    rateLimited(res, '管理权限尝试过于频繁，请稍后再试', blockedMs)
    return null
  }
  const token = bearerToken(req)
  if (!token) { json(res, 401, { error: '需要管理权限' }); return null }
  const permission = await service.verifyAccess(systemId, token)
  if (!permission) {
    const justBlocked = guards.cooldown.recordFailure(key)
    audit.warn('owner-auth-failed', {
      kind: 'enroll', id: systemId, ip,
      ...(justBlocked ? { blockMs: guards.cooldown.blockDurationMs } : {}),
    })
    json(res, 403, { error: '管理权限无效' })
    return null
  }
  if (!enrollAdminCan(permission, required)) {
    audit.warn('enroll-admin-forbidden', {
      system: systemId, role: permission, required, ip,
    })
    json(res, 403, { error: '当前管理权限不足，无法执行该操作' })
    return null
  }
  guards.cooldown.recordSuccess(key)
  return permission
}

async function authorizeEnrollOwner(
  req: IncomingMessage,
  res: ServerResponse,
  service: EnrollService,
  guards: FeatureGuards,
  systemId: string,
): Promise<boolean> {
  return (await authorizeEnrollAccess(req, res, service, guards, systemId, 'owner')) !== null
}

async function authorizeFormOwner(
  req: IncomingMessage,
  res: ServerResponse,
  service: CollectService,
  guards: FeatureGuards,
  formId: string,
): Promise<boolean> {
  return authorizeOwner(
    req, res, guards, 'collect', formId,
    (token) => service.verifyOwner(formId, token),
    '收集表不存在', service.get(formId) !== null,
  )
}

/** 同资源的导出和删除共享互斥；占用中返回 409。 */
export function acquireExport(
  res: ServerResponse,
  guards: FeatureGuards,
  kind: 'enroll' | 'collect',
  id: string,
): (() => void) | null {
  const release = guards.exportGate.tryAcquire(`${kind}|${id}`)
  if (!release) {
    log.warn('export-busy', { kind, id })
    json(res, 409, { error: '该资源已有导出任务正在进行，请稍后重试' })
    return null
  }
  return release
}

/** 选课配额 API（多系统）：公开接口脱敏、管理接口校验创建者、学号由身份 token 解析。 */
export async function handleEnrollApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  service: EnrollService | null | undefined,
  context: FeatureApiContext = getDefaultFeatureApiContext(),
): Promise<boolean> {
  const isEnroll = pathname === '/api/enroll' || pathname.startsWith('/api/enroll/')
  if (!isEnroll) return false
  if (!service) { json(res, 404, { error: '选课功能暂未开放' }); return true }
  const { guards } = context

  try {
    if (pathname === '/api/enroll/systems' && req.method === 'POST') {
      if (!allowFeatureRequest(req, res, guards, 'create')) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const ownerToken = generateOwnerToken()
      const ownerHash = await hashPassword(ownerToken)
      const system = service.createSystem(body, ownerHash)
      audit.info('enroll-system-created', { system: system.id, ip: requestIp(req) })
      json(res, 201, { system, ownerToken })
      return true
    }

    const match = /^\/api\/enroll\/systems\/([^/]+)(?:\/(.*))?$/.exec(pathname)
    if (!match) {
      log.debug('enroll-not-found', { method: req.method, path: pathname, ip: requestIp(req) })
      json(res, 404, { error: 'not found' })
      return true
    }
    const systemId = decodeShortCode(match[1]!)
    if (!systemId) { json(res, 400, { error: '短码格式不正确' }); return true }
    const tail = match[2] ?? ''

    if (tail === 'audit' && req.method === 'GET') {
      if (!(await authorizeEnrollAccess(req, res, service, guards, systemId, 'view'))) return true
      const auditStore = context.auditStore
      if (!auditStore) { json(res, 404, { error: '操作审计未启用' }); return true }
      const url = new URL(req.url ?? '/', 'http://localhost')
      const parsed = parseAuditQueryParams(url.searchParams)
      if (!parsed.ok) { json(res, 400, { error: parsed.error }); return true }
      // 创建者只能查看当前系统的事件：忽略 system/form/room/kind 等过滤，强制 system=systemId。
      // 同时从响应中隐藏 ip，避免暴露管理员或其他用户的网络来源；保留 actor/event/ts/course 等关键字段。
      const ownerQuery: AuditQuery = { limit: parsed.query.limit, system: systemId }
      if (parsed.query.beforeSeq !== undefined) ownerQuery.beforeSeq = parsed.query.beforeSeq
      if (parsed.query.event !== undefined) ownerQuery.event = parsed.query.event
      if (parsed.query.level !== undefined) ownerQuery.level = parsed.query.level
      const result = auditStore.query(ownerQuery)
      json(res, 200, {
        entries: hideAuditFields(result.entries, ['ip']),
        nextBeforeSeq: result.nextBeforeSeq,
        total: result.total,
      })
      return true
    }

    if (tail === 'public' && req.method === 'GET') {
      if (!service.hasSystem(systemId)) { json(res, 404, { error: '选课系统不存在' }); return true }
      // 学生身份 token 比创建者凭证长（签名声明），单独放开上限；无效/超长 token 明确 401
      const auth = readBearer(req, MAX_ENROLL_IDENTITY_TOKEN_LENGTH)
      const viewer = auth.token ? service.resolveIdentity(systemId, auth.token) : null
      if (auth.present && !viewer) {
        json(res, 401, { ok: false, reason: 'IDENTITY_REQUIRED', error: '身份验证已失效，请重新验证' })
        return true
      }
      const state = service.publicSnapshot(systemId, viewer)
      if (!state) { json(res, 404, { error: '选课系统不存在' }); return true }
      jsonEtag(req, res, 200, { state })
      return true
    }

    if (tail === 'identify' && req.method === 'POST') {
      if (!service.hasSystem(systemId)) {
        json(res, 404, { ok: false, reason: 'SYSTEM_NOT_FOUND', error: '选课系统不存在' })
        return true
      }
      if (!allowFeatureRequest(req, res, guards, 'identify', systemId)) return true
      const ip = requestIp(req)
      const cooldownKey = `identify|${ip}|${systemId}`
      const blockedMs = guards.cooldown.blockedFor(cooldownKey)
      if (blockedMs > 0) {
        audit.warn('enroll-identify-throttled', { system: systemId, ip, retryAfterMs: blockedMs })
        rateLimited(res, '身份验证尝试过于频繁，请稍后再试', blockedMs)
        return true
      }
      const body = await readJsonObject(req, pathname)
      if (!body) {
        json(res, 400, { ok: false, reason: 'INVALID', error: '提交内容有误，请重试' })
        return true
      }
      // 只限制凭证长度，不记录原始凭证或学号
      const credential = body['credential']
      if (typeof credential === 'string' && credential.length > MAX_IDENTIFY_CREDENTIAL_LENGTH) {
        guards.cooldown.recordFailure(cooldownKey)
        audit.warn('enroll-identify-failed', { system: systemId, ip, reason: 'INVALID' })
        json(res, 400, { ok: false, reason: 'INVALID', error: '身份凭证过长' })
        return true
      }
      const result = await service.identify(systemId, body)
      if (!result.ok) {
        if (result.reason === 'INVALID' || result.reason === 'REJECTED') {
          const justBlocked = guards.cooldown.recordFailure(cooldownKey)
          audit.warn('enroll-identify-failed', {
            system: systemId,
            ip,
            reason: result.reason,
            ...(justBlocked ? { blockMs: guards.cooldown.blockDurationMs } : {}),
          })
        } else {
          audit.warn('enroll-identify-failed', { system: systemId, ip, reason: result.reason })
        }
        const status = result.reason === 'SYSTEM_NOT_FOUND' ? 404
          : result.reason === 'INVALID' ? 400
            : result.reason === 'UNAVAILABLE' ? 503 : 401
        json(res, status, result)
        return true
      }
      guards.cooldown.recordSuccess(cooldownKey)
      audit.info('enroll-identify', {
        system: systemId,
        ip,
        provider: result.identity.provider,
        provisional: result.identity.provisional,
      })
      json(res, 200, result)
      return true
    }

    if (tail === 'admin' && req.method === 'GET') {
      const role = await authorizeEnrollAccess(req, res, service, guards, systemId, 'view')
      if (!role) return true
      const state = service.adminSnapshot(systemId, role)
      if (!state) { json(res, 404, { error: '选课系统不存在' }); return true }
      json(res, 200, { state })
      return true
    }

    if (tail === 'delete' && req.method === 'POST') {
      const role = await authorizeEnrollAccess(req, res, service, guards, systemId, 'delete')
      if (!role) return true
      const release = acquireExport(res, guards, 'enroll', systemId)
      if (!release) return true
      try {
        const deleted = await service.deleteSystem(systemId)
        context.exportJobs?.removeResourceJobs('enroll', deleted.id)
        audit.info('enroll-system-deleted', { system: deleted.id, actor: role, ip: requestIp(req) })
        json(res, 200, { ok: true, id: deleted.id })
      } finally {
        release()
      }
      return true
    }

    if (tail === 'owner-transfer' && req.method === 'POST') {
      if (!(await authorizeEnrollOwner(req, res, service, guards, systemId))) return true
      if (!allowFeatureRequest(req, res, guards, 'ownerTransfer', systemId)) return true
      try {
        const issued = await context.ownerTransfers.issue('enroll', systemId)
        audit.info('enroll-owner-transfer-issued', {
          system: systemId, actor: 'owner', expiresAt: issued.expiresAt, ip: requestIp(req),
        })
        json(res, 200, issued)
      } catch (error) {
        if (error instanceof OwnerTransferLimitError) {
          log.warn('owner-transfer-limit', { kind: 'enroll', id: systemId, ip: requestIp(req) })
          json(res, 503, { error: error.message })
          return true
        }
        throw error
      }
      return true
    }

    if (req.method === 'POST' && tail === 'identity-config') {
      const role = await authorizeEnrollAccess(req, res, service, guards, systemId, 'manage')
      if (!role) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', systemId)) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const system = await service.setStudentIdRule(systemId, body)
      audit.info('enroll-identity-rule-updated', { system: systemId, actor: role, ip: requestIp(req) })
      json(res, 200, { system })
      return true
    }

    if (req.method === 'POST' && tail === 'confirm-policy') {
      const role = await authorizeEnrollAccess(req, res, service, guards, systemId, 'manage')
      if (!role) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', systemId)) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const system = await service.setConfirmPolicy(systemId, body)
      audit.info('enroll-confirm-policy-updated', {
        system: systemId,
        confirmDrop: system.confirmDrop,
        confirmCancelWaitlist: system.confirmCancelWaitlist,
        actor: role,
        ip: requestIp(req),
      })
      json(res, 200, { system })
      return true
    }

    if (tail === 'admins' && req.method === 'GET') {
      if (!(await authorizeEnrollAccess(req, res, service, guards, systemId, 'owner'))) return true
      const state = service.adminSnapshot(systemId, 'owner')
      json(res, 200, { admins: state?.admins ?? [] })
      return true
    }

    if (tail === 'admins' && req.method === 'POST') {
      if (!(await authorizeEnrollAccess(req, res, service, guards, systemId, 'owner'))) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', systemId)) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const created = await service.createAdmin(systemId, body)
      audit.info('enroll-admin-created', {
        system: systemId, admin: created.admin.id, role: created.admin.role, actor: 'owner', ip: requestIp(req),
      })
      json(res, 201, created)
      return true
    }

    const adminRoute = /^admins\/([^/]+)\/revoke$/.exec(tail)
    if (adminRoute && req.method === 'POST') {
      if (!(await authorizeEnrollAccess(req, res, service, guards, systemId, 'owner'))) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', systemId)) return true
      const adminId = decodeSegment(adminRoute[1]!)
      if (adminId === null) { json(res, 400, { error: '管理员编号格式不正确' }); return true }
      await service.revokeAdmin(systemId, adminId)
      audit.info('enroll-admin-revoked', { system: systemId, admin: adminId, actor: 'owner', ip: requestIp(req) })
      json(res, 200, { ok: true, id: adminId })
      return true
    }

    if (await handleExportJobsRoute({
      req, res, pathname, tail, kind: 'enroll', resourceId: systemId, context,
      authorize: () => authorizeEnrollAccess(req, res, service, guards, systemId, 'view'),
    })) return true

    if ((tail === 'export.xlsx' || tail === 'export.csv') && req.method === 'GET') {
      const role = await authorizeEnrollAccess(req, res, service, guards, systemId, 'view')
      if (!role) return true
      if (!allowFeatureRequest(req, res, guards, 'export', systemId)) return true
      const release = acquireExport(res, guards, 'enroll', systemId)
      if (!release) return true
      const format = tail === 'export.csv' ? 'csv' : 'xlsx'
      try {
        const state = service.adminSnapshot(systemId)
        if (!state) { json(res, 404, { error: '选课系统不存在' }); return true }
        try {
          const payload = format === 'csv' ? streamEnrollCsv(state) : streamEnrollWorkbook(state)
          const bytes = await sendStreamingExport(res, payload, format === 'csv' ? CSV_MIME : XLSX_MIME)
          audit.info('enroll-exported', { system: systemId, actor: role, format, bytes, ip: requestIp(req) })
        } catch (error) {
          if (!res.headersSent) throw error
          log.warn('enroll-export-stream-failed', { system: systemId, actor: role, format, ip: requestIp(req), error })
          res.destroy()
        }
      } finally {
        release()
      }
      return true
    }

    if (req.method === 'POST' && (tail === 'start' || tail === 'close' || tail === 'schedule' || tail === 'schedule-close')) {
      const role = await authorizeEnrollAccess(req, res, service, guards, systemId, 'manage')
      if (!role) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', systemId)) return true
      if (tail === 'schedule' || tail === 'schedule-close') {
        const body = await readJsonObject(req, pathname)
        if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
        if (tail === 'schedule') {
          const system = await service.scheduleStart(systemId, body)
          audit.info('enroll-system-scheduled', { system: systemId, actor: role, startAt: system.startAt, ip: requestIp(req) })
          json(res, 200, { system })
          return true
        }
        const system = await service.scheduleClose(systemId, body)
        audit.info('enroll-system-close-scheduled', { system: systemId, actor: role, closeAt: system.closeAt, ip: requestIp(req) })
        json(res, 200, { system })
        return true
      }
      const system = tail === 'start'
        ? await service.startSystem(systemId)
        : await service.closeSystem(systemId)
      audit.info(tail === 'start' ? 'enroll-system-started' : 'enroll-system-closed', {
        system: systemId, actor: role, ip: requestIp(req),
      })
      json(res, 200, { system })
      return true
    }

    if (req.method === 'POST' && tail === 'waitlist/remove') {
      const role = await authorizeEnrollAccess(req, res, service, guards, systemId, 'manage')
      if (!role) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', systemId)) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      await service.removeWaitlistedStudent(systemId, body)
      audit.info('enroll-waitlist-removed', {
        system: systemId, courseId: body['courseId'], actor: role, ip: requestIp(req),
      })
      json(res, 200, { state: service.adminSnapshot(systemId, role) })
      return true
    }

    if (req.method === 'POST' &&
        (tail === 'enroll' || tail === 'drop' || tail === 'waitlist' || tail === 'waitlist/cancel')) {
      if (!service.hasSystem(systemId)) { json(res, 404, { error: '选课系统不存在' }); return true }
      const rateAction = tail === 'enroll' || tail === 'waitlist' ? 'enroll' : 'drop'
      if (!allowFeatureRequest(req, res, guards, rateAction, systemId)) return true
      const body = await readJsonObject(req, pathname)
      if (!body) {
        json(res, 400, { ok: false, reason: 'INVALID', courseId: '', studentId: '', error: '提交内容有误，请重试' })
        return true
      }
      const identityToken = typeof body['identityToken'] === 'string' ? body['identityToken'] : null
      const identity = identityToken ? service.resolveIdentity(systemId, identityToken) : null
      if (!identity) {
        json(res, 401, {
          ok: false,
          reason: 'IDENTITY_REQUIRED',
          courseId: typeof body['courseId'] === 'string' ? body['courseId'] : '',
          studentId: '',
          error: '请先完成身份识别',
        })
        return true
      }
      const request = { courseId: body['courseId'], studentId: identity.studentId, nonce: body['nonce'] }
      const action = {
        enroll: 'enroll', drop: 'drop', waitlist: 'joinWaitlist', 'waitlist/cancel': 'cancelWaitlist',
      } as const
      const result = await service[action[tail]](systemId, request)
      json(res, enrollStatus(result), result)
      if (result.ok) {
        const event = {
          enroll: 'enroll', drop: 'enroll-drop', waitlist: 'enroll-waitlist-joined', 'waitlist/cancel': 'enroll-waitlist-cancelled',
        }
        audit.info(event[tail], {
          system: systemId, courseId: result.courseId, ip: requestIp(req),
        })
      }
      return true
    }

    if (tail === 'courses' && req.method === 'POST') {
      const role = await authorizeEnrollAccess(req, res, service, guards, systemId, 'manage')
      if (!role) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', systemId)) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const course = await service.addCourse(systemId, body)
      audit.info('enroll-course-added', { system: systemId, course: course.id, actor: role, ip: requestIp(req) })
      json(res, 201, { course })
      return true
    }

    const courseRoute = /^courses\/([^/]+)\/(update|remove)$/.exec(tail)
    if (courseRoute && req.method === 'POST') {
      const role = await authorizeEnrollAccess(req, res, service, guards, systemId, 'manage')
      if (!role) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', systemId)) return true
      const courseId = decodeSegment(courseRoute[1]!)
      if (courseId === null) { json(res, 400, { error: '课程编号格式不正确' }); return true }
      if (courseRoute[2] === 'update') {
        const body = await readJsonObject(req, pathname)
        if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
        const course = await service.updateCourse(systemId, courseId, body)
        audit.info('enroll-course-updated', { system: systemId, course: course.id, actor: role, ip: requestIp(req) })
        json(res, 200, { course })
        return true
      }
      await service.removeCourse(systemId, courseId)
      audit.info('enroll-course-removed', { system: systemId, course: courseId, actor: role, ip: requestIp(req) })
      json(res, 200, { ok: true })
      return true
    }

    log.debug('enroll-not-found', { method: req.method, path: pathname, ip: requestIp(req) })
    json(res, 404, { error: 'not found' })
    return true
  } catch (error) {
    if (error instanceof EnrollPersistenceError) {
      log.error('enroll-persist-failed', { method: req.method, path: pathname, ip: requestIp(req), error })
      if (!res.headersSent) json(res, 503, { error: '选课状态暂时无法保存，请稍后重试' })
      return true
    }
    if (error instanceof EnrollNotFoundError) { json(res, 404, { error: error.message }); return true }
    if (error instanceof EnrollValidationError) { json(res, 400, { error: error.message }); return true }
    if (error instanceof EnrollConflictError) { json(res, 409, { error: error.message }); return true }
    throw error
  }
}

/**
 * 收集表 API（默认仅创建者可见全部内容）：
 *   POST /api/forms                               创建（返回一次性 ownerToken）
 *   GET  /api/forms/:id/public                    填写者公开表头（无行/汇总/分片数）
 *   POST /api/forms/:id/responses                 填写者提交（服务端校验并写入 Y.Doc）
 *   GET  /api/forms/:id                           创建者读取表定义
 *   GET  /api/forms/:id/shards                    创建者分片清单与行数
 *   POST /api/forms/:id/shards/next               创建者开放下一分片
 *   GET  /api/forms/:id/summary                   创建者跨分片汇总
 */
export async function handleFormsApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  service: CollectService | null | undefined,
  context: FeatureApiContext = getDefaultFeatureApiContext(),
): Promise<boolean> {
  const isForms = pathname === '/api/forms' || pathname.startsWith('/api/forms/')
  if (!isForms) return false
  if (!service) { json(res, 404, { error: '收集表功能暂未开放' }); return true }
  const { guards } = context

  try {
    if (pathname === '/api/forms' && req.method === 'GET') {
      json(res, 403, { error: '收集表列表仅创建者可见，请通过创建记录或短码打开' })
      return true
    }
    if (pathname === '/api/forms' && req.method === 'POST') {
      if (!allowFeatureRequest(req, res, guards, 'create')) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const ownerToken = generateOwnerToken()
      const ownerHash = await hashPassword(ownerToken)
      const form = service.create(body, ownerHash)
      audit.info('collect-form-created', { form: form.id, columns: form.columns.length, ip: requestIp(req) })
      json(res, 201, { form, ownerToken })
      return true
    }

    const match = /^\/api\/forms\/([^/]+)(?:\/(.*))?$/.exec(pathname)
    if (!match) {
      log.debug('forms-not-found', { method: req.method, path: pathname, ip: requestIp(req) })
      json(res, 404, { error: 'not found' })
      return true
    }
    const formId = decodeShortCode(match[1]!)
    if (!formId) { json(res, 400, { error: '短码格式不正确' }); return true }
    const tail = match[2] ?? ''

    if (tail === 'public' && req.method === 'GET') {
      const form = service.publicForm(formId)
      if (!form) { json(res, 404, { error: '收集表不存在或已失效' }); return true }
      jsonEtag(req, res, 200, { form })
      return true
    }
    if (tail === 'responses' && req.method === 'POST') {
      if (!allowFeatureRequest(req, res, guards, 'formSubmit', formId)) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const result = await service.submitResponse(formId, body)
      audit.info('collect-response', { form: formId, ip: requestIp(req) })
      json(res, 201, result)
      return true
    }

    if (tail === '' && req.method === 'DELETE') {
      // 创建者删除收集表：先校验归属（未带凭证 401，非创建者 403），成功删除记录后再清理分片文档
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      const release = acquireExport(res, guards, 'collect', formId)
      if (!release) return true
      try {
        let removed: { id: string; shardCount: number } | null
        try {
          removed = await service.deleteForm(formId)
        } catch (error) {
          if (error instanceof CollectPersistenceError) {
            log.error('collect-delete-persist-failed', { form: formId, error })
            json(res, 503, { error: '收集表暂时无法删除，请稍后重试' })
            return true
          }
          throw error
        }
        if (!removed) { json(res, 404, { error: '收集表不存在' }); return true }
        context.exportJobs?.removeResourceJobs('collect', removed.id)
        let filesRemoved = 0
        for (let index = 0; index < removed.shardCount; index += 1) {
          const docName = collectShardDocName(removed.id, index)
          if (context.dropDocument && await context.dropDocument(docName)) filesRemoved += 1
        }
        audit.info('collect-form-deleted', {
          form: removed.id, actor: 'owner', shards: removed.shardCount, filesRemoved, ip: requestIp(req),
        })
        json(res, 200, { ok: true, id: removed.id, shardCount: removed.shardCount, filesRemoved })
      } finally {
        release()
      }
      return true
    }

    if (tail === '' && req.method === 'GET') {
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      const form = service.get(formId)
      if (!form) { json(res, 404, { error: '收集表不存在' }); return true }
      json(res, 200, { form })
      return true
    }

    if (tail === 'settings' && req.method === 'POST') {
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', formId)) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const form = await service.updateSettings(formId, body)
      audit.info('collect-settings-updated', {
        form: formId, status: form.status, deadlineAt: form.deadlineAt, ip: requestIp(req),
      })
      json(res, 200, { form })
      return true
    }

    if (tail === 'columns' && req.method === 'POST') {
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      if (!allowFeatureRequest(req, res, guards, 'columns', formId)) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const form = await service.updateColumns(formId, body)
      audit.info('collect-columns-updated', {
        form: formId, columns: form.columns.length, ip: requestIp(req),
      })
      json(res, 200, { form })
      return true
    }

    if (tail === 'compact' && req.method === 'POST') {
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', formId)) return true
      const form = service.get(formId)
      if (!form) { json(res, 404, { error: '收集表不存在' }); return true }
      if (!context.compactRows) {
        json(res, 503, { error: '收集表行压实通道未就绪' })
        return true
      }
      let removed = 0
      let remaining = 0
      for (let index = 0; index < form.shardCount; index++) {
        const result = await context.compactRows(collectShardDocName(formId, index))
        removed += result.removed
        remaining += result.remaining
      }
      audit.info('collect-compacted', {
        form: formId, shards: form.shardCount, removed, remaining, ip: requestIp(req),
      })
      json(res, 200, { ok: true, removed, remaining, shards: form.shardCount })
      return true
    }

    const rowRoute = /^rows\/([^/]+)\/(update|delete)$/.exec(tail)
    if (rowRoute && req.method === 'POST') {
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', formId)) return true
      const rowId = decodeSegment(rowRoute[1]!)
      if (rowId === null || !rowId) { json(res, 400, { error: '记录编号格式不正确' }); return true }
      if (rowRoute[2] === 'update') {
        const body = await readJsonObject(req, pathname)
        if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
        const result = await service.updateResponse(formId, rowId, body)
        audit.info('collect-response-updated', { form: formId, row: rowId, ip: requestIp(req) })
        json(res, 200, result)
        return true
      }
      const result = await service.deleteResponse(formId, rowId)
      audit.info('collect-response-deleted', { form: formId, row: rowId, ip: requestIp(req) })
      json(res, 200, result)
      return true
    }

    if (tail === 'owner-transfer' && req.method === 'POST') {
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      if (!allowFeatureRequest(req, res, guards, 'ownerTransfer', formId)) return true
      try {
        const issued = await context.ownerTransfers.issue('collect', formId)
        audit.info('collect-owner-transfer-issued', {
          form: formId, actor: 'owner', expiresAt: issued.expiresAt, ip: requestIp(req),
        })
        json(res, 200, issued)
      } catch (error) {
        if (error instanceof OwnerTransferLimitError) {
          log.warn('owner-transfer-limit', { kind: 'collect', id: formId, ip: requestIp(req) })
          json(res, 503, { error: error.message })
          return true
        }
        throw error
      }
      return true
    }

    if (tail === 'shards/next' && req.method === 'POST') {
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      if (!allowFeatureRequest(req, res, guards, 'settings', formId)) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const result = service.allocateNextShard(formId, body['afterIndex'])
      if (!result.ok) {
        json(res, result.status, {
          error: result.error,
          ...(result.shardCount !== undefined ? { shardCount: result.shardCount } : {}),
        })
        return true
      }
      if (result.created) {
        audit.info('collect-shard-opened', { form: formId, index: result.index, ip: requestIp(req) })
      }
      json(res, 200, { index: result.index, shardCount: result.shardCount, created: result.created })
      return true
    }

    if (tail === 'shards' && req.method === 'GET') {
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      const list = service.shards(formId)
      if (!list) { json(res, 404, { error: '收集表不存在' }); return true }
      json(res, 200, list)
      return true
    }

    if (await handleExportJobsRoute({
      req, res, pathname, tail, kind: 'collect', resourceId: formId, context,
      authorize: async () => (await authorizeFormOwner(req, res, service, guards, formId)) ? 'owner' : null,
    })) return true

    if ((tail === 'export.xlsx' || tail === 'export.csv') && req.method === 'GET') {
      const format = tail === 'export.csv' ? 'csv' : 'xlsx'
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      if (!allowFeatureRequest(req, res, guards, 'export', formId)) return true
      const release = acquireExport(res, guards, 'collect', formId)
      if (!release) return true
      try {
        let data: ReturnType<CollectService['exportData']> = null
        try {
          data = service.exportData(formId)
        } catch (error) {
          if (error instanceof CollectPersistenceError) {
            log.error('collect-export-read-failed', { form: formId, error })
            if (!res.headersSent) json(res, 503, { error: '无法读取收集表分片，导出已取消，请稍后重试' })
            return true
          }
          throw error
        }
        if (!data) { json(res, 404, { error: '收集表不存在' }); return true }
        try {
          const payload = format === 'csv'
            ? streamCollectCsv(data.form, data.rows)
            : streamCollectWorkbook(data.form, data.rows, { summary: data.summary })
          const bytes = await sendStreamingExport(res, payload, format === 'csv' ? CSV_MIME : XLSX_MIME)
          audit.info('collect-exported', { form: formId, actor: 'owner', format, bytes, ip: requestIp(req) })
        } catch (error) {
          if (!res.headersSent) throw error
          log.warn('collect-export-stream-failed', { form: formId, actor: 'owner', format, ip: requestIp(req), error })
          res.destroy()
        }
      } finally {
        release()
      }
      return true
    }

    if (tail === 'summary' && req.method === 'GET') {
      if (!(await authorizeFormOwner(req, res, service, guards, formId))) return true
      const summary = service.summary(formId)
      if (!summary) { json(res, 404, { error: '收集表不存在' }); return true }
      json(res, 200, { summary })
      return true
    }

    log.debug('forms-not-found', { method: req.method, path: pathname, ip: requestIp(req) })
    json(res, 404, { error: 'not found' })
    return true
  } catch (error) {
    if (error instanceof CollectClosedError) {
      json(res, 409, { error: error.message, reason: error.reason })
      return true
    }
    if (error instanceof CollectValidationError) { json(res, 400, { error: error.message }); return true }
    if (error instanceof CollectNotFoundError) { json(res, 404, { error: error.message }); return true }
    if (error instanceof CollectLimitError) {
      log.warn('collect-limit', { ip: requestIp(req), error: error.message })
      json(res, 503, { error: error.message })
      return true
    }
    if (error instanceof CollectPersistenceError) {
      log.error('collect-persist-failed', { method: req.method, path: pathname, ip: requestIp(req), error })
      if (!res.headersSent) json(res, 503, { error: '收集表信息暂时无法保存，请稍后重试' })
      return true
    }
    throw error
  }
}

export interface OwnerTransferServices {
  enroll?: EnrollService | null
  forms?: CollectService | null
}

/** 归档内条目名唯一化：保留扩展名，重名追加 -2、-3… */
function uniqueArchiveEntryName(rawName: string, used: Set<string>): string {
  const cleaned = rawName.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/]+/g, '-').trim() || 'export'
  if (!used.has(cleaned)) return cleaned
  const dot = cleaned.lastIndexOf('.')
  const base = dot > 0 ? cleaned.slice(0, dot) : cleaned
  const extension = dot > 0 ? cleaned.slice(dot) : ''
  for (let index = 2; ; index++) {
    const candidate = `${base}-${index}${extension}`
    if (!used.has(candidate)) return candidate
  }
}

/**
 * 服务端跨资源流式归档：
 *   POST /api/export-archive { format?: 'xlsx'|'csv', resources: [{ kind, id, ownerToken }, ...] }
 * 每个资源必须提供自己的创建者凭证，逐个校验后占用全部导出互斥锁，再按请求顺序
 * 用 streamZip 边生成边发送 ZIP（外层条目保持 STORED，不再二次压缩）。
 * 任一资源不存在/凭证无效/导出互斥时整体失败，不返回部分归档；令牌不写入日志。
 */
export async function handleExportArchiveApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  services: OwnerTransferServices,
  context: FeatureApiContext = getDefaultFeatureApiContext(),
): Promise<boolean> {
  if (pathname !== '/api/export-archive') return false
  if (req.method !== 'POST') {
    json(res, 404, { error: 'not found' })
    return true
  }
  const { guards } = context
  const enroll = services.enroll
  const forms = services.forms
  if (!enroll && !forms) {
    json(res, 404, { error: '导出功能暂未开放' })
    return true
  }
  if (!allowFeatureRequest(req, res, guards, 'export', 'archive')) return true
  const body = await readJsonObject(req, pathname)
  if (!body) {
    json(res, 400, { error: '提交内容有误，请重试' })
    return true
  }
  const rawFormat = body['format'] ?? 'xlsx'
  if (!isExportArchiveFormat(rawFormat)) {
    json(res, 400, { error: '导出格式仅支持 xlsx 或 csv' })
    return true
  }
  const format: ExportArchiveFormat = rawFormat
  const rawResources = body['resources']
  if (!Array.isArray(rawResources) || rawResources.length === 0) {
    json(res, 400, { error: '请选择至少一个要归档的资源' })
    return true
  }
  if (rawResources.length > EXPORT_ARCHIVE_MAX_RESOURCES) {
    json(res, 400, { error: `一次最多归档 ${EXPORT_ARCHIVE_MAX_RESOURCES} 个资源` })
    return true
  }

  const resources: Array<{
    kind: 'enroll' | 'collect'
    id: string
    ownerToken: string
  }> = []
  const seen = new Set<string>()
  let validationError: string | null = null
  for (const raw of rawResources) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      validationError = '归档资源格式不正确'
      break
    }
    const item = raw as Record<string, unknown>
    if (!isExportArchiveKind(item['kind'])) {
      validationError = '归档资源类型仅支持 enroll 或 collect'
      break
    }
    const id = normalizeShortCode(typeof item['id'] === 'string' ? item['id'] : '')
    if (!id) {
      validationError = '归档资源短码格式不正确'
      break
    }
    const token = item['ownerToken']
    if (typeof token !== 'string' || token.length === 0 || token.length > EXPORT_ARCHIVE_MAX_TOKEN_LENGTH) {
      validationError = '归档资源凭证格式不正确'
      break
    }
    const key = `${item['kind']}|${id}`
    if (seen.has(key)) {
      validationError = '归档列表中存在重复资源'
      break
    }
    seen.add(key)
    resources.push({ kind: item['kind'], id, ownerToken: token })
  }
  if (validationError) {
    json(res, 400, { error: validationError })
    return true
  }

  const ip = requestIp(req)
  for (const resource of resources) {
    if (resource.kind === 'enroll') {
      if (!enroll) { json(res, 404, { error: '选课功能暂未开放' }); return true }
      if (!enroll.hasSystem(resource.id)) { json(res, 404, { error: '选课系统不存在' }); return true }
    } else {
      if (!forms) { json(res, 404, { error: '收集表功能暂未开放' }); return true }
      if (!forms.get(resource.id)) { json(res, 404, { error: '收集表不存在' }); return true }
    }
  }

  for (const resource of resources) {
    const guardKind = resource.kind === 'enroll' ? 'enroll' : 'collect'
    const cooldownKey = `${guardKind}-owner|${ip}|${resource.id}`
    const blockedMs = guards.cooldown.blockedFor(cooldownKey)
    if (blockedMs > 0) {
      log.warn('owner-auth-throttled', {
        kind: guardKind, id: resource.id, ip, retryAfterMs: blockedMs,
      })
      rateLimited(res, '管理权限尝试过于频繁，请稍后再试', blockedMs)
      return true
    }
    const valid = resource.kind === 'enroll'
      ? await enroll!.verifyOwner(resource.id, resource.ownerToken)
      : await forms!.verifyOwner(resource.id, resource.ownerToken)
    if (!valid) {
      const justBlocked = guards.cooldown.recordFailure(cooldownKey)
      audit.warn('owner-auth-failed', {
        kind: guardKind, id: resource.id, ip,
        ...(justBlocked ? { blockMs: guards.cooldown.blockDurationMs } : {}),
      })
      json(res, 403, { error: '管理权限无效' })
      return true
    }
    guards.cooldown.recordSuccess(cooldownKey)
  }

  const releases: Array<() => void> = []
  const releaseAll = (): void => {
    for (const release of releases.splice(0)) release()
  }
  const entryNames = new Set<string>()
  const entries: Array<{
    name: string
    chunks: AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>
  }> = []
  try {
    for (const resource of resources) {
      const release = guards.exportGate.tryAcquire(`${resource.kind}|${resource.id}`)
      if (!release) {
        log.warn('export-busy', { kind: resource.kind, id: resource.id, job: 'archive' })
        json(res, 409, { error: '所选资源中有导出任务正在进行，请稍后重试' })
        return true
      }
      releases.push(release)
    }
    for (const resource of resources) {
      if (resource.kind === 'enroll') {
        const state = enroll!.adminSnapshot(resource.id)
        if (!state) { json(res, 404, { error: '选课系统不存在' }); return true }
        const payload = format === 'csv' ? streamEnrollCsv(state) : streamEnrollWorkbook(state)
        const name = uniqueArchiveEntryName(payload.filename, entryNames)
        entryNames.add(name)
        entries.push({ name, chunks: payload.chunks })
      } else {
        let data: ReturnType<CollectService['exportData']> = null
        try {
          data = forms!.exportData(resource.id)
        } catch (error) {
          if (error instanceof CollectPersistenceError) {
            log.error('export-archive-read-failed', { format, ip, error })
            if (!res.headersSent) json(res, 503, { error: '无法读取收集表分片，归档已取消，请稍后重试' })
            return true
          }
          throw error
        }
        if (!data) { json(res, 404, { error: '收集表不存在' }); return true }
        const payload = format === 'csv'
          ? streamCollectCsv(data.form, data.rows)
          : streamCollectWorkbook(data.form, data.rows, { summary: data.summary })
        const name = uniqueArchiveEntryName(payload.filename, entryNames)
        entryNames.add(name)
        entries.push({ name, chunks: payload.chunks })
      }
    }
    const filenames = exportArchiveFilename(format)
    try {
      const bytes = await sendStreamingExport(res, {
        filename: filenames.filename,
        asciiFilename: filenames.asciiFilename,
        chunks: streamZip(entries),
      }, 'application/zip')
      audit.info('export-archive-generated', {
        resources: resources.map((resource) => `${resource.kind}:${resource.id}`),
        format,
        bytes,
        ip,
      })
    } catch (error) {
      if (!res.headersSent) throw error
      log.warn('export-archive-stream-failed', { format, ip, error })
      res.destroy()
    }
  } finally {
    releaseAll()
  }
  return true
}

/**
 * 管理权限一次性转移码兑换（无账号、无后门）：
 * 持有者先在自己的管理界面生成短期一次性码，新设备提交兑换；
 * 服务端原子认领转移码后轮换目标凭证摘要，旧设备凭证立即失效。
 */
export async function handleOwnerTransferApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  services: OwnerTransferServices,
  context: FeatureApiContext = getDefaultFeatureApiContext(),
): Promise<boolean> {
  if (pathname !== '/api/owner-transfer/redeem') return false
  if (req.method !== 'POST') {
    json(res, 404, { error: 'not found' })
    return true
  }
  const { guards, ownerTransfers } = context
  if (!allowFeatureRequest(req, res, guards, 'ownerTransfer')) return true
  const body = await readJsonObject(req, pathname)
  if (!body) {
    json(res, 400, { error: '转移码格式不正确' })
    return true
  }
  const rawCode = body['code']
  if (typeof rawCode !== 'string' || normalizeOwnerTransferCode(rawCode) === null) {
    json(res, 400, { error: `请输入有效的 ${OWNER_TRANSFER_CODE_LENGTH} 位转移码` })
    return true
  }
  const claim = await ownerTransfers.claim(rawCode)
  if (!claim) {
    json(res, 404, { error: '转移码无效、已过期或已被使用' })
    return true
  }
  const ip = requestIp(req)
  const targetKind: OwnerTransferKind = claim.kind
  let title = ''
  let createdAt = 0
  try {
    const ownerToken = generateOwnerToken()
    const ownerHash = await hashPassword(ownerToken)
    if (targetKind === 'enroll') {
      const enroll = services.enroll
      if (!enroll) { claim.complete(); json(res, 503, { error: '选课功能暂未开放' }); return true }
      const system = enroll.getSystem(claim.id)
      if (!system) { claim.complete(); json(res, 404, { error: '选课系统不存在' }); return true }
      title = system.title
      createdAt = system.createdAt
      await enroll.rotateOwnerHash(claim.id, ownerHash)
      claim.complete()
      const payload: OwnerTransferRedeemResponse = {
        kind: targetKind, id: claim.id, title, ownerToken, createdAt,
      }
      audit.info('owner-transfer-redeemed', { kind: targetKind, id: claim.id, actor: 'owner', ip })
      json(res, 200, payload)
      return true
    }
    const forms = services.forms
    if (!forms) { claim.complete(); json(res, 503, { error: '收集表功能暂未开放' }); return true }
    const form = forms.get(claim.id)
    if (!form) { claim.complete(); json(res, 404, { error: '收集表不存在' }); return true }
    title = form.title
    createdAt = form.createdAt
    await forms.rotateOwnerHash(claim.id, ownerHash)
    claim.complete()
    const payload: OwnerTransferRedeemResponse = {
      kind: targetKind, id: claim.id, title, ownerToken, createdAt,
    }
    audit.info('owner-transfer-redeemed', { kind: targetKind, id: claim.id, actor: 'owner', ip })
    json(res, 200, payload)
    return true
  } catch (error) {
    claim.restore()
    if (error instanceof EnrollNotFoundError || error instanceof CollectNotFoundError) {
      json(res, 404, { error: error.message })
      return true
    }
    if (error instanceof EnrollValidationError || error instanceof CollectValidationError) {
      json(res, 400, { error: error.message })
      return true
    }
    if (error instanceof EnrollPersistenceError || error instanceof CollectPersistenceError) {
      log.error('owner-transfer-persist-failed', { kind: targetKind, id: claim.id, ip, error })
      json(res, 503, { error: '管理权限暂时无法保存，请稍后重试' })
      return true
    }
    throw error
  }
}
