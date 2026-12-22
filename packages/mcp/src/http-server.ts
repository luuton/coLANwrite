import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { loadConfig, type McpConfig } from './config.ts'
import { handleMcpMessage } from './protocol.ts'

export const MCP_HTTP_PATH = '/mcp'
export const MCP_HTTP_DEFAULT_HOST = '127.0.0.1'
export const MCP_HTTP_DEFAULT_PORT = 3921
export const MCP_HTTP_TOKEN_MIN_LENGTH = 32
export const MCP_HTTP_MAX_BODY_BYTES = 1024 * 1024
export const MCP_HTTP_SESSION_TTL_MS = 30 * 60 * 1000
export const MCP_HTTP_MAX_SESSIONS = 500
export const MCP_HTTP_PROTOCOL_VERSION = '2025-06-18'
export const MCP_HTTP_CLEANUP_INTERVAL_MS = 60 * 1000

const SUPPORTED_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18']

export interface McpHttpConfig {
  host: string
  port: number
  token: string
  allowRemote: boolean
  allowedOrigins: string[]
  allowedHosts: string[]
}

export interface StartMcpHttpServerOptions {
  maxBodyBytes?: number
  maxSessions?: number
  sessionTtlMs?: number
  cleanupIntervalMs?: number
  /** 仅用于 stderr/诊断，调用方必须确保不输出令牌 */
  onLog?: (message: string) => void
}

export interface McpHttpServerHandle {
  host: string
  port: number
  url: string
  server: Server
  sessionCount: () => number
  close: () => Promise<void>
}

interface HostInfo {
  host: string
  hostname: string
  port: number | null
}

interface SessionRecord {
  createdAt: number
  lastSeenAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function parseBool(raw: string | undefined): boolean {
  if (!raw) return false
  const value = raw.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes' || value === 'on'
}

function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return value === 'localhost' || value === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(value)
}

function parseHostList(raw: string | undefined): string[] {
  if (!raw) return []
  const result = new Set<string>()
  for (const part of raw.split(',')) {
    const entry = part.trim().toLowerCase()
    if (!entry) continue
    if (parseHostHeader(entry) === null && isIP(stripBrackets(entry)) !== 6) {
      throw new Error(`COLANWRITE_MCP_HTTP_ALLOWED_HOSTS 包含非法主机：${entry}`)
    }
    result.add(entry)
  }
  return [...result]
}

function parseOriginList(raw: string | undefined): string[] {
  if (!raw) return []
  const result = new Set<string>()
  for (const part of raw.split(',')) {
    const entry = part.trim()
    if (!entry) continue
    let parsed: URL
    try {
      parsed = new URL(entry)
    } catch {
      throw new Error(`COLANWRITE_MCP_HTTP_ALLOWED_ORIGINS 包含非法来源：${entry}`)
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || parsed.username || parsed.password || parsed.search || parsed.hash
      || (parsed.pathname !== '/' && parsed.pathname !== '')
    ) {
      throw new Error(`COLANWRITE_MCP_HTTP_ALLOWED_ORIGINS 只能是 http(s)://主机[:端口]：${entry}`)
    }
    result.add(parsed.origin)
  }
  return [...result]
}

function assertHttpTokenSafety(token: string, config: McpConfig): void {
  if (token.length < MCP_HTTP_TOKEN_MIN_LENGTH) {
    throw new Error(`COLANWRITE_MCP_HTTP_TOKEN 长度不足 ${MCP_HTTP_TOKEN_MIN_LENGTH} 位，请使用专用随机长令牌`)
  }
  if (config.adminToken && token === config.adminToken) {
    throw new Error('COLANWRITE_MCP_HTTP_TOKEN 不能与 COLANWRITE_ADMIN_TOKEN（管理令牌）相同，请使用专用令牌')
  }
  for (const ownerToken of Object.values(config.ownerTokens)) {
    if (typeof ownerToken === 'string' && ownerToken.length > 0 && token === ownerToken) {
      throw new Error('COLANWRITE_MCP_HTTP_TOKEN 不能与任何创建者凭证（COLANWRITE_OWNER_TOKENS）相同，请使用专用令牌')
    }
  }
}

/**
 * 解析 HTTP 传输配置。HTTP 模式必须使用独立的 COLANWRITE_MCP_HTTP_TOKEN（至少 32 位），
 * 且不能与管理令牌或创建者凭证相同。
 */
