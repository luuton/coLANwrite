import * as Y from 'yjs'

/**
 * 用户自带 WebDAV 的云备份客户端。
 *
 * 约束：
 * - 配置（含用户名、密码/令牌）只保存在本机 localStorage，不经过 coLANwrite 服务端。
 * - 备份上传 Y.encodeStateAsUpdate(doc) 的原始二进制；恢复用 Y.applyUpdate 做 CRDT 合并，
 *   不是覆盖式还原。
 * - WebDAV 服务必须允许浏览器跨域（CORS），否则请求会在预检阶段被拦截。
 * - 浏览器无法区分「网络不通」与「CORS 被拦」，统一给出可操作的排查提示。
 */

export interface WebDavConfig {
  /** WebDAV 目录地址，已规范化为以 / 结尾 */
  url: string
  username: string
  password: string
  /** 相对目录的路径模板；支持 {room} 占位符 */
  path: string
  /** 同时在同目录保存一份可读的 .json 副本 */
  alsoJson: boolean
  /**
   * 图片公共访问地址前缀（可选），用于把上传到 WebDAV 的图片映射成可公开读取的 URL。
   * 留空时不写入配置对象，保持旧版本配置结构兼容。
   */
  imagePublicBase?: string
}

export const WEBDAV_CONFIG_KEY = 'colanwrite:webdav'
export const DEFAULT_WEBDAV_PATH = 'colanwrite-{room}.yjs'

export type WebDavErrorKind =
  | 'config'
  | 'network'
  | 'timeout'
  | 'auth'
  | 'not-found'
  | 'conflict'
  | 'method'
  | 'http'
  | 'invalid-payload'
  | 'storage'

export class WebDavError extends Error {
  readonly kind: WebDavErrorKind
  readonly status: number | undefined
  readonly detail: string | undefined

  constructor(
    kind: WebDavErrorKind,
    message: string,
    options: { status?: number; detail?: string } = {},
  ) {
    super(message)
    this.name = 'WebDavError'
    this.kind = kind
    this.status = options.status
    this.detail = options.detail
  }
}

export interface WebDavTarget {
  yjsUrl: string
  jsonUrl: string
  /** 供界面显示的人类可读路径（相对 WebDAV 目录） */
  relativePath: string
  /** 供界面显示的 JSON 副本路径 */
  jsonRelativePath: string
}

export interface NormalizeConfigOptions {
  /** 已知当前房间时，提前校验路径模板与 {room} 展开 */
  room?: string
  /** 当前页面是否为 HTTPS；HTTPS 页面请求 http 资源会被浏览器拦截 */
  isSecurePage?: boolean
}

function currentOrigin(origin?: string): string {
  if (origin) return origin
  if (typeof location !== 'undefined' && location.origin) return location.origin
  return '当前页面来源'
}

/** 跨域/网络失败的通用提示。浏览器里两者表现相同，必须一起说明。 */
export function corsHint(origin?: string): string {
  return `请确认地址可以访问，并确认该 WebDAV 服务允许 ${currentOrigin(origin)} 跨域访问。`
}

function splitPathTemplate(raw: string): { segments: string[]; directory: boolean } {
  const normalized = raw.trim().replace(/\\/g, '/')
  if (/[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new WebDavError('config', '目标路径不能包含控制字符。')
  }
  const segments = normalized.split('/').filter((segment) => segment.length > 0)
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new WebDavError('config', '目标路径不能包含 . 或 .. 目录。')
  }
  return { segments, directory: normalized.endsWith('/') }
}

function parseBaseUrl(raw: string): URL {
  const text = raw.trim()
  if (!text) {
    throw new WebDavError('config', '请填写 WebDAV 目录地址（以 https:// 或 http:// 开头）。')
  }
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    throw new WebDavError('config', 'WebDAV 地址格式不正确，示例：https://dav.example.com/dav/')
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new WebDavError('config', 'WebDAV 地址只支持 http:// 或 https://。')
  }
  if (parsed.username || parsed.password) {
    throw new WebDavError('config', '请把用户名和密码填到对应输入框，不要写进地址。')
  }
  if (parsed.search || parsed.hash) {
    throw new WebDavError('config', 'WebDAV 地址只填写目录，不要带 ? 或 # 参数。')
  }
  if (!parsed.hostname) {
    throw new WebDavError('config', 'WebDAV 地址缺少主机名。')
  }
  if (!parsed.pathname.endsWith('/')) parsed.pathname += '/'
  return parsed
}

