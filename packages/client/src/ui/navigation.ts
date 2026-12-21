import { resolveBackend } from '@colanwrite/shared'

/**
 * 为站内相对地址补齐当前后端地址参数。
 *
 * 静态站 + 跨源后端部署时，邀请链接会带 `?server=`；页面内跳转如果在 URL 上
 * 丢掉该参数，接收端会回退到静态站同源地址，导致 API/WebSocket 连错主机。
 */
export function withBackendQuery(path: string, opts: { preserveExisting?: boolean } = {}): string {
  if (typeof location === 'undefined') return path
  let url: URL
  try {
    url = new URL(path, location.origin)
  } catch {
    return path
  }
  if (url.origin !== location.origin) return path
  if (url.searchParams.has('server')) return `${url.pathname}${url.search}${url.hash}`
  if (opts.preserveExisting === false) return `${url.pathname}${url.search}${url.hash}`
  const backend = resolveBackend()
  if (backend && backend.origin !== location.origin) {
    url.searchParams.set('server', backend.origin)
  }
  return `${url.pathname}${url.search}${url.hash}`
}

/** 生成带后端参数的绝对分享链接。 */
export function appShareUrl(path: string): string {
  if (typeof location === 'undefined') return path
  return new URL(withBackendQuery(path), location.origin).toString()
}

/**
 * 跳转到站内地址并保留当前后端参数。
 * 传入绝对外链时保持原样。
 */
export function assignWithBackend(path: string): void {
  if (typeof location === 'undefined') return
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) && !path.startsWith(`${location.origin}/`)) {
    location.assign(path)
    return
  }
  location.assign(withBackendQuery(path))
}