export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env, mcpConfig?: McpConfig): McpHttpConfig {
  const token = (env['COLANWRITE_MCP_HTTP_TOKEN'] ?? '').trim()
  if (!token) {
    throw new Error('已启用 HTTP 传输，但未设置 COLANWRITE_MCP_HTTP_TOKEN')
  }
  if (token.length < MCP_HTTP_TOKEN_MIN_LENGTH) {
    throw new Error(`COLANWRITE_MCP_HTTP_TOKEN 长度不足 ${MCP_HTTP_TOKEN_MIN_LENGTH} 位，请使用专用随机长令牌`)
  }
  const config = mcpConfig ?? loadConfig(env)
  assertHttpTokenSafety(token, config)

  const rawHost = (env['COLANWRITE_MCP_HTTP_HOST'] ?? '').trim() || MCP_HTTP_DEFAULT_HOST
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
  if (!host || /[\s/\\@?#]/.test(host)) {
    throw new Error('COLANWRITE_MCP_HTTP_HOST 格式不正确')
  }
  const allowRemote = parseBool(env['COLANWRITE_MCP_HTTP_ALLOW_REMOTE'])
  if (!isLoopbackHost(host) && !allowRemote) {
    throw new Error('COLANWRITE_MCP_HTTP_HOST 绑定到非回环地址时必须显式设置 COLANWRITE_MCP_HTTP_ALLOW_REMOTE=1，并建议在前方配置 HTTPS 反向代理')
  }

  const portRaw = env['COLANWRITE_MCP_HTTP_PORT']?.trim()
  let port = MCP_HTTP_DEFAULT_PORT
  if (portRaw) {
    if (!/^\d{1,5}$/.test(portRaw)) {
      throw new Error('COLANWRITE_MCP_HTTP_PORT 必须是 0-65535 的整数')
    }
    port = Number(portRaw)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('COLANWRITE_MCP_HTTP_PORT 必须是 0-65535 的整数')
    }
  }

  return {
    host,
    port,
    token,
    allowRemote,
    allowedOrigins: parseOriginList(env['COLANWRITE_MCP_HTTP_ALLOWED_ORIGINS']),
    allowedHosts: parseHostList(env['COLANWRITE_MCP_HTTP_ALLOWED_HOSTS']),
  }
}

function parseHostHeader(raw: string | string[] | undefined): HostInfo | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value || value.length > 255) return null
  if (/[\s/\\@\x00-\x1f\x7f]/.test(value)) return null
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close === -1) return null
    const hostname = value.slice(0, close + 1).toLowerCase()
    if (hostname === '[]') return null
    const rest = value.slice(close + 1)
    if (!rest) return { host: value.toLowerCase(), hostname, port: null }
    if (!/^:\d{1,5}$/.test(rest)) return null
    const port = Number(rest.slice(1))
    if (port < 1 || port > 65535) return null
    return { host: value.toLowerCase(), hostname, port }
  }
  const colon = value.indexOf(':')
  if (colon !== value.lastIndexOf(':')) return null
  const hostname = (colon === -1 ? value : value.slice(0, colon)).toLowerCase()
  if (!hostname) return null
  if (colon === -1) return { host: value.toLowerCase(), hostname, port: null }
  const portRaw = value.slice(colon + 1)
  if (!/^\d{1,5}$/.test(portRaw)) return null
  const port = Number(portRaw)
  if (port < 1 || port > 65535) return null
  return { host: value.toLowerCase(), hostname, port }
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname
}

function isIpLiteral(hostname: string): boolean {
  return isIP(stripBrackets(hostname)) !== 0
}

function isHostAllowed(hostInfo: HostInfo, httpConfig: McpHttpConfig): boolean {
  if (httpConfig.allowedHosts.length > 0) {
    const normalizedHost = hostInfo.host.toLowerCase()
    const normalizedHostname = stripBrackets(hostInfo.hostname) === hostInfo.hostname
      ? hostInfo.hostname
      : stripBrackets(hostInfo.hostname)
    for (const entry of httpConfig.allowedHosts) {
      const normalizedEntry = stripBrackets(entry)
      if (entry === normalizedHost || normalizedEntry === normalizedHostname || stripBrackets(normalizedHost) === normalizedEntry) {
        return true
      }
    }
    return false
  }
  const hostname = hostInfo.hostname
  if (hostname === 'localhost') return true
  if (isIpLiteral(hostname)) return true
  const configured = httpConfig.host.toLowerCase()
  return stripBrackets(hostname) === stripBrackets(configured) || hostInfo.host === configured
}