/** 规范化图片公共访问地址前缀：只接受 http(s)，拒绝凭据/参数，去掉末尾斜杠。空字符串抛错。 */
export function normalizeImagePublicBase(raw: string): string {
  const text = raw.trim()
  if (!text) {
    throw new WebDavError('config', '图片公共访问地址前缀不能为空；不需要请留空。')
  }
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    throw new WebDavError(
      'config',
      '图片公共访问地址前缀格式不正确，示例：https://img.example.com/images',
    )
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new WebDavError('config', '图片公共访问地址前缀只支持 http:// 或 https://。')
  }
  if (parsed.username || parsed.password) {
    throw new WebDavError('config', '图片公共访问地址前缀不能包含用户名或密码。')
  }
  if (parsed.search || parsed.hash) {
    throw new WebDavError('config', '图片公共访问地址前缀只填写目录地址，不要带 ? 或 # 参数。')
  }
  if (!parsed.hostname) {
    throw new WebDavError('config', '图片公共访问地址前缀缺少主机名。')
  }
  const stripped = parsed.toString().replace(/\/+$/, '')
  return stripped || parsed.origin
}

/**
 * 校验并规范化配置。保存与表单提交都走这里，避免把半截配置存进 localStorage。
 * 出错抛 WebDavError('config')，消息可直接展示给用户。
 */
export function normalizeWebDavConfig(
  input: Partial<WebDavConfig>,
  options: NormalizeConfigOptions = {},
): WebDavConfig {
  const base = parseBaseUrl(typeof input.url === 'string' ? input.url : '')
  if (options.isSecurePage && base.protocol === 'http:') {
    throw new WebDavError(
      'config',
      '当前页面是 HTTPS，只能填写 https:// 的 WebDAV 地址。',
    )
  }

  const username = typeof input.username === 'string' ? input.username.trim() : ''
  // 密码/令牌可能有意义的首尾空格，不做 trim。
  const password = typeof input.password === 'string' ? input.password : ''
  const rawPath = typeof input.path === 'string' ? input.path.trim() : ''
  const path = rawPath || DEFAULT_WEBDAV_PATH
  splitPathTemplate(path)

  const config: WebDavConfig = {
    url: base.toString(),
    username,
    password,
    path,
    alsoJson: input.alsoJson === true,
  }
  const rawImageBase = typeof input.imagePublicBase === 'string' ? input.imagePublicBase.trim() : ''
  if (rawImageBase) config.imagePublicBase = normalizeImagePublicBase(rawImageBase)
  if (options.room) resolveWebDavTarget(config, options.room)
  return config
}

function encodePathSegments(segments: string[]): string[] {
  return segments.map((segment) => encodeURIComponent(segment))
}

/** 把 WebDAV 目录地址与路径模板合成为具体文件 URL（含 {room} 展开）。 */
export function resolveWebDavTarget(
  config: Pick<WebDavConfig, 'url' | 'path'>,
  room: string,
): WebDavTarget {
  const base = parseBaseUrl(config.url)
  const roomToken = room.trim() || 'document'
  const rawPath = config.path.trim() || DEFAULT_WEBDAV_PATH
  const { segments, directory } = splitPathTemplate(rawPath)

  const finalSegments = segments.map((segment) => segment.replaceAll('{room}', roomToken))
  if (finalSegments.length === 0 || directory) {
    finalSegments.push(`${roomToken}.yjs`)
  }
  const encoded = encodePathSegments(finalSegments)

  const yjs = new URL(base.toString())
  yjs.pathname = base.pathname + encoded.join('/')
  yjs.search = ''
  yjs.hash = ''

  const json = new URL(yjs.toString())
  const jsonPath = /\.yjs$/i.test(json.pathname)
    ? json.pathname.replace(/\.yjs$/i, '.json')
    : `${json.pathname}.json`
  json.pathname = jsonPath

  const jsonSegments = [...finalSegments]
  const lastSegment = jsonSegments[jsonSegments.length - 1] ?? ''
  jsonSegments[jsonSegments.length - 1] = /\.yjs$/i.test(lastSegment)
    ? lastSegment.replace(/\.yjs$/i, '.json')
    : `${lastSegment}.json`

  return {
    yjsUrl: yjs.toString(),
    jsonUrl: json.toString(),
    relativePath: finalSegments.join('/'),
    jsonRelativePath: jsonSegments.join('/'),
  }
}

