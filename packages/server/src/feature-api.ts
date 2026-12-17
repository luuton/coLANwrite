import type { IncomingMessage, ServerResponse } from 'node:http'
import { normalizeShortCode } from '@colanwrite/shared/protocol'
import { generateOwnerToken } from '@colanwrite/shared/roomOwner'
import { hashPassword } from '@colanwrite/shared/roomAuth'
import {
  EnrollConflictError, EnrollNotFoundError, EnrollPersistenceError, EnrollValidationError,
  type EnrollService,
} from './enroll.ts'
import {
  CollectLimitError, CollectNotFoundError, CollectPersistenceError, CollectValidationError,
  type CollectService,
} from './forms.ts'
import { logger } from './logger.ts'
import { requestIp } from './request.ts'
import { buildCollectWorkbook, buildEnrollWorkbook, type ExportWorkbook } from './excel-export.ts'
import { XLSX_MIME } from '@colanwrite/shared/xlsx'

const log = logger.child('api')
const audit = logger.child('audit')

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

/** 下载 .xlsx：二进制响应必须显式给长度与 Content-Disposition，中文名用 RFC 5987 编码 */
/** RFC 5987 的 attr-char 不包含 ' ( ) * !，encodeURIComponent 会保留它们，需要额外编码 */
function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
}

