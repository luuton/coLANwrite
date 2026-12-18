import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import type { Stats } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { normalizeShortCode } from '@colanwrite/shared/protocol'
import { sanitizeXlsxFilename } from '@colanwrite/shared/xlsx'
import { sanitizeCsvFilename } from '@colanwrite/shared/csv'
import { redactText, type McpConfig } from './config.ts'
import { ensureOk, requestBuffer, requestJson, type HttpOptions } from './http.ts'

export class ToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolError'
  }
}

export interface ToolContext {
  config: McpConfig
  /** 可选 MCP 进度回调（由 tools/call 的 `_meta.progressToken` 触发）；progress 应单调递增 */
  progress?: (progress: number, total?: number, message?: string) => void
}

export interface McpTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: Record<string, boolean>
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readString(args: Record<string, unknown>, key: string, required: boolean, allowEmpty = false): string | undefined {
  const raw = args[key]
  if (raw === undefined || raw === null) {
    if (required) throw new ToolError(`缺少参数 ${key}`)
    return undefined
  }
  if (typeof raw !== 'string') throw new ToolError(`参数 ${key} 必须是文本`)
  const value = raw.trim()
  if (!allowEmpty && value.length === 0) {
    if (required) throw new ToolError(`参数 ${key} 不能为空`)
    return undefined
  }
  return value
}

function readNumber(args: Record<string, unknown>, key: string, required: boolean): number | undefined {
  const raw = args[key]
  if (raw === undefined || raw === null) {
    if (required) throw new ToolError(`缺少参数 ${key}`)
    return undefined
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) throw new ToolError(`参数 ${key} 必须是数字`)
  return raw
}

function readBoolean(args: Record<string, unknown>, key: string, required: boolean): boolean | undefined {
  const raw = args[key]
  if (raw === undefined || raw === null) {
    if (required) throw new ToolError(`缺少参数 ${key}`)
    return undefined
  }
  if (typeof raw !== 'boolean') throw new ToolError(`参数 ${key} 必须是布尔值 true 或 false`)
  return raw
}

function readArray(args: Record<string, unknown>, key: string, required: boolean): unknown[] | undefined {
  const raw = args[key]
  if (raw === undefined || raw === null) {
    if (required) throw new ToolError(`缺少参数 ${key}`)
    return undefined
  }
  if (!Array.isArray(raw)) throw new ToolError(`参数 ${key} 必须是数组`)
  return raw
}

type ExportFormat = 'xlsx' | 'csv'

function readExportFormat(args: Record<string, unknown>): ExportFormat {
  const raw = readString(args, 'format', false)
  if (raw === undefined) return 'xlsx'
  const normalized = raw.toLowerCase()
  if (normalized !== 'xlsx' && normalized !== 'csv') {
    throw new ToolError('参数 format 必须是 xlsx 或 csv 之一')
  }
  return normalized
}

function readObject(args: Record<string, unknown>, key: string, required: boolean): Record<string, unknown> | undefined {
  const raw = args[key]
  if (raw === undefined || raw === null) {
    if (required) throw new ToolError(`缺少参数 ${key}`)
    return undefined
  }
  if (!isRecord(raw)) throw new ToolError(`参数 ${key} 必须是对象`)
  return raw
}

function encode(value: string): string {
  return encodeURIComponent(value)
}

function reportProgress(ctx: ToolContext, progress: number, total: number, message: string): void {
  if (!ctx.progress) return
  try { ctx.progress(progress, total, message) } catch { /* 进度通知失败不影响工具执行 */ }
}

function requireAdminToken(ctx: ToolContext): string {
  if (!ctx.config.adminToken) {
    throw new ToolError('缺少管理令牌：请为 MCP 进程设置环境变量 COLANWRITE_ADMIN_TOKEN')
  }
  return ctx.config.adminToken
}

function lookupOwnerToken(config: McpConfig, kind: 'room' | 'collect' | 'enroll', id: string): string | null {
  const direct = [`${kind}:${id}`, id, `${kind}:${id.toUpperCase()}`, id.toUpperCase()]
  for (const key of direct) {
    const value = config.ownerTokens[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  const wantedKind = `${kind}:${id}`.toLowerCase()
  const wanted = id.toLowerCase()
  for (const [key, value] of Object.entries(config.ownerTokens)) {
    if (typeof value !== 'string' || value.length === 0) continue
    const lower = key.toLowerCase()
    if (lower === wantedKind || lower === wanted) return value
  }
  return null
}

function resolveOwnerToken(ctx: ToolContext, kind: 'room' | 'collect' | 'enroll', id: string, args: Record<string, unknown>): string {
  const direct = readString(args, 'ownerToken', false)
  if (direct) return direct
  const configured = lookupOwnerToken(ctx.config, kind, id)
  if (configured) return configured
  throw new ToolError(
    `缺少创建者凭证：请传入 ownerToken，或在 COLANWRITE_OWNER_TOKENS 中配置 "${kind}:${id}"`,
  )
}

function bearer(token: string): HttpOptions {
  return { token }
}

function jsonBody(body: unknown): HttpOptions {
  return { body: JSON.stringify(body) }
}

function generateNonce(): string {
  return randomBytes(12).toString('base64url')
}

function parseDispositionFilename(header: string | string[] | undefined): string | null {
  const raw = Array.isArray(header) ? header[0] : header
  if (!raw) return null
  const star = /filename\*=UTF-8''([^;]+)/i.exec(raw)
  if (star?.[1]) {
    try { return decodeURIComponent(star[1]) } catch { /* 忽略畸形编码 */ }
  }
  const plain = /filename="?([^";]+)"?/i.exec(raw)
  return plain?.[1] ?? null
}