/** Basic 认证头（UTF-8 编码，兼容中文用户名/密码）。空凭据时不发送 Authorization。 */
export function basicAuthorization(username: string, password: string): string | null {
  if (!username && !password) return null
  const bytes = new TextEncoder().encode(`${username}:${password}`)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!)
  return `Basic ${btoa(binary)}`
}

export interface WebDavStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function defaultStorage(): WebDavStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** 读取本机保存的 WebDAV 配置；不存在、损坏或不可读时返回 null。 */
export function loadWebDavConfig(storage: WebDavStorage | null = defaultStorage()): WebDavConfig | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(WEBDAV_CONFIG_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<WebDavConfig> | null
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.url !== 'string' || typeof parsed.username !== 'string' || typeof parsed.password !== 'string') {
      return null
    }
    return normalizeWebDavConfig({
      url: parsed.url,
      username: parsed.username,
      password: parsed.password,
      path: typeof parsed.path === 'string' ? parsed.path : DEFAULT_WEBDAV_PATH,
      alsoJson: parsed.alsoJson === true,
      imagePublicBase: typeof parsed.imagePublicBase === 'string' ? parsed.imagePublicBase : undefined,
    })
  } catch {
    return null
  }
}

/** 保存配置到本机 localStorage；失败（隐私模式/配额）抛 storage 错误，由表单提示。 */
export function saveWebDavConfig(
  input: Partial<WebDavConfig>,
  storage: WebDavStorage | null = defaultStorage(),
): WebDavConfig {
  const config = normalizeWebDavConfig(input)
  if (!storage) {
    throw new WebDavError('storage', '浏览器本地存储不可用，WebDAV 设置未保存（可能是隐私模式或禁用了存储）。')
  }
  try {
    storage.setItem(WEBDAV_CONFIG_KEY, JSON.stringify(config))
  } catch {
    throw new WebDavError('storage', '无法保存设置，浏览器本地存储不可用或空间不足（可能是隐私模式）。')
  }
  return config
}

export function clearWebDavConfig(storage: WebDavStorage | null = defaultStorage()): void {
  if (!storage) return
  try {
    storage.removeItem(WEBDAV_CONFIG_KEY)
  } catch {
    throw new WebDavError('storage', '无法清除当前浏览器保存的 WebDAV 设置。')
  }
}

export type WebDavFetch = (input: string | URL, init?: RequestInit) => Promise<Response>

const defaultFetch: WebDavFetch = (input, init) => fetch(input, init)

export interface WebDavRequestOptions {
  fetchImpl?: WebDavFetch
  timeoutMs?: number
  /** 出错时展示的页面来源，用于说明 CORS 允许来源；默认 location.origin */
  pageOrigin?: string
  now?: () => number
}

const DEFAULT_TIMEOUT_MS = 30_000

function responseError(res: Response, action: 'put' | 'get', origin?: string): WebDavError {
  const status = res.status
  if (status === 0) {
    return new WebDavError('network', `无法连接 WebDAV。${corsHint(origin)}`)
  }
  if (status === 401 || status === 403) {
    return new WebDavError(
      'auth',
      status === 401
        ? 'WebDAV 登录失败：请检查用户名和密码/令牌。'
        : 'WebDAV 拒绝访问：账号没有该目录的写入或读取权限。',
      { status },
    )
  }
  if (status === 404) {
    return new WebDavError(
      'not-found',
      action === 'get'
        ? '找不到备份文件，请先备份或检查目标路径。'
        : '远端路径不存在，请检查 WebDAV 地址与目标路径。',
      { status },
    )
  }
  if (status === 409) {
    return new WebDavError(
      'conflict',
      '远端文件夹不存在或路径冲突，请先在 WebDAV 中创建文件夹，或修改目标路径。',
      { status },
    )
  }
  if (status === 405) {
    return new WebDavError(
      'method',
      'WebDAV 服务不允许该操作，请确认填写的是支持写入的 WebDAV 文件夹。',
      { status },
    )
  }
  if (status === 413) {
    return new WebDavError('http', '上传文件过大，WebDAV 服务拒绝接收。', { status })
  }
  if (status === 423) {
    return new WebDavError('http', '远端文件被锁定，请稍后重试。', { status })
  }
  return new WebDavError(
    'http',
    `WebDAV 请求失败${res.statusText ? '：' + res.statusText : ''}，请检查服务状态。`,
    { status },
  )
}