function sendWorkbook(res: ServerResponse, workbook: ExportWorkbook): void {
  const body = Buffer.from(workbook.bytes)
  res.writeHead(200, {
    'Content-Type': XLSX_MIME,
    'Content-Length': body.length,
    'Content-Disposition': `attachment; filename="${workbook.asciiFilename}"; filename*=UTF-8''${encodeRfc5987(workbook.filename)}`,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Content-Disposition',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  })
  res.end(body)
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

function bearerToken(req: IncomingMessage): string | null {
  const raw = req.headers['authorization']
  if (typeof raw !== 'string') return null
  const match = /^Bearer\s+(.+)$/i.exec(raw.trim())
  const token = match?.[1]?.trim()
  return token ? token : null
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

async function authorizeEnrollOwner(
  req: IncomingMessage,
  res: ServerResponse,
  service: EnrollService,
  systemId: string,
): Promise<boolean> {
  if (!service.hasSystem(systemId)) { json(res, 404, { error: '选课系统不存在' }); return false }
  const token = bearerToken(req)
  if (!token) { json(res, 401, { error: '需要管理权限' }); return false }
  if (!(await service.verifyOwner(systemId, token))) {
    json(res, 403, { error: '管理权限无效' })
    return false
  }
  return true
}

async function authorizeFormOwner(
  req: IncomingMessage,
  res: ServerResponse,
  service: CollectService,
  formId: string,
): Promise<boolean> {
  if (!service.get(formId)) { json(res, 404, { error: '收集表不存在' }); return false }
  const token = bearerToken(req)
  if (!token) { json(res, 401, { error: '需要管理权限' }); return false }
  if (!(await service.verifyOwner(formId, token))) {
    json(res, 403, { error: '管理权限无效' })
    return false
  }
  return true
}

/** 选课配额 API（多系统）：公开接口脱敏、管理接口校验创建者、学号由身份 token 解析。 */
export async function handleEnrollApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  service: EnrollService | null | undefined,
): Promise<boolean> {
  const isEnroll = pathname === '/api/enroll' || pathname.startsWith('/api/enroll/')
  if (!isEnroll) return false
  if (!service) { json(res, 404, { error: '选课功能暂未开放' }); return true }

  try {
    if (pathname === '/api/enroll/systems' && req.method === 'POST') {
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

    if (tail === 'public' && req.method === 'GET') {
      if (!service.hasSystem(systemId)) { json(res, 404, { error: '选课系统不存在' }); return true }
      const token = bearerToken(req)
      const viewer = token ? service.resolveIdentity(systemId, token) : null
      if (token && !viewer) {
        json(res, 401, { ok: false, reason: 'IDENTITY_REQUIRED', error: '身份验证已失效，请重新验证' })
        return true
      }
      const state = service.publicSnapshot(systemId, viewer)
      if (!state) { json(res, 404, { error: '选课系统不存在' }); return true }
      json(res, 200, { state })
      return true
    }

    if (tail === 'identify' && req.method === 'POST') {
      if (!service.hasSystem(systemId)) {
        json(res, 404, { ok: false, reason: 'SYSTEM_NOT_FOUND', error: '选课系统不存在' })
        return true
      }
      const body = await readJsonObject(req, pathname)
      if (!body) {
        json(res, 400, { ok: false, reason: 'INVALID', error: '提交内容有误，请重试' })
        return true
      }
      const result = await service.identify(systemId, body)
      if (!result.ok) {
        const status = result.reason === 'SYSTEM_NOT_FOUND' ? 404
          : result.reason === 'INVALID' ? 400
            : result.reason === 'UNAVAILABLE' ? 503 : 401
        json(res, status, result)
        return true
      }
      json(res, 200, result)
      return true
    }

    if (tail === 'admin' && req.method === 'GET') {
      if (!(await authorizeEnrollOwner(req, res, service, systemId))) return true
      const state = service.adminSnapshot(systemId)
      if (!state) { json(res, 404, { error: '选课系统不存在' }); return true }
      json(res, 200, { state })
      return true
    }

    if (tail === 'delete' && req.method === 'POST') {
      if (!(await authorizeEnrollOwner(req, res, service, systemId))) return true
      const deleted = await service.deleteSystem(systemId)
      audit.info('enroll-system-deleted', { system: deleted.id, actor: 'owner', ip: requestIp(req) })
      json(res, 200, { ok: true, id: deleted.id })
      return true
    }

    if (req.method === 'POST' && tail === 'identity-config') {
      if (!(await authorizeEnrollOwner(req, res, service, systemId))) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const system = await service.setStudentIdRule(systemId, body)
      audit.info('enroll-identity-rule-updated', { system: systemId, ip: requestIp(req) })
      json(res, 200, { system })
      return true
    }

    if (tail === 'export.xlsx' && req.method === 'GET') {
      if (!(await authorizeEnrollOwner(req, res, service, systemId))) return true
      const state = service.adminSnapshot(systemId)
      if (!state) { json(res, 404, { error: '选课系统不存在' }); return true }
      const workbook = buildEnrollWorkbook(state)
      audit.info('enroll-exported', { system: systemId, actor: 'owner', bytes: workbook.bytes.length, ip: requestIp(req) })
      sendWorkbook(res, workbook)
      return true
    }

    if (req.method === 'POST' && (tail === 'start' || tail === 'close' || tail === 'schedule')) {
      if (!(await authorizeEnrollOwner(req, res, service, systemId))) return true
      if (tail === 'schedule') {
        const body = await readJsonObject(req, pathname)
        if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
        const system = await service.scheduleStart(systemId, body)
        audit.info('enroll-system-scheduled', { system: systemId, startAt: system.startAt, ip: requestIp(req) })
        json(res, 200, { system })
        return true
      }
      const system = tail === 'start'
        ? await service.startSystem(systemId)
        : await service.closeSystem(systemId)
      audit.info(tail === 'start' ? 'enroll-system-started' : 'enroll-system-closed', {
        system: systemId, actor: 'owner', ip: requestIp(req),
      })
      json(res, 200, { system })
      return true
    }

    if (req.method === 'POST' && (tail === 'enroll' || tail === 'drop')) {
      if (!service.hasSystem(systemId)) { json(res, 404, { error: '选课系统不存在' }); return true }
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
      const result = tail === 'enroll' ? await service.enroll(systemId, request) : await service.drop(systemId, request)
      json(res, enrollStatus(result), result)
      if (result.ok) {
        audit.info(tail === 'enroll' ? 'enroll' : 'enroll-drop', {
          system: systemId, courseId: result.courseId, ip: requestIp(req),
        })
      }
      return true
    }

    if (tail === 'courses' && req.method === 'POST') {
      if (!(await authorizeEnrollOwner(req, res, service, systemId))) return true
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const course = await service.addCourse(systemId, body)
      audit.info('enroll-course-added', { system: systemId, course: course.id, ip: requestIp(req) })
      json(res, 201, { course })
      return true
    }

    const courseRoute = /^courses\/([^/]+)\/(update|remove)$/.exec(tail)
    if (courseRoute && req.method === 'POST') {
      if (!(await authorizeEnrollOwner(req, res, service, systemId))) return true
      const courseId = decodeSegment(courseRoute[1]!)
      if (courseId === null) { json(res, 400, { error: '课程编号格式不正确' }); return true }
      if (courseRoute[2] === 'update') {
        const body = await readJsonObject(req, pathname)
        if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
        const course = await service.updateCourse(systemId, courseId, body)
        audit.info('enroll-course-updated', { system: systemId, course: course.id, ip: requestIp(req) })
        json(res, 200, { course })
        return true
      }
      await service.removeCourse(systemId, courseId)
      audit.info('enroll-course-removed', { system: systemId, course: courseId, ip: requestIp(req) })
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
): Promise<boolean> {
  const isForms = pathname === '/api/forms' || pathname.startsWith('/api/forms/')
  if (!isForms) return false
  if (!service) { json(res, 404, { error: '收集表功能暂未开放' }); return true }

  try {
    if (pathname === '/api/forms' && req.method === 'GET') {
      json(res, 403, { error: '收集表列表仅创建者可见，请通过创建记录或短码打开' })
      return true
    }
    if (pathname === '/api/forms' && req.method === 'POST') {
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
      json(res, 200, { form })
      return true
    }
    if (tail === 'responses' && req.method === 'POST') {
      const body = await readJsonObject(req, pathname)
      if (!body) { json(res, 400, { error: '提交内容有误，请重试' }); return true }
      const result = await service.submitResponse(formId, body)
      audit.info('collect-response', { form: formId, ip: requestIp(req) })
      json(res, 201, result)
      return true
    }

    if (tail === '' && req.method === 'GET') {
      if (!(await authorizeFormOwner(req, res, service, formId))) return true
      const form = service.get(formId)
      if (!form) { json(res, 404, { error: '收集表不存在' }); return true }
      json(res, 200, { form })
      return true
    }

    if (tail === 'shards/next' && req.method === 'POST') {
      if (!(await authorizeFormOwner(req, res, service, formId))) return true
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
      if (!(await authorizeFormOwner(req, res, service, formId))) return true
      const list = service.shards(formId)
      if (!list) { json(res, 404, { error: '收集表不存在' }); return true }
      json(res, 200, list)
      return true
    }

    if (tail === 'export.xlsx' && req.method === 'GET') {
      if (!(await authorizeFormOwner(req, res, service, formId))) return true
      const data = service.exportData(formId)
      if (!data) { json(res, 404, { error: '收集表不存在' }); return true }
      const workbook = buildCollectWorkbook(data.form, data.rows, { summary: data.summary })
      audit.info('collect-exported', { form: formId, actor: 'owner', bytes: workbook.bytes.length, ip: requestIp(req) })
      sendWorkbook(res, workbook)
      return true
    }

    if (tail === 'summary' && req.method === 'GET') {
      if (!(await authorizeFormOwner(req, res, service, formId))) return true
      const summary = service.summary(formId)
      if (!summary) { json(res, 404, { error: '收集表不存在' }); return true }
      json(res, 200, { summary })
      return true
    }

    log.debug('forms-not-found', { method: req.method, path: pathname, ip: requestIp(req) })
    json(res, 404, { error: 'not found' })
    return true
  } catch (error) {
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
