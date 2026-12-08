/**
 * 后端地址解析。
 *
 * 支持三种部署形态共用一个静态产物：
 *   1. 同源部署       —— 前端与服务端在同一主机（局域网默认）
 *   2. 静态站 + 本地服务端 —— 页面在 Cloudflare，服务端在局域网某台机器
 *   3. 静态站 + 云服务端   —— 页面在 Cloudflare，服务端在公网服务器
 *
 * 解析优先级（高到低）：
 *   URL 参数 ?server=  >  本地存储  >  同源（location.origin）
 *
 * 为什么必须做这件事：前端托管在 Cloudflare 时，location.host 指向 Cloudflare，
 * 直接推导 WebSocket 地址会连到错误的服务器。实测确认：
 * HTTPS 页面可以跨源连 wss://，但不能连 ws://（混合内容拦截）。
 */

export interface ResolveBackendOptions {
  /** 当前页面地址，默认取 location.href */
  pageUrl?: string
  /** 读取本地存储的函数，便于测试注入 */
  readStored?: () => string | null
  /** 写入本地存储的函数，便于测试注入 */
  writeStored?: (value: string) => void
}

/**
 * 校验并规范化后端地址；非法时返回 null。
 *
 * @param preferSecure 裸主机名（无协议）时是否补 https。
 *   由调用方根据页面是否为 HTTPS 决定——HTTPS 页面下补 http 会被
 *   混合内容规则拦截，导致用户明明填对了地址却连不上。
 */
export function normalizeBackendOrigin(input: string, preferSecure = false): string | null {
  const raw = input.trim()
  if (!raw) return null

  // 先看是否已带协议。带协议但协议不是 http(s) 时直接拒绝，
  // 否则 "ftp://a.com" 会被当成裸主机名补成 "https://ftp://a.com"，
  // URL 解析后主机名变成 "ftp"，静默得到一个错误地址。
  // 判断是否带协议。
  // 不能只看 "xxx:" ——像 `localhost:8443` 这种「主机:端口」也会匹配，
  // 被误判成协议后 URL 解析会把 host 解析为空。
  // 真正的 http(s) 协议要求后面跟 //。
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(raw)
  let candidate: string
  if (hasScheme) {
    if (!/^https?:\/\//i.test(raw)) return null
    candidate = raw
  } else {
    // 只输入 IP 或 host:port：按调用方指定的偏好补协议
    candidate = `${preferSecure ? 'https' : 'http'}://${raw}`
  }

  let url: URL
  try {
    url = new URL(candidate)
  } catch {
    return null
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null

  // 主机名校验。
  // new URL() 会接受一些畸形输入（例如 'https://bad!!' 能解析成功），
  // 若不校验就会把明显错误的地址当成合法值保存，
  // 用户随后遇到「保存成功但连不上」，很难定位。
  const host = url.hostname
  if (!host) return null
  // IPv4 字面量
  const isIPv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host)
  // 主机名：标签由字母/数字/连字符组成，长度 1-63，点分隔；单标签（如 localhost）也合法
  const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
  const isHostname = new RegExp('^' + label + '(?:\.' + label + ')*$', 'i').test(host)
  if (!isIPv4 && !isHostname) return null

  // 去掉路径、查询、hash，只保留 origin
  return url.origin
}

/** 判断是否为安全上下文下允许的地址（HTTPS 页面不能连 http 后端） */
export function isBackendAllowedForPage(backend: string, pageSecure: boolean): boolean {
  if (!pageSecure) return true
  return backend.startsWith('https://')
}

/**
 * 把 HTTP(S) 的 origin 转成 WebSocket 的 origin。
 * https -> wss, http -> ws
 */
export function toWsOrigin(httpOrigin: string): string {
  return httpOrigin.replace(/^http/i, 'ws')
}

export interface ResolvedBackend {
  /** 规范化后的 HTTP origin，如 https://192.168.1.104:8443 */
  origin: string
  /** WebSocket origin，如 wss://192.168.1.104:8443 */
  wsOrigin: string
  /** 地址来源，用于界面提示与排查 */
  source: 'query' | 'stored' | 'same-origin'
}

/**
 * 解析当前应连接的后端。
 * 返回 null 表示地址非法（例如用户在参数里传了乱七八糟的东西）。
 */
export function resolveBackend(opts: ResolveBackendOptions = {}): ResolvedBackend | null {
  const pageUrl = opts.pageUrl ?? (typeof location !== 'undefined' ? location.href : 'http://localhost/')
  const readStored = opts.readStored ?? (() => {
    try { return localStorage.getItem('colanwrite:backend') } catch { return null }
  })

  let page: URL
  try {
    page = new URL(pageUrl)
  } catch {
    return null
  }

  const pageSecure = page.protocol === 'https:'
  const fromQuery = page.searchParams.get('server')
  const fromStored = readStored()

  const candidates: Array<{ raw: string; source: ResolvedBackend['source'] }> = []
  if (fromQuery) candidates.push({ raw: fromQuery, source: 'query' })
  if (fromStored) candidates.push({ raw: fromStored, source: 'stored' })
  candidates.push({ raw: page.origin, source: 'same-origin' })

  for (const c of candidates) {
    const origin = normalizeBackendOrigin(c.raw, pageSecure)
    if (!origin) continue
    // HTTPS 页面不允许 http 后端：跳过并继续尝试下一个候选
    if (!isBackendAllowedForPage(origin, pageSecure)) continue
    return { origin, wsOrigin: toWsOrigin(origin), source: c.source }
  }
  return null
}

/** 保存后端地址到本地存储，下次打开自动使用 */
export function rememberBackend(
  raw: string,
  writeStored?: (v: string) => void,
  preferSecure = false
): boolean {
  const origin = normalizeBackendOrigin(raw, preferSecure)
  if (!origin) return false
  const write = writeStored ?? ((v: string) => {
    try { localStorage.setItem('colanwrite:backend', v) } catch { /* 隐私模式忽略 */ }
  })
  write(origin)
  return true
}

/** 清除已保存的后端地址，回到同源 */
export function forgetBackend(): void {
  try { localStorage.removeItem('colanwrite:backend') } catch { /* ignore */ }
}