async function request(
  input: string,
  init: RequestInit,
  options: WebDavRequestOptions,
  action: 'put' | 'get',
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? defaultFetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    const res = await fetchImpl(input, {
      ...init,
      signal: controller.signal,
      mode: 'cors',
      credentials: 'omit',
      cache: 'no-store',
    })
    if (!res.ok) throw responseError(res, action, options.pageOrigin)
    return res
  } catch (error) {
    if (error instanceof WebDavError) throw error
    if (timedOut || (error instanceof Error && error.name === 'AbortError')) {
      throw new WebDavError(
        'timeout',
        `WebDAV 请求超时（${Math.round(timeoutMs / 100) / 10} 秒），请检查网络或 WebDAV 服务状态。`,
      )
    }
    throw new WebDavError(
      'network',
      `无法连接 WebDAV。${corsHint(options.pageOrigin)}`,
      { detail: error instanceof Error ? error.message : String(error) },
    )
  } finally {
    clearTimeout(timer)
  }
}

function authHeaders(config: WebDavConfig): Record<string, string> {
  const authorization = basicAuthorization(config.username, config.password)
  return authorization ? { Authorization: authorization } : {}
}

export interface BackupOptions extends WebDavRequestOptions {
  config: WebDavConfig
  room: string
  doc: Y.Doc
  /** 当前编辑器 JSON，用于 alsoJson 的可读副本；不传时副本 content 为 null */
  jsonContent?: unknown
}

export interface BackupResult {
  relativePath: string
  yjsUrl: string
  bytes: number
  jsonRelativePath: string | null
  jsonUrl: string | null
  jsonBytes: number | null
  /** 主备份成功但可选 JSON 副本失败时的说明；主备份失败会直接抛错 */
  jsonError: string | null
  savedAt: number
  elapsedMs: number
}

/**
 * 备份当前文档到 WebDAV。
 * 主文件 .yjs 上传失败会抛 WebDavError；可选 JSON 副本失败不推翻主备份结果，放在 jsonError 里。
 */
export async function backupDocument(options: BackupOptions): Promise<BackupResult> {
  const { config, room, doc, jsonContent } = options
  const now = options.now ?? (() => Date.now())
  const target = resolveWebDavTarget(config, room)
  const startedAt = now()
  const bytes = Y.encodeStateAsUpdate(doc)
  const auth = authHeaders(config)

  await request(
    target.yjsUrl,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream', ...auth },
      body: new Uint8Array(bytes),
    },
    options,
    'put',
  )

  let jsonRelativePath: string | null = null
  let jsonUrl: string | null = null
  let jsonBytes: number | null = null
  let jsonError: string | null = null

  if (config.alsoJson) {
    const savedAt = now()
    const payload = {
      room,
      savedAt: new Date(savedAt).toISOString(),
      format: 'tiptap-json',
      content: jsonContent ?? null,
    }
    const body = new TextEncoder().encode(JSON.stringify(payload, null, 2))
    try {
      await request(
        target.jsonUrl,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...auth },
          body,
        },
        options,
        'put',
      )
      jsonRelativePath = target.jsonRelativePath
      jsonUrl = target.jsonUrl
      jsonBytes = body.byteLength
    } catch (error) {
      jsonError = error instanceof Error ? error.message : 'JSON 副本上传失败。'
    }
  }

  return {
    relativePath: target.relativePath,
    yjsUrl: target.yjsUrl,
    bytes: bytes.byteLength,
    jsonRelativePath,
    jsonUrl,
    jsonBytes,
    jsonError,
    savedAt: now(),
    elapsedMs: Math.max(0, now() - startedAt),
  }
}