interface OriginResult {
  present: boolean
  allowed: boolean
  origin: string | null
}

function sameHostAsOrigin(parsed: URL, hostInfo: HostInfo): boolean {
  if (parsed.host.toLowerCase() === hostInfo.host) return true
  if (parsed.hostname.toLowerCase() !== hostInfo.hostname) return false
  const defaultPort = parsed.protocol === 'https:' ? 443 : 80
  const originPort = parsed.port ? Number(parsed.port) : defaultPort
  if (hostInfo.port === null) return originPort === defaultPort
  return originPort === hostInfo.port
}

function evaluateOrigin(
  header: string | string[] | undefined,
  hostInfo: HostInfo,
  allowedOrigins: Set<string>,
): OriginResult {
  if (header === undefined) return { present: false, allowed: true, origin: null }
  if (Array.isArray(header) || typeof header !== 'string') return { present: true, allowed: false, origin: null }
  const raw = header.trim()
  if (!raw) return { present: true, allowed: false, origin: null }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return { present: true, allowed: false, origin: null }
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username || parsed.password || parsed.search || parsed.hash
    || (parsed.pathname !== '/' && parsed.pathname !== '')
  ) {
    return { present: true, allowed: false, origin: null }
  }
  const normalized = parsed.origin
  if (sameHostAsOrigin(parsed, hostInfo)) return { present: true, allowed: true, origin: normalized }
  if (allowedOrigins.has(normalized)) return { present: true, allowed: true, origin: normalized }
  return { present: true, allowed: false, origin: null }
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

function tokenEquals(expected: string, provided: string): boolean {
  return timingSafeEqual(hashToken(expected), hashToken(provided))
}

function readBearerToken(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') return null
  const match = /^Bearer[ \t]+(\S+)$/i.exec(header.trim())
  const token = match?.[1]
  return typeof token === 'string' && token.length > 0 ? token : null
}

function readSessionHeader(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value || value.length > 128 || /[\s,]/.test(value)) return null
  return value
}

class SessionStore {
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly maxSessions: number
  private readonly ttlMs: number

  constructor(maxSessions: number, ttlMs: number) {
    this.maxSessions = Math.max(1, maxSessions)
    this.ttlMs = Math.max(1, ttlMs)
  }

  create(): string {
    this.prune()
    while (this.sessions.size >= this.maxSessions) {
      const oldest = this.sessions.keys().next().value
      if (oldest === undefined) break
      this.sessions.delete(oldest)
    }
    const id = randomUUID()
    const now = Date.now()
    this.sessions.set(id, { createdAt: now, lastSeenAt: now })
    return id
  }

  touch(id: string): boolean {
    const record = this.sessions.get(id)
    if (!record) return false
    const now = Date.now()
    if (now - record.lastSeenAt > this.ttlMs) {
      this.sessions.delete(id)
      return false
    }
    record.lastSeenAt = now
    return true
  }

  delete(id: string): boolean {
    return this.sessions.delete(id)
  }

  prune(): void {
    const now = Date.now()
    for (const [id, record] of this.sessions) {
      if (now - record.lastSeenAt > this.ttlMs) this.sessions.delete(id)
    }
  }

  clear(): void {
    this.sessions.clear()
  }

  get size(): number {
    return this.sessions.size
  }
}

type BodyReadResult =
  | { ok: true; body: Buffer }
  | { ok: false; reason: 'too_large' | 'aborted' }

function readRequestBody(req: IncomingMessage, limit: number): Promise<BodyReadResult> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false

    const finish = (result: BodyReadResult): void => {
      if (done) return
      done = true
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      req.removeListener('aborted', onAborted)
      resolve(result)
    }
    const onData = (chunk: Buffer | string): void => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += buffer.length
      if (size > limit) {
        finish({ ok: false, reason: 'too_large' })
        // 丢弃剩余数据，保证 413 响应可以正常送达并结束连接
        req.resume()
        return
      }
      chunks.push(buffer)
    }
    const onEnd = (): void => finish({ ok: true, body: Buffer.concat(chunks) })
    const onError = (): void => finish({ ok: false, reason: 'aborted' })
    const onAborted = (): void => finish({ ok: false, reason: 'aborted' })

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
  })
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
  })
  res.end(body)
}