function lstatIfExists(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null
    throw error
  }
}

function isPathInside(parent: string, target: string): boolean {
  const rel = relative(resolve(parent), resolve(target))
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function saveExport(
  ctx: ToolContext,
  result: { headers: Record<string, unknown>; body: Buffer },
  fallbackName: string,
  args: Record<string, unknown>,
  format: ExportFormat = 'xlsx',
): unknown {
  const disposition = parseDispositionFilename(result.headers['content-disposition'] as string | string[] | undefined)
  const rawName = disposition ?? fallbackName
  const filename = format === 'csv'
    ? sanitizeCsvFilename(rawName, fallbackName)
    : sanitizeXlsxFilename(rawName)
  const exportRoot = resolve(ctx.config.exportDir)
  const savePath = readString(args, 'savePath', false, false)
  let target: string
  if (savePath) {
    target = resolve(savePath)
    const info = lstatIfExists(target)
    if (info) {
      if (info.isSymbolicLink()) throw new ToolError('savePath 不能指向符号链接')
      if (info.isDirectory()) target = join(target, filename)
    }
  } else {
    mkdirSync(exportRoot, { recursive: true, mode: 0o700 })
    target = join(exportRoot, filename)
  }
  const targetInfo = lstatIfExists(target)
  if (targetInfo) {
    if (targetInfo.isSymbolicLink()) throw new ToolError('导出目标不能是符号链接')
    if (!targetInfo.isFile()) throw new ToolError('导出目标不是普通文件')
    if (!isPathInside(exportRoot, target)) {
      throw new ToolError('目标文件已存在；为避免覆盖导出目录之外的文件，请更换 savePath 或使用默认导出目录')
    }
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  writeFileSync(target, result.body, { mode: 0o600 })
  try { chmodSync(target, 0o600) } catch { /* Windows/受限文件系统可能不支持 chmod */ }
  return { savedPath: target, filename, bytes: result.body.length }
}

const ownerTokenProp = {
  type: 'string',
  description: '创建者凭证；省略时从 COLANWRITE_OWNER_TOKENS 按 "<kind>:<短码>" 或短码查找',
}
const savePathProp = {
  type: 'string',
  description: '可选：导出文件保存为本地文件或目录（format=xlsx 时扩展名 .xlsx，format=csv 时 .csv）；省略则保存到 COLANWRITE_EXPORT_DIR（默认系统临时目录）',
}
const formatProp = {
  type: 'string',
  enum: ['xlsx', 'csv'],
  description: '可选：导出格式，默认 xlsx（多工作表 .xlsx）；csv 为单表扁平 UTF-8 CSV（含 BOM、公式安全文本，绝不当作 .xlsx）',
}
const includeSummaryProp = {
  type: 'boolean',
  description: '可选：为 true 时在结果中附带脱敏摘要计数（收集表行/列数、选课课程/已选人数）；不返回名单、学号或文件内容，默认 false',
}

type OwnedKind = 'room' | 'collect' | 'enroll'

interface OwnedCandidate {
  kind?: OwnedKind
  code: string
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function toFiniteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/**
 * 从已配置的 ownerTokens 映射键提取候选资源（不保留令牌值，只用于展示 hasCredential）。
 * 同一短码同时出现 `<kind>:<code>` 与裸短码时，优先保留带类型的条目。
 */
function parseOwnerCandidates(ownerTokens: Record<string, string>): OwnedCandidate[] {
  const byCode = new Map<string, OwnedCandidate>()
  for (const [key, value] of Object.entries(ownerTokens)) {
    if (typeof value !== 'string' || value.trim().length === 0) continue
    const trimmedKey = key.trim()
    if (!trimmedKey) continue
    const colon = trimmedKey.indexOf(':')
    let kind: OwnedKind | undefined
    let rawCode = trimmedKey
    if (colon > 0) {
      const prefix = trimmedKey.slice(0, colon).trim().toLowerCase()
      if (prefix !== 'room' && prefix !== 'collect' && prefix !== 'enroll') continue
      kind = prefix
      rawCode = trimmedKey.slice(colon + 1).trim()
    }
    const code = normalizeShortCode(rawCode) ?? rawCode.toUpperCase()
    if (!code || code.includes(':')) continue
    const existing = byCode.get(code)
    if (existing) {
      if (existing.kind && !kind) continue
      if (!existing.kind && kind) byCode.set(code, { kind, code })
      continue
    }
    byCode.set(code, kind ? { kind, code } : { code })
  }
  return [...byCode.values()]
}

async function enrichCollectEntry(config: McpConfig, entry: Record<string, unknown>, code: string): Promise<void> {
  try {
    const raw = await requestJson<unknown>(config, 'GET', `/api/forms/${encode(code)}/public`)
    const form = isRecord(raw) && isRecord(raw['form']) ? raw['form'] : isRecord(raw) ? raw : {}
    const title = stringField(form, 'title')
    if (title !== undefined) entry['title'] = title
    const status = stringField(form, 'status')
    if (status !== undefined) entry['state'] = status
    const deadlineAt = form['deadlineAt']
    if (typeof deadlineAt === 'number' || deadlineAt === null) entry['deadlineAt'] = deadlineAt
  } catch {
    // 公开摘要不可用时保留 /api/join/:code 的结果，属于可接受的降级
  }
}

async function enrichEnrollEntry(config: McpConfig, entry: Record<string, unknown>, code: string): Promise<void> {
  try {
    const raw = await requestJson<unknown>(config, 'GET', `/api/enroll/systems/${encode(code)}/public`)
    const state = isRecord(raw) && isRecord(raw['state']) ? raw['state'] : {}
    const system = isRecord(state['system']) ? state['system'] : {}
    const title = stringField(system, 'title')
    if (title !== undefined) entry['title'] = title
    const phase = stringField(system, 'phase')
    if (phase !== undefined) entry['state'] = phase
  } catch {
    // 公开快照不可用时保留 /api/join/:code 的结果，属于可接受的降级
  }
}

async function resolveOwnedCandidate(config: McpConfig, candidate: OwnedCandidate): Promise<Record<string, unknown>> {
  const entry: Record<string, unknown> = { code: candidate.code, hasCredential: true }
  if (candidate.kind) entry['kind'] = candidate.kind
  try {
    const raw = await requestJson<unknown>(config, 'GET', `/api/join/${encode(candidate.code)}`)
    const joined = isRecord(raw) ? raw : {}
    const kindField = joined['kind']
    const serverKind: OwnedKind | undefined =
      kindField === 'room' || kindField === 'collect' || kindField === 'enroll' ? kindField : undefined
    if (serverKind) entry['kind'] = serverKind
    const returnedCode = stringField(joined, 'code')
    if (returnedCode) entry['code'] = returnedCode
    const title = stringField(joined, 'title')
    if (title !== undefined) entry['title'] = title
    if (serverKind === 'room') {
      entry['state'] = joined['closed'] === true ? 'closed' : 'open'
      if (typeof joined['hasPassword'] === 'boolean') entry['hasPassword'] = joined['hasPassword']
      if (typeof joined['roomKind'] === 'string') entry['roomKind'] = joined['roomKind']
    } else if (serverKind === 'collect') {
      await enrichCollectEntry(config, entry, candidate.code)
    } else if (serverKind === 'enroll') {
      await enrichEnrollEntry(config, entry, candidate.code)
    }
    entry['available'] = true
    return entry
  } catch (error) {
    entry['available'] = false
    entry['error'] = redactText(error instanceof Error ? error.message : String(error), config)
    return entry
  }
}

function sanitizeCollectSummaryResponse(raw: unknown): Record<string, unknown> {
  const envelope = isRecord(raw) ? raw : {}
  const summary = isRecord(envelope['summary']) ? envelope['summary'] : isRecord(raw) ? raw : {}
  const columnsRaw = Array.isArray(summary['columns']) ? summary['columns'] : []
  const columns = columnsRaw.filter(isRecord).map((column) => ({
    id: typeof column['id'] === 'string' ? column['id'] : '',
    label: typeof column['label'] === 'string' ? column['label'] : '',
    type: typeof column['type'] === 'string' ? column['type'] : '',
    filled: toFiniteNumber(column['filled']),
  }))
  const shards = Array.isArray(summary['shards']) ? summary['shards'].length : 0
  return {
    ...(typeof summary['formId'] === 'string' ? { formId: summary['formId'] } : {}),
    totalRows: toFiniteNumber(summary['totalRows']),
    authors: toFiniteNumber(summary['authors']),
    shardCount: shards,
    columnCount: columns.length,
    columns,
  }
}

function sanitizeEnrollSummaryResponse(raw: unknown): Record<string, unknown> {
  const envelope = isRecord(raw) ? raw : {}
  const state = isRecord(envelope['state']) ? envelope['state'] : envelope
  const system = isRecord(state['system']) ? state['system'] : {}
  const coursesRaw = Array.isArray(state['courses']) ? state['courses'] : []
  const courses = coursesRaw.filter(isRecord).map((course) => {
    const capacity = toFiniteNumber(course['capacity'])
    const enrolled = toFiniteNumber(course['used'] ?? course['enrolled'])
    const remainingRaw = course['remaining']
    const remaining = typeof remainingRaw === 'number' && Number.isFinite(remainingRaw)
      ? remainingRaw
      : Math.max(0, capacity - enrolled)
    return {
      id: typeof course['id'] === 'string' ? course['id'] : '',
      title: typeof course['title'] === 'string' ? course['title'] : '',
      capacity,
      enrolled,
      remaining,
    }
  })
  const totalCapacity = courses.reduce((sum, course) => sum + course.capacity, 0)
  const enrolledCount = courses.reduce((sum, course) => sum + course.enrolled, 0)
  return {
    systemId: typeof system['id'] === 'string' ? system['id'] : '',
    title: typeof system['title'] === 'string' ? system['title'] : '',
    phase: typeof system['phase'] === 'string' ? system['phase'] : null,
    courseCount: courses.length,
    totalCapacity,
    enrolledCount,
    courses,
  }
}

export const TOOLS: McpTool[] = [
  {
    name: 'server_info',
    description: '读取 coLANwrite 服务能力声明（/api/info）与健康状态（/api/health），无需鉴权。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(_args, ctx) {
      const info = await requestJson(ctx.config, 'GET', '/api/info')
      const health = await requestJson(ctx.config, 'GET', '/api/health')
      return { info, health }
    },
  },
  {
    name: 'join_resolve',
    description: '用 6 位统一短码解析目标类型（room / collect / enroll）与标题，不泄露私有内容。',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string', description: '6 位短码（大小写不敏感）' } },
      required: ['code'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const code = readString(args, 'code', true)!
      return requestJson(ctx.config, 'GET', `/api/join/${encode(code)}`)
    },
  },
  {
    name: 'owned_resources',
    description: '只读列出已配置在 COLANWRITE_OWNER_TOKENS / 映射文件中的可管理资源（房间、收集表、选课系统）短码、标题与状态；不返回任何令牌值或名单，单条资源不可达时标记 available:false。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['room', 'collect', 'enroll'],
          description: '可选：只列出指定类型的资源',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    async run(args, ctx) {
      const rawKind = readString(args, 'kind', false)
      let kindFilter: OwnedKind | undefined
      if (rawKind !== undefined) {
        const lower = rawKind.toLowerCase()
        if (lower !== 'room' && lower !== 'collect' && lower !== 'enroll') {
          throw new ToolError('参数 kind 必须是 room、collect 或 enroll 之一')
        }
        kindFilter = lower
      }
      const candidates = parseOwnerCandidates(ctx.config.ownerTokens)
        .filter((candidate) => !kindFilter || !candidate.kind || candidate.kind === kindFilter)
      const resolved = await Promise.all(candidates.map(async (candidate) => {
        const entry = await resolveOwnedCandidate(ctx.config, candidate)
        return entry
      }))
      const resources = resolved.filter((entry) => !kindFilter || entry['kind'] === kindFilter)
      return { resources, count: resources.length }
    },
  },
  {
    name: 'admin_overview',
    description: '管理员查看全部房间、收集表、选课系统与运行时统计；需要 COLANWRITE_ADMIN_TOKEN。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(_args, ctx) {
      return requestJson(ctx.config, 'GET', '/api/admin/rooms', bearer(requireAdminToken(ctx)))
    },
  },
  {
    name: 'admin_close_room',
    description: '管理员强制关闭任意文档房间并断开在线连接（需要管理令牌）。',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string' } },
      required: ['code'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const code = readString(args, 'code', true)!
      return requestJson(ctx.config, 'POST', `/api/admin/rooms/${encode(code)}/close`, bearer(requireAdminToken(ctx)))
    },
  },
  {
    name: 'admin_delete_room',
    description: '管理员彻底删除已关闭的房间并清理磁盘文档（需要管理令牌）。',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string' } },
      required: ['code'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const code = readString(args, 'code', true)!
      return requestJson(ctx.config, 'DELETE', `/api/admin/rooms/${encode(code)}`, bearer(requireAdminToken(ctx)))
    },
  },
  {
    name: 'admin_delete_collect',
    description: '管理员删除收集表及其全部分片文档（需要管理令牌；不可恢复）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '6 位收集表短码' } },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      return requestJson(ctx.config, 'DELETE', `/api/admin/collect-forms/${encode(id)}`, bearer(requireAdminToken(ctx)))
    },
  },
  {
    name: 'admin_delete_enroll',
    description: '管理员删除选课系统、名单与全部幂等状态（需要管理令牌；不可恢复）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '6 位选课系统短码' } },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      return requestJson(ctx.config, 'DELETE', `/api/admin/enroll-systems/${encode(id)}`, bearer(requireAdminToken(ctx)))
    },
  },
  {
    name: 'room_create',
    description: '创建协作文档房间并返回短码与一次性 ownerToken（需妥善保存 ownerToken）。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '房间标题，省略为默认标题' },
        password: { type: 'string', description: '可选房间口令' },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const title = readString(args, 'title', false)
      const password = readString(args, 'password', false, false)
      const body: Record<string, unknown> = {}
      if (title !== undefined) body.title = title
      if (password !== undefined) body.password = password
      return requestJson(ctx.config, 'POST', '/api/rooms', jsonBody(body))
    },
  },
  {
    name: 'room_get',
    description: '读取房间公开信息（标题、是否有口令、在线人数、是否关闭）。',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string' } },
      required: ['code'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const code = readString(args, 'code', true)!
      return requestJson(ctx.config, 'GET', `/api/rooms/${encode(code)}`)
    },
  },
  {
    name: 'room_rename',
    description: '房间创建者修改标题；ownerToken 可显式传入或由 COLANWRITE_OWNER_TOKENS 提供。',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        title: { type: 'string' },
        ownerToken: ownerTokenProp,
      },
      required: ['code', 'title'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const code = readString(args, 'code', true)!
      const title = readString(args, 'title', true)!
      const ownerToken = resolveOwnerToken(ctx, 'room', code, args)
      return requestJson(ctx.config, 'POST', `/api/rooms/${encode(code)}/title`, jsonBody({ title, ownerToken }))
    },
  },
  {
    name: 'room_close',
    description: '房间创建者关闭房间并踢出在线连接；关闭后仍可被管理员删除。',
    inputSchema: {
      type: 'object',
      properties: { code: { type: 'string' }, ownerToken: ownerTokenProp },
      required: ['code'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const code = readString(args, 'code', true)!
      const ownerToken = resolveOwnerToken(ctx, 'room', code, args)
      return requestJson(ctx.config, 'POST', `/api/rooms/${encode(code)}/close`, jsonBody({ ownerToken }))
    },
  },
  {
    name: 'collect_create',
    description: '创建收集表（默认仅创建者可见全部内容），返回表单定义与一次性 ownerToken。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '收集表标题' },
        columns: {
          type: 'array',
          description: '列定义（1-20 列）',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              type: { type: 'string', enum: ['text', 'number', 'select', 'time'] },
              options: { type: 'array', items: { type: 'string' }, description: 'select 列必填' },
              required: { type: 'boolean' },
            },
            required: ['label', 'type'],
          },
        },
      },
      required: ['title', 'columns'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const title = readString(args, 'title', true)!
      const columns = readArray(args, 'columns', true)!
      return requestJson(ctx.config, 'POST', '/api/forms', jsonBody({ title, columns }))
    },
  },
  {
    name: 'collect_get',
    description: '创建者读取完整收集表定义（含列 ID 与分片数）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, ownerToken: ownerTokenProp },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const ownerToken = resolveOwnerToken(ctx, 'collect', id, args)
      return requestJson(ctx.config, 'GET', `/api/forms/${encode(id)}`, bearer(ownerToken))
    },
  },
  {
    name: 'collect_public_get',
    description: '读取填写者可见的最小表头（标题与列定义，不含行/汇总/分片数）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      return requestJson(ctx.config, 'GET', `/api/forms/${encode(id)}/public`)
    },
  },
  {
    name: 'collect_submit',
    description: '以填写者身份提交一条收集表响应；answers 的键为列 ID（c1、c2…），值为原始字符串。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        answers: { type: 'object', additionalProperties: { type: 'string' } },
        author: { type: 'string', description: '可选填写人显示名' },
      },
      required: ['id', 'answers'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const answers = readObject(args, 'answers', true)!
      const author = readString(args, 'author', false, true)
      return requestJson(ctx.config, 'POST', `/api/forms/${encode(id)}/responses`, jsonBody({
        answers,
        ...(author !== undefined ? { author } : {}),
      }))
    },
  },
  {
    name: 'collect_shards',
    description: '创建者读取收集表分片清单与每片行数。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, ownerToken: ownerTokenProp },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const ownerToken = resolveOwnerToken(ctx, 'collect', id, args)
      return requestJson(ctx.config, 'GET', `/api/forms/${encode(id)}/shards`, bearer(ownerToken))
    },
  },
  {
    name: 'collect_open_next_shard',
    description: '创建者开放下一收集表分片；afterIndex 是客户端已知的最后分片序号。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        afterIndex: { type: 'number', description: '当前最后分片的序号（从 0 开始）' },
        ownerToken: ownerTokenProp,
      },
      required: ['id', 'afterIndex'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const afterIndex = readNumber(args, 'afterIndex', true)!
      const ownerToken = resolveOwnerToken(ctx, 'collect', id, args)
      return requestJson(ctx.config, 'POST', `/api/forms/${encode(id)}/shards/next`, {
        token: ownerToken,
        body: JSON.stringify({ afterIndex }),
      })
    },
  },
  {
    name: 'collect_summary',
    description: '创建者获取跨分片汇总：总行数、填写人数、逐列统计与选项计数。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, ownerToken: ownerTokenProp },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const ownerToken = resolveOwnerToken(ctx, 'collect', id, args)
      return requestJson(ctx.config, 'GET', `/api/forms/${encode(id)}/summary`, bearer(ownerToken))
    },
  },
  {
    name: 'collect_export_excel',
    description: '创建者导出收集表全部有效行与统计为工作簿：默认 .xlsx，也可用 format:"csv" 导出单表扁平 CSV（不是 xlsx）；返回保存路径、文件名与字节数，可选 includeSummary 返回脱敏计数摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        ownerToken: ownerTokenProp,
        savePath: savePathProp,
        includeSummary: includeSummaryProp,
        format: formatProp,
      },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const format = readExportFormat(args)
      const includeSummary = readBoolean(args, 'includeSummary', false) ?? false
      const ownerToken = resolveOwnerToken(ctx, 'collect', id, args)
      const totalSteps = includeSummary ? 4 : 3
      let step = 0
      let summary: Record<string, unknown> | undefined
      if (includeSummary) {
        reportProgress(ctx, ++step, totalSteps, '正在读取脱敏统计摘要')
        const summaryPath = `/api/forms/${encode(id)}/summary`
        const raw = await requestJson<unknown>(ctx.config, 'GET', summaryPath, bearer(ownerToken))
        summary = sanitizeCollectSummaryResponse(raw)
      }
      const extension = format === 'csv' ? 'csv' : 'xlsx'
      const path = `/api/forms/${encode(id)}/export.${extension}`
      reportProgress(ctx, ++step, totalSteps, `正在下载 ${extension.toUpperCase()} 导出`)
      const result = await requestBuffer(ctx.config, 'GET', path, bearer(ownerToken))
      ensureOk(result, path)
      reportProgress(ctx, ++step, totalSteps, '正在写入本机导出文件')
      const saved = saveExport(ctx, result, `collect-${id}.${extension}`, args, format)
      reportProgress(ctx, totalSteps, totalSteps, '导出完成')
      if (summary === undefined) return saved
      return { ...(saved as Record<string, unknown>), summary }
    },
  },
  {
    name: 'enroll_create',
    description: '创建选课系统（默认未开始），返回系统状态与一次性 ownerToken；可选附带初始课程。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        courses: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '小写字母/数字/_/-，最长 32' },
              title: { type: 'string' },
              capacity: { type: 'number' },
            },
            required: ['id', 'title', 'capacity'],
          },
        },
      },
      required: ['title'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const title = readString(args, 'title', true)!
      const courses = readArray(args, 'courses', false)
      return requestJson(ctx.config, 'POST', '/api/enroll/systems', jsonBody({
        title,
        ...(courses !== undefined ? { courses } : {}),
      }))
    },
  },
  {
    name: 'enroll_public_get',
    description: '读取选课学生端公开脱敏快照；可选传 identityToken 获取本人选课状态与结果。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        identityToken: { type: 'string', description: '可选：身份识别返回的短期 token' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const identityToken = readString(args, 'identityToken', false)
      return requestJson(ctx.config, 'GET', `/api/enroll/systems/${encode(id)}/public`,
        identityToken ? bearer(identityToken) : {})
    },
  },
  {
    name: 'enroll_admin_get',
    description: '创建者读取完整选课管理状态（课程、名额、完整名单、规则与生命周期）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, ownerToken: ownerTokenProp },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      return requestJson(ctx.config, 'GET', `/api/enroll/systems/${encode(id)}/admin`, bearer(ownerToken))
    },
  },
  {
    name: 'enroll_start',
    description: '创建者手动立即开始选课（未开始→进行中）；已结束系统不可重新开始。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, ownerToken: ownerTokenProp },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/start`, bearer(ownerToken))
    },
  },
  {
    name: 'enroll_close',
    description: '创建者关闭选课（未开始/进行中→已结束）；关闭后学生只能查看课程与个人结果。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, ownerToken: ownerTokenProp },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/close`, bearer(ownerToken))
    },
  },
  {
    name: 'enroll_schedule_start',
    description: '创建者设置或取消定时开始时间（未开始阶段可用）；startAt 为正毫秒时间戳，null 表示取消。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        startAt: { anyOf: [{ type: 'number' }, { type: 'null' }], description: '毫秒时间戳或 null' },
        ownerToken: ownerTokenProp,
      },
      required: ['id', 'startAt'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      if (!('startAt' in args)) throw new ToolError('缺少参数 startAt')
      const raw = args['startAt']
      if (raw !== null && (typeof raw !== 'number' || !Number.isFinite(raw))) {
        throw new ToolError('参数 startAt 必须是毫秒时间戳数字或 null')
      }
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/schedule`, {
        ...bearer(ownerToken),
        body: JSON.stringify({ startAt: raw }),
      })
    },
  },
  {
    name: 'enroll_schedule_close',
    description: '创建者设置或取消定时结束时间（未开始/进行中可用）；closeAt 为正毫秒时间戳，null 表示取消；到期由服务端自动关闭选课。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        closeAt: { anyOf: [{ type: 'number' }, { type: 'null' }], description: '毫秒时间戳或 null（传 null 取消定时结束）' },
        ownerToken: ownerTokenProp,
      },
      required: ['id', 'closeAt'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      if (!('closeAt' in args)) throw new ToolError('缺少参数 closeAt')
      const raw = args['closeAt']
      if (raw !== null && (typeof raw !== 'number' || !Number.isFinite(raw))) {
        throw new ToolError('参数 closeAt 必须是毫秒时间戳数字或 null')
      }
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/schedule-close`, {
        ...bearer(ownerToken),
        body: JSON.stringify({ closeAt: raw }),
      })
    },
  },
  {
    name: 'enroll_configure_student_id',
    description: '创建者可视化配置学生标识正则与提示；正则为整串匹配，最多 120 字符，拒绝危险嵌套量词。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        pattern: { type: 'string', description: '整串匹配正则（无需自行加 ^ $）' },
        hint: { type: 'string', description: '可选学生端提示，最多 80 字；传空串可清除' },
        ownerToken: ownerTokenProp,
      },
      required: ['id', 'pattern'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const pattern = readString(args, 'pattern', true, true)!
      const hint = readString(args, 'hint', false, true)
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      const body: Record<string, unknown> = { pattern }
      if (hint !== undefined) body.hint = hint
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/identity-config`, {
        ...bearer(ownerToken),
        body: JSON.stringify(body),
      })
    },
  },
  {
    name: 'enroll_add_course',
    description: '创建者添加课程（课程 ID 小写字母/数字开头，容量 1-1000）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '选课系统短码' },
        courseId: { type: 'string', description: '课程 ID' },
        title: { type: 'string' },
        capacity: { type: 'number' },
        ownerToken: ownerTokenProp,
      },
      required: ['id', 'courseId', 'title', 'capacity'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const courseId = readString(args, 'courseId', true)!
      const title = readString(args, 'title', true)!
      const capacity = readNumber(args, 'capacity', true)!
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/courses`, {
        ...bearer(ownerToken),
        body: JSON.stringify({ id: courseId, title, capacity }),
      })
    },
  },
  {
    name: 'enroll_update_course',
    description: '创建者修改课程标题或容量（容量不能小于当前已选人数）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        courseId: { type: 'string' },
        title: { type: 'string' },
        capacity: { type: 'number' },
        ownerToken: ownerTokenProp,
      },
      required: ['id', 'courseId'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const courseId = readString(args, 'courseId', true)!
      const title = readString(args, 'title', false)
      const capacity = readNumber(args, 'capacity', false)
      if (title === undefined && capacity === undefined) throw new ToolError('至少提供 title 或 capacity 之一')
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/courses/${encode(courseId)}/update`, {
        ...bearer(ownerToken),
        body: JSON.stringify({ ...(title !== undefined ? { title } : {}), ...(capacity !== undefined ? { capacity } : {}) }),
      })
    },
  },
  {
    name: 'enroll_remove_course',
    description: '创建者移除无人选课的课程；已有学生选课的课程不能移除。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, courseId: { type: 'string' }, ownerToken: ownerTokenProp },
      required: ['id', 'courseId'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const courseId = readString(args, 'courseId', true)!
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/courses/${encode(courseId)}/remove`, bearer(ownerToken))
    },
  },
  {
    name: 'enroll_identify',
    description: '学生身份识别占位接口：按系统正则校验学生标识并签发短期 identityToken（不落盘）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        studentId: { type: 'string' },
        displayName: { type: 'string' },
        credential: { type: 'string', description: '接入真实 SSO 时的认证票据' },
      },
      required: ['id', 'studentId'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const studentId = readString(args, 'studentId', true, true)!
      const displayName = readString(args, 'displayName', false, true)
      const credential = readString(args, 'credential', false, true)
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/identify`, jsonBody({
        studentId,
        ...(displayName !== undefined ? { displayName } : {}),
        ...(credential !== undefined ? { credential } : {}),
      }))
    },
  },
  {
    name: 'enroll_enroll',
    description: '凭 identityToken 选课；nonce 省略时由 MCP 生成，重试请复用同一 nonce 以保证幂等。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        courseId: { type: 'string' },
        identityToken: { type: 'string' },
        nonce: { type: 'string' },
      },
      required: ['id', 'courseId', 'identityToken'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const courseId = readString(args, 'courseId', true)!
      const identityToken = readString(args, 'identityToken', true)!
      const nonce = readString(args, 'nonce', false) ?? generateNonce()
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/enroll`, jsonBody({
        courseId, identityToken, nonce,
      }))
    },
  },
  {
    name: 'enroll_drop',
    description: '凭 identityToken 退课；nonce 省略时由 MCP 生成，重试请复用同一 nonce。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        courseId: { type: 'string' },
        identityToken: { type: 'string' },
        nonce: { type: 'string' },
      },
      required: ['id', 'courseId', 'identityToken'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const courseId = readString(args, 'courseId', true)!
      const identityToken = readString(args, 'identityToken', true)!
      const nonce = readString(args, 'nonce', false) ?? generateNonce()
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/drop`, jsonBody({
        courseId, identityToken, nonce,
      }))
    },
  },
  {
    name: 'enroll_delete',
    description: '创建者删除整个选课系统（课程、名单、幂等状态与身份 token 均失效，不可恢复）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, ownerToken: ownerTokenProp },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      return requestJson(ctx.config, 'POST', `/api/enroll/systems/${encode(id)}/delete`, bearer(ownerToken))
    },
  },
  {
    name: 'enroll_export_excel',
    description: '创建者导出选课结果：默认 .xlsx（系统信息、课程汇总、完整选课名单），也可用 format:"csv" 导出单表扁平名单 CSV（不是 xlsx）；返回保存路径、文件名与字节数，可选 includeSummary 返回课程与已选人数脱敏计数。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        ownerToken: ownerTokenProp,
        savePath: savePathProp,
        includeSummary: includeSummaryProp,
        format: formatProp,
      },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const id = readString(args, 'id', true)!
      const format = readExportFormat(args)
      const includeSummary = readBoolean(args, 'includeSummary', false) ?? false
      const ownerToken = resolveOwnerToken(ctx, 'enroll', id, args)
      const totalSteps = includeSummary ? 4 : 3
      let step = 0
      let summary: Record<string, unknown> | undefined
      if (includeSummary) {
        reportProgress(ctx, ++step, totalSteps, '正在读取脱敏统计摘要')
        const adminPath = `/api/enroll/systems/${encode(id)}/admin`
        const raw = await requestJson<unknown>(ctx.config, 'GET', adminPath, bearer(ownerToken))
        summary = sanitizeEnrollSummaryResponse(raw)
      }
      const extension = format === 'csv' ? 'csv' : 'xlsx'
      const path = `/api/enroll/systems/${encode(id)}/export.${extension}`
      reportProgress(ctx, ++step, totalSteps, `正在下载 ${extension.toUpperCase()} 导出`)
      const result = await requestBuffer(ctx.config, 'GET', path, bearer(ownerToken))
      ensureOk(result, path)
      reportProgress(ctx, ++step, totalSteps, '正在写入本机导出文件')
      const saved = saveExport(ctx, result, `enroll-${id}.${extension}`, args, format)
      reportProgress(ctx, totalSteps, totalSteps, '导出完成')
      if (summary === undefined) return saved
      return { ...(saved as Record<string, unknown>), summary }
    },
  },
]

export function listTools(): Array<{ name: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, boolean> }> {
  return TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
  }))
}

export async function callTool(name: string, args: unknown, ctx: ToolContext): Promise<unknown> {
  const tool = TOOLS.find((item) => item.name === name)
  if (!tool) throw new ToolError(`未知工具：${name}`)
  if (args !== undefined && args !== null && !isRecord(args)) throw new ToolError('工具参数必须是对象')
  if (isRecord(args)) {
    for (const forbidden of ['adminToken', 'admin_token', 'COLANWRITE_ADMIN_TOKEN']) {
      if (Object.prototype.hasOwnProperty.call(args, forbidden)) {
        throw new ToolError('管理令牌只能通过环境变量 COLANWRITE_ADMIN_TOKEN 提供，不能通过工具参数传入')
      }
    }
  }
  return tool.run(isRecord(args) ? args : {}, ctx)
}