export interface RestoreOptions extends WebDavRequestOptions {
  config: WebDavConfig
  room: string
  doc: Y.Doc
}

export interface RestoreResult {
  relativePath: string
  yjsUrl: string
  bytes: number
  lastModified: string | null
  elapsedMs: number
}

/**
 * 从 WebDAV 读取 .yjs 快照并按 CRDT 合并语义应用到当前文档。
 * 先临时文档校验，避免损坏的远端文件修改到一半才抛错。
 */
export async function restoreDocument(options: RestoreOptions): Promise<RestoreResult> {
  const { config, room, doc } = options
  const now = options.now ?? (() => Date.now())
  const target = resolveWebDavTarget(config, room)
  const startedAt = now()
  const auth = authHeaders(config)

  const res = await request(target.yjsUrl, { method: 'GET', headers: auth }, options, 'get')

  let buffer: ArrayBuffer
  try {
    buffer = await res.arrayBuffer()
  } catch (error) {
    throw new WebDavError(
      'network',
      `读取远端备份失败。${corsHint(options.pageOrigin)}`,
      { detail: error instanceof Error ? error.message : String(error) },
    )
  }
  const bytes = new Uint8Array(buffer)
  if (bytes.byteLength === 0) {
    throw new WebDavError('invalid-payload', '远端备份文件为空或已损坏，当前文档未修改。')
  }

  let probe: Y.Doc | null = null
  try {
    probe = new Y.Doc()
    Y.applyUpdate(probe, bytes, 'probe')
  } catch {
    throw new WebDavError('invalid-payload', '远端备份文件已损坏，当前文档未修改。')
  } finally {
    probe?.destroy()
  }

  Y.applyUpdate(doc, bytes, 'remote')
  return {
    relativePath: target.relativePath,
    yjsUrl: target.yjsUrl,
    bytes: bytes.byteLength,
    lastModified: res.headers.get('last-modified'),
    elapsedMs: Math.max(0, now() - startedAt),
  }
}

/* ========== 图片上传到用户自己的 WebDAV ========== */

export const MAX_WEBDAV_IMAGE_BYTES = 5 * 1024 * 1024
export const WEBDAV_IMAGE_FOLDER = 'colanwrite-images'
/** 供 <input type="file" accept> 使用，与后端白名单保持一致 */
export const WEBDAV_IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif'

const IMAGE_MIME_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

function normalizeImageMimeType(raw: string): string | null {
  const mime = raw.split(';')[0]?.trim().toLowerCase() ?? ''
  return Object.prototype.hasOwnProperty.call(IMAGE_MIME_EXTENSIONS, mime) ? mime : null
}

function sanitizePathSegment(raw: string, fallback: string, maxLength = 40): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, '-')
    .replace(/\p{Cf}/gu, '')
    .replace(/[\/\\:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, maxLength)
    .replace(/^[.-]+|[.-]+$/g, '')
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback
  return cleaned
}

function sanitizeImageStem(filename: string): string {
  const base = filename.replace(/\\/g, '/').split('/').pop() ?? ''
  return sanitizePathSegment(base.replace(/\.[a-z0-9]{1,8}$/i, ''), 'image', 32)
}

function randomToken(length = 8): string {
  const bytes = new Uint8Array(Math.ceil(length / 2))
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  let hex = ''
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i]!.toString(16).padStart(2, '0')
  return hex.slice(0, Math.max(1, length))
}

/** 把公共访问前缀与相对路径合成为图片 URL，逐段编码并拒绝 . / .. 与控制字符。 */
export function composeWebDavImageUrl(publicBase: string, relativePath: string): string {
  const base = normalizeImagePublicBase(publicBase)
  const raw = relativePath.trim()
  if (!raw) throw new WebDavError('config', '图片相对路径不能为空。')
  const { segments } = splitPathTemplate(raw)
  if (segments.length === 0) throw new WebDavError('config', '图片相对路径不能为空。')
  return `${base}/${encodePathSegments(segments).join('/')}`
}

export interface ResolveImageUploadOptions {
  config: WebDavConfig
  file: Pick<Blob, 'size' | 'type'>
  filename: string
  room?: string
  /** 覆盖 config.imagePublicBase；传 null 表示显式不使用公共前缀 */
  publicUrlBase?: string | null
  now?: () => number
  random?: () => string
}