function sendJsonError(
  res: ServerResponse,
  status: number,
  error: string,
  message: string,
  headers: Record<string, string>,
): void {
  sendJson(res, status, { error, message }, headers)
}

function sendJsonRpcError(
  res: ServerResponse,
  status: number,
  id: unknown,
  code: number,
  message: string,
  headers: Record<string, string>,
): void {
  sendJson(res, status, { jsonrpc: '2.0', id, error: { code, message } }, headers)
}

function internalErrorResponse(message: unknown): Record<string, unknown> {
  let id: unknown = null
  if (isRecord(message) && hasOwn(message, 'id')) {
    const value = message['id']
    if (typeof value === 'string' || typeof value === 'number' || value === null) id = value
  }
  return { jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } }
}

function isNotificationLike(message: unknown): boolean {
  if (!isRecord(message)) return false
  if (!hasOwn(message, 'id')) return true
  const method = message['method']
  return typeof method === 'string' && method.startsWith('notifications/')
}

function negotiateProtocolVersion(req: IncomingMessage, messages: unknown[]): string | null {
  for (const message of messages) {
    if (!isRecord(message) || message['method'] !== 'initialize') continue
    const params = isRecord(message['params']) ? message['params'] as Record<string, unknown> : {}
    const requested = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : null
    if (requested && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) return requested
  }
  const header = req.headers['mcp-protocol-version']
  if (typeof header === 'string') {
    const trimmed = header.trim()
    if (SUPPORTED_PROTOCOL_VERSIONS.includes(trimmed)) return trimmed
  }
  return null
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * 启动 MCP Streamable HTTP 服务（零第三方依赖，仅使用 node:http）。
 * 不自动监听；调用方显式调用 startMcpHttpServer 并在退出时 close()。
 */
export async function startMcpHttpServer(
  config: McpConfig,
  httpConfig: McpHttpConfig,
  options: StartMcpHttpServerOptions = {},
): Promise<McpHttpServerHandle> {
  const token = httpConfig.token.trim()
  assertHttpTokenSafety(token, config)

  const host = httpConfig.host.replace(/^\[|\]$/g, '')
  const maxBodyBytes = options.maxBodyBytes ?? MCP_HTTP_MAX_BODY_BYTES
  const maxSessions = options.maxSessions ?? MCP_HTTP_MAX_SESSIONS
  const sessionTtlMs = options.sessionTtlMs ?? MCP_HTTP_SESSION_TTL_MS
  const cleanupIntervalMs = options.cleanupIntervalMs ?? MCP_HTTP_CLEANUP_INTERVAL_MS
  const allowedOrigins = new Set(httpConfig.allowedOrigins.map((origin) => {
    try { return new URL(origin).origin } catch { return origin.trim() }
  }))
  const sessions = new SessionStore(maxSessions, sessionTtlMs)

  const cleanupTimer = setInterval(() => sessions.prune(), Math.max(1000, cleanupIntervalMs))
  cleanupTimer.unref()

  const log = (message: string): void => {
    try { options.onLog?.(message) } catch { /* 日志失败不影响服务 */ }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase()

    let pathname = ''
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    } catch {
      pathname = ''
    }
    if (pathname !== MCP_HTTP_PATH) {
      sendJsonError(res, 404, 'not_found', '接口不存在，MCP 端点仅支持 /mcp', {})
      return
    }

    const hostInfo = parseHostHeader(req.headers['host'])
    if (!hostInfo) {
      sendJsonError(res, 400, 'bad_request', '缺少或非法的 Host 请求头', {})
      return
    }
    if (!isHostAllowed(hostInfo, httpConfig)) {
      sendJsonError(res, 403, 'forbidden', 'Host 请求头不在允许列表中', {})
      return
    }

    const originResult = evaluateOrigin(req.headers['origin'], hostInfo, allowedOrigins)
    if (originResult.present && !originResult.allowed) {
      sendJsonError(res, 403, 'forbidden', '来源（Origin）不被允许', {})
      return
    }
    const corsHeaders: Record<string, string> = originResult.origin
      ? { 'Access-Control-Allow-Origin': originResult.origin, Vary: 'Origin' }
      : {}

    if (method === 'OPTIONS') {
      const headers: Record<string, string> = {
        ...corsHeaders,
        Allow: 'POST, DELETE, OPTIONS',
      }
      if (originResult.origin) {
        headers['Access-Control-Allow-Methods'] = 'POST, GET, DELETE, OPTIONS'
        headers['Access-Control-Allow-Headers'] = 'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version'
        headers['Access-Control-Expose-Headers'] = 'Mcp-Session-Id, MCP-Protocol-Version'
        headers['Access-Control-Max-Age'] = '600'
      }
      res.writeHead(204, headers)
      res.end()
      return
    }

    const bearer = readBearerToken(req.headers['authorization'])
    if (!bearer || !tokenEquals(token, bearer)) {
      sendJsonError(res, 401, 'unauthorized', '未授权：需要有效的 Bearer 令牌', {
        ...corsHeaders,
        'WWW-Authenticate': 'Bearer',
      })
      return
    }

    let protocolVersion = MCP_HTTP_PROTOCOL_VERSION
    const incomingProtocol = req.headers['mcp-protocol-version']
    if (incomingProtocol !== undefined) {
      const value = typeof incomingProtocol === 'string' ? incomingProtocol.trim() : ''
      if (!SUPPORTED_PROTOCOL_VERSIONS.includes(value)) {
        sendJsonError(res, 400, 'bad_request', '不支持的 MCP-Protocol-Version 请求头', {
          ...corsHeaders,
          'MCP-Protocol-Version': MCP_HTTP_PROTOCOL_VERSION,
        })
        return
      }
      protocolVersion = value
    }
    const baseHeaders: Record<string, string> = {
      ...corsHeaders,
      'MCP-Protocol-Version': protocolVersion,
    }

    if (method === 'GET' || method === 'HEAD') {
      if (method === 'HEAD') {
        res.writeHead(405, {
          ...baseHeaders,
          Allow: 'POST, DELETE, OPTIONS',
          'Content-Length': '0',
        })
        res.end()
        return
      }
      sendJsonError(res, 405, 'method_not_allowed', 'GET 暂不支持，请使用 POST 发送 JSON-RPC 请求', {
        ...baseHeaders,
        Allow: 'POST, DELETE, OPTIONS',
      })
      return
    }

    if (method === 'DELETE') {
      const rawSession = req.headers['mcp-session-id']
      if (rawSession === undefined) {
        sendJsonError(res, 400, 'bad_request', '缺少 Mcp-Session-Id 请求头', baseHeaders)
        return
      }
      const sessionId = readSessionHeader(rawSession)
      if (!sessionId || !sessions.delete(sessionId)) {
        sendJsonError(res, 404, 'session_not_found', '会话不存在或已过期', baseHeaders)
        return
      }
      res.writeHead(204, baseHeaders)
      res.end()
      return
    }

    if (method !== 'POST') {
      sendJsonError(res, 405, 'method_not_allowed', '不支持的请求方法', {
        ...baseHeaders,
        Allow: 'POST, DELETE, OPTIONS',
      })
      return
    }

    const contentTypeHeader = req.headers['content-type']
    const contentType = typeof contentTypeHeader === 'string' ? contentTypeHeader.toLowerCase() : ''
    if (contentType && !contentType.includes('application/json')) {
      sendJsonError(res, 415, 'unsupported_media_type', 'Content-Type 必须是 application/json', baseHeaders)
      return
    }

    const acceptHeaderRaw = req.headers['accept']
    const acceptHeader = typeof acceptHeaderRaw === 'string' ? acceptHeaderRaw : ''
    let wantsSse = false
    if (acceptHeader.trim()) {
      const parts = acceptHeader.toLowerCase().split(',').map((part) => part.trim())
      const acceptsWildcard = parts.some((part) => part.startsWith('*/*') || part.startsWith('application/*'))
      const acceptsJson = acceptsWildcard || parts.some((part) => part.startsWith('application/json'))
      wantsSse = parts.some((part) => part.startsWith('text/event-stream'))
      if (!acceptsJson && !wantsSse) {
        sendJsonError(res, 406, 'not_acceptable', 'Accept 必须是 application/json 和/或 text/event-stream', baseHeaders)
        return
      }
    }

    const rawSessionHeader = req.headers['mcp-session-id']
    if (rawSessionHeader !== undefined) {
      const sessionId = readSessionHeader(rawSessionHeader)
      if (!sessionId || !sessions.touch(sessionId)) {
        sendJsonError(res, 404, 'session_not_found', '会话不存在或已过期', baseHeaders)
        return
      }
    }

    const bodyResult = await readRequestBody(req, maxBodyBytes)
    if (!bodyResult.ok) {
      if (bodyResult.reason === 'too_large') {
        sendJsonError(res, 413, 'payload_too_large', `请求体过大（上限 ${maxBodyBytes} 字节）`, {
          ...baseHeaders,
          Connection: 'close',
        })
      }
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(bodyResult.body.toString('utf8'))
    } catch {
      sendJsonRpcError(res, 400, null, -32700, 'Parse error', baseHeaders)
      return
    }

    const isBatch = Array.isArray(parsed)
    const messages: unknown[] = isBatch ? parsed as unknown[] : [parsed]
    if (isBatch && messages.length === 0) {
      sendJsonRpcError(res, 400, null, -32600, 'Invalid Request', baseHeaders)
      return
    }

    const negotiated = negotiateProtocolVersion(req, messages)
    if (negotiated) {
      protocolVersion = negotiated
      baseHeaders['MCP-Protocol-Version'] = protocolVersion
    }

    const hasInitialize = messages.some((message) => (
      isRecord(message)
      && message['jsonrpc'] === '2.0'
      && message['method'] === 'initialize'
      && hasOwn(message, 'id')
    ))
    const responseSessionId = hasInitialize ? sessions.create() : null
    const responseHeaders: Record<string, string> = { ...baseHeaders }
    if (responseSessionId) responseHeaders['Mcp-Session-Id'] = responseSessionId

    const pureNotification = messages.every(isNotificationLike)
    if (pureNotification) {
      for (const message of messages) {
        try {
          await handleMcpMessage(message, config)
        } catch {
          /* 通知无需返回响应 */
        }
      }
      res.writeHead(202, { ...responseHeaders, 'Content-Length': '0' })
      res.end()
      return
    }

    if (wantsSse) {
      res.writeHead(200, {
        ...responseHeaders,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      if (typeof res.flushHeaders === 'function') res.flushHeaders()
      const writeEvent = (payload: unknown): void => {
        if (res.writableEnded || res.destroyed) return
        try {
          res.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
        } catch {
          /* 客户端断开，忽略写入失败 */
        }
      }
      const responses: Record<string, unknown>[] = []
      for (const message of messages) {
        try {
          const response = await handleMcpMessage(message, config, { emit: (notification) => writeEvent(notification) })
          if (response) responses.push(response)
        } catch {
          responses.push(internalErrorResponse(message))
        }
      }
      for (const response of responses) writeEvent(response)
      if (!res.writableEnded) res.end()
      return
    }

    const responses: Record<string, unknown>[] = []
    for (const message of messages) {
      try {
        const response = await handleMcpMessage(message, config)
        if (response) responses.push(response)
      } catch {
        responses.push(internalErrorResponse(message))
      }
    }
    if (responses.length === 0) {
      res.writeHead(202, { ...responseHeaders, 'Content-Length': '0' })
      res.end()
      return
    }
    sendJson(res, 200, isBatch ? responses : responses[0], responseHeaders)
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      log(`请求处理内部错误：${error instanceof Error ? error.message : String(error)}`)
      if (!res.headersSent) {
        sendJsonError(res, 500, 'internal_error', '服务器内部错误', {})
      } else if (!res.writableEnded) {
        try { res.end() } catch { /* ignore */ }
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.removeListener('listening', onListening)
      reject(error)
    }
    const onListening = (): void => {
      server.removeListener('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(httpConfig.port, host)
  }).catch((error: unknown) => {
    clearInterval(cleanupTimer)
    sessions.clear()
    throw error
  })

  const address = server.address()
  const actualPort = address && typeof address === 'object' ? address.port : httpConfig.port
  const url = `http://${formatHostForUrl(host)}:${actualPort}${MCP_HTTP_PATH}`

  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    clearInterval(cleanupTimer)
    sessions.clear()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections()
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    })
  }

  return {
    host,
    port: actualPort,
    url,
    server,
    sessionCount: () => sessions.size,
    close,
  }
}
