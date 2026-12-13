/**
 * 图片只允许外链，禁止内嵌 base64。
 *
 * 理由（docs/plan/editor-features.md 陷阱 1）：100 KB 截图 base64 后约 133 KB，
 * 全部写进 Y.Doc，之后每个新成员同步都要下载；WebRTC 单条消息约 256 KB 上限，
 * 一张图就可能让同步失败。文字约 40 B/字，133 KB 相当于三千多字。
 */

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:'])

/** 图片插入被拦截时派发的事件，界面据此给出提示 */
export const IMAGE_BLOCKED_EVENT = 'colanwrite:image-blocked'

export interface ImageBlockedDetail {
  count: number
  reason: 'inline' | 'protocol' | 'file'
}

/** 校验图片地址：只接受 http(s) 绝对地址，其余（data:/blob:/javascript:/相对路径）一律拒绝 */
export function normalizeImageUrl(input: string): string | null {
  const raw = input.trim()
  if (!raw) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) return null
  if (!url.hostname) return null
  return url.toString()
}

/** 从 URL 末段推一个替代文字，供 alt 留空时兜底 */
export function altFromUrl(src: string): string {
  try {
    const url = new URL(src)
    const last = url.pathname.split('/').filter(Boolean).pop() ?? ''
    const name = decodeURIComponent(last).replace(/\.[a-z0-9]{1,8}$/i, '')
    return name || '图片'
  } catch {
    return '图片'
  }
}

/** 通知界面「刚才有图片被拦下了」 */
export function reportBlockedImage(count: number, reason: ImageBlockedDetail['reason']): void {
  if (typeof document === 'undefined' || count <= 0) return
  document.dispatchEvent(new CustomEvent<ImageBlockedDetail>(IMAGE_BLOCKED_EVENT, {
    detail: { count, reason },
  }))
}

function readSrc(tag: string): string {
  const matched = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag)
  return (matched?.[1] ?? matched?.[2] ?? matched?.[3] ?? '').trim()
}

/**
 * 粘贴的 HTML 里剥掉不允许的图片。
 *
 * 从网页复制图片时，剪贴板常带 `<img src="data:image/png;base64,...">`，
 * 不拦就等于绕过了 URL 限制，把 base64 塞进文档。
 */
export function stripInlineImages(html: string): string {
  let blocked = 0
  const cleaned = html.replace(/<img\b[^>]*>/gi, (tag) => {
    const src = readSrc(tag)
    if (/^(data|blob):/i.test(src)) {
      blocked += 1
      return ''
    }
    // 相对路径与非法协议同样丢弃：它们要么加载不出，要么能绕过白名单
    if (src && !normalizeImageUrl(src)) {
      blocked += 1
      return ''
    }
    return tag
  })
  if (blocked > 0) reportBlockedImage(blocked, 'inline')
  return cleaned
}
