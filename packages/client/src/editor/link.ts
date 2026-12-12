// 未写协议时只接受域名、IP 或 localhost，避免把其他协议当成站点地址。
const bareHost = /^(?:localhost|(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+)(?::\d+)?(?:[/?#]|$)/iu

export function normalizeEditorLink(raw: string): string | null {
  // 远端文档中的链接属性可能缺失，不应使渲染失败。
  if (typeof raw !== 'string') return null
  const value = raw.trim()
  if (!value || /[\s\\\u0000-\u001f\u007f]/.test(value)) return null

  const href = bareHost.test(value) ? 'https://' + value : value
  if (!/^https?:\/\/[^/]/i.test(href) && !/^mailto:[^@/?#]+@[^@/?#]+(?:\?.*)?$/i.test(href)) {
    return null
  }
  try {
    const url = new URL(href)
    return url.username || url.password ? null : url.href
  } catch {
    return null
  }
}