export interface ResolvedImageUpload {
  /** 写入文档的公开 http(s) 图片地址 */
  url: string
  /** 相对 WebDAV 目录的路径（未编码，供界面显示） */
  relativePath: string
  /** 实际 PUT 到的 WebDAV 文件地址 */
  fileUrl: string
  contentType: string
  bytes: number
  uploadedAt: number
  /** 是否使用了图片公共访问前缀；false 时链接即 WebDAV 文件地址，需服务允许匿名读取 */
  usesPublicBase: boolean
}

/**
 * 校验图片并计算唯一上传路径，不发起网络请求（便于测试与复用）。
 * 文件类型只认 MIME 白名单，扩展名由 MIME 推导，不信任原文件名。
 */
export function resolveImageUpload(options: ResolveImageUploadOptions): ResolvedImageUpload {
  const { config, file, filename } = options
  const mime = normalizeImageMimeType(file.type)
  if (!mime) {
    throw new WebDavError(
      'invalid-payload',
      '只支持 PNG、JPEG、WebP、GIF 图片，不支持 SVG 或其他文件类型。',
    )
  }
  if (!(file.size > 0)) {
    throw new WebDavError('invalid-payload', '图片文件是空的，请重新选择。')
  }
  if (file.size > MAX_WEBDAV_IMAGE_BYTES) {
    const limitMb = Math.round((MAX_WEBDAV_IMAGE_BYTES / 1024 / 1024) * 10) / 10
    throw new WebDavError(
      'invalid-payload',
      `图片超过 ${limitMb} MB 大小限制，请压缩后再上传。`,
    )
  }

  const base = parseBaseUrl(config.url)
  const roomSegment = sanitizePathSegment(options.room ?? '', 'docs')
  const extension = IMAGE_MIME_EXTENSIONS[mime]!
  const now = options.now ?? (() => Date.now())
  const uploadedAt = now()
  const timestamp = Math.max(0, Math.trunc(uploadedAt))
  const rawRandom = (options.random ?? (() => randomToken(8)))().replace(/[^a-z0-9]/gi, '').toLowerCase()
  const unique = rawRandom || randomToken(8)
  const stem = sanitizeImageStem(filename)
  const storedName = `${timestamp}-${unique}-${stem}.${extension}`

  const segments = [WEBDAV_IMAGE_FOLDER, roomSegment, storedName]
  const relativePath = segments.join('/')
  const encoded = encodePathSegments(segments)
  const fileUrl = new URL(base.toString())
  fileUrl.pathname = base.pathname + encoded.join('/')
  fileUrl.search = ''
  fileUrl.hash = ''

  const rawPublicBase = options.publicUrlBase === undefined
    ? config.imagePublicBase
    : options.publicUrlBase
  const publicBase = typeof rawPublicBase === 'string' && rawPublicBase.trim()
    ? normalizeImagePublicBase(rawPublicBase)
    : null
  const url = publicBase
    ? composeWebDavImageUrl(publicBase, relativePath)
    : fileUrl.toString()

  return {
    url,
    relativePath,
    fileUrl: fileUrl.toString(),
    contentType: mime,
    bytes: file.size,
    uploadedAt,
    usesPublicBase: publicBase !== null,
  }
}

export interface UploadImageOptions extends WebDavRequestOptions {
  config: WebDavConfig
  file: Blob
  filename: string
  room?: string
  publicUrlBase?: string | null
  random?: () => string
}

export type UploadImageResult = ResolvedImageUpload

/**
 * 把单张图片 PUT 到用户自己的 WebDAV。
 * 文档里只保存返回的 http(s) URL，不上传任何图片内容到 coLANwrite 服务端。
 */
export async function uploadWebDavImage(options: UploadImageOptions): Promise<UploadImageResult> {
  const resolved = resolveImageUpload(options)
  const auth = authHeaders(options.config)
  await request(
    resolved.fileUrl,
    {
      method: 'PUT',
      headers: { 'Content-Type': resolved.contentType, ...auth },
      body: options.file,
    },
    options,
    'put',
  )
  return resolved
}
