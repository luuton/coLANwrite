import { request as httpRequest, type IncomingHttpHeaders, type RequestOptions as HttpRequestOptions } from 'node:http'
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https'
import { readFileSync } from 'node:fs'
import { redactText, type McpConfig } from './config.ts'

export class McpHttpError extends Error {
  readonly status: number
  readonly code: string | null
  constructor(status: number, message: string, code: string | null = null) {
    super(message)
    this.name = 'McpHttpError'
    this.status = status
    this.code = code
  }
}

export interface HttpResult {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

export interface HttpOptions {
  token?: string | null
  headers?: Record<string, string>
  body?: string | Uint8Array
  timeoutMs?: number
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

/**
 * 兼容服务器自签本地 CA：Node 原生 fetch 不会自动信任项目生成的证书，
 * 因此这里使用 node:http/https，并允许本机回环地址默认跳过校验或指定 CA 文件。
 */
export function requestBuffer(config: McpConfig, method: string, path: string, options: HttpOptions = {}): Promise<HttpResult> {
  const url = new URL(path, `${config.baseUrl}/`)
  const isHttps = url.protocol === 'https:'
  const headers: Record<string, string> = { Accept: 'application/json, application/octet-stream, */*', ...(options.headers ?? {}) }
  if (options.token) headers.Authorization = `Bearer ${options.token}`
  if (options.body !== undefined) {
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/json; charset=utf-8'
    headers['Content-Length'] = String(Buffer.byteLength(options.body))
  }
  const timeoutMs = options.timeoutMs ?? config.timeoutMs
  const reqOptions: HttpRequestOptions & HttpsRequestOptions = {
    method,
    headers,
    timeout: timeoutMs,
  }
  if (isHttps) {
    if (config.caFile) {
      try { reqOptions.ca = readFileSync(config.caFile) } catch {
        return Promise.reject(new McpHttpError(500, `HTTP 500：无法读取 COLANWRITE_CA_FILE（${config.caFile}）`))
      }
    }
    if (config.tlsInsecure || (!config.caFile && isLoopbackHost(url.hostname))) {
      reqOptions.rejectUnauthorized = false
    }
  }
  return new Promise((resolve, reject) => {
    const transport = isHttps ? httpsRequest : httpRequest
    let timedOut = false
    const req = transport(url, reqOptions, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer | string) => {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      })
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
      })
      res.on('error', (error) => reject(new McpHttpError(502, `HTTP 502：读取响应失败：${error.message}`)))
    })
    req.on('timeout', () => {
      timedOut = true
      req.destroy(new Error('请求超时'))
    })
    req.on('error', (error) => {
      if (timedOut) {
        reject(new McpHttpError(502, `HTTP 502：请求超时（${timeoutMs} 毫秒）：${url.origin}`))
        return
      }
      reject(new McpHttpError(502, `HTTP 502：无法连接 coLANwrite 服务（${url.origin}）：${error.message}`))
    })
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function errorMessageFromBody(body: Buffer): string {
  const text = body.toString('utf8').trim()
  if (!text) return ''
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (parsed && typeof parsed === 'object') {
      const error = typeof parsed.error === 'string' ? parsed.error : ''
      const reason = typeof parsed.reason === 'string' ? parsed.reason : ''
      if (error && reason) return `${reason}: ${error}`
      if (error) return error
    }
  } catch { /* 非 JSON 响应 */ }
  return text.slice(0, 300)
}

export function describeHttpStatus(status: number): string {
  switch (status) {
    case 400: return '请求参数或格式不正确'
    case 401: return '身份验证失败或凭证无效'
    case 403: return '凭证无效或无权访问'
    case 404: return '资源不存在'
    case 405: return '请求方法不被允许'
    case 408: return '请求超时'
    case 409: return '资源状态冲突'
    case 413: return '请求内容过大'
    case 429: return '请求过于频繁，请稍后重试'
    case 500: return 'coLANwrite 服务内部错误'
    case 502: return '网关错误或服务不可达'
    case 503: return '服务暂不可用（可能正在持久化或维护）'
    case 504: return '服务响应超时'
    default: return status >= 500 ? 'coLANwrite 服务异常' : '请求失败'
  }
}

export function ensureOk(result: HttpResult, path: string): void {
  if (result.status >= 200 && result.status < 300) return
  const raw = errorMessageFromBody(result.body)
  let code: string | null = null
  try {
    const parsed: unknown = JSON.parse(result.body.toString('utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const reason = (parsed as Record<string, unknown>)['reason']
      if (typeof reason === 'string') code = reason
    }
  } catch { /* ignore */ }
  const label = describeHttpStatus(result.status)
  throw new McpHttpError(result.status, `HTTP ${result.status}（${path}）：${label}${raw ? `：${raw}` : ''}`, code)
}

function rethrowRedacted(error: unknown, config: McpConfig): never {
  if (error instanceof McpHttpError) {
    throw new McpHttpError(error.status, redactText(error.message, config), error.code)
  }
  throw error
}

export async function requestJson<T = unknown>(
  config: McpConfig,
  method: string,
  path: string,
  options: HttpOptions = {},
): Promise<T> {
  const body = options.body === undefined ? undefined
    : typeof options.body === 'string' ? options.body : Buffer.from(options.body)
  let result: HttpResult
  try {
    result = await requestBuffer(config, method, path, { ...options, ...(body !== undefined ? { body } : {}) })
  } catch (error) {
    rethrowRedacted(error, config)
  }
  try {
    ensureOk(result, path)
  } catch (error) {
    rethrowRedacted(error, config)
  }
  if (result.body.length === 0) return undefined as T
  try {
    return JSON.parse(result.body.toString('utf8')) as T
  } catch {
    throw new McpHttpError(502, `HTTP 502：服务返回了非 JSON 响应（${path}）`)
  }
}
