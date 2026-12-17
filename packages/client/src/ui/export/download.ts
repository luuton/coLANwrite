/**
 * 导出的落地部分：文件名、下载、HTML 文档骨架、打印。
 *
 * 文件名规则来自 docs/plan/editor-features.md：
 * `<房间标题>-<短码>-<YYYYMMDD>.<ext>`，标题缺失时退化为 `<短码>-<YYYYMMDD>.<ext>`。
 * Windows 不允许 \ / : * ? " < > |，macOS 不允许冒号，Android 不允许控制字符，
 * 三者取交集后统一过滤，保证同一个文件名在三个平台都能落地。
 */

const ILLEGAL_FILENAME = /[\\/:*?"<>|\u0000-\u001F\u007F]/g

function sanitizePart(raw: string, maxLength: number): string {
  return raw
    .replace(ILLEGAL_FILENAME, ' ')
    .replace(/\s+/g, '-')
    .replace(/^[-.\s]+/, '')
    .replace(/[-.\s]+$/, '')
    .slice(0, maxLength)
}

function dateStamp(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}${month}${day}`
}

export interface FileNameOptions {
  /** 房间短码，始终存在 */
  code: string
  /** 房间标题，客户端不一定拿得到（P2P 模式没有房间注册表） */
  title?: string
  /** 扩展名，不带点 */
  extension: string
  date?: Date
}

export function buildFileName(options: FileNameOptions): string {
  const parts: string[] = []
  const title = sanitizePart(options.title ?? '', 40)
  if (title) parts.push(title)
  const code = sanitizePart(options.code, 12)
  if (code) parts.push(code)
  parts.push(dateStamp(options.date ?? new Date()))
  return `${parts.join('-')}.${options.extension}`
}

/** 触发浏览器下载一个 Blob；与 downloadText 共用 object URL 回收策略 */
export function downloadBlob(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = fileName
    anchor.rel = 'noopener'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    window.setTimeout(() => URL.revokeObjectURL(url), 10000)
  }
}

/** 触发浏览器下载；创建的 object URL 用完即回收，避免长期占用内存 */
export function downloadText(fileName: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = fileName
    anchor.rel = 'noopener'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  } finally {
    // 立刻 revoke 会让部分浏览器取消下载，延迟回收
    window.setTimeout(() => URL.revokeObjectURL(url), 10000)
  }
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

const DOCUMENT_STYLE = `
:root { color-scheme: light; }
body {
  margin: 0 auto;
  padding: 32px 24px 64px;
  max-width: 760px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
  font-size: 16px;
  line-height: 1.75;
  color: #1f2328;
  background: #fff;
  overflow-wrap: break-word;
}
h1, h2, h3, h4 { line-height: 1.3; margin: 1.6em 0 0.6em; }
h1 { font-size: 1.9em; }
h2 { font-size: 1.5em; }
h3 { font-size: 1.25em; }
p { margin: 0.8em 0; }
a { color: #1a5fb4; }
blockquote {
  margin: 1em 0;
  padding: 0.2em 1em;
  border-left: 3px solid #d0d7de;
  color: #57606a;
}
pre {
  margin: 1em 0;
  padding: 12px 14px;
  background: #f6f8fa;
  border: 1px solid #d0d7de;
  border-radius: 6px;
  overflow-x: auto;
}
code {
  font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
  font-size: 0.9em;
  background: #f6f8fa;
  padding: 0.1em 0.35em;
  border-radius: 4px;
}
pre code { background: none; padding: 0; font-size: 0.875em; }
table { border-collapse: collapse; width: 100%; margin: 1em 0; font-size: 0.95em; }
th, td { border: 1px solid #d0d7de; padding: 6px 10px; text-align: left; vertical-align: top; }
th { background: #f6f8fa; }
hr { border: none; border-top: 1px solid #d0d7de; margin: 2em 0; }
ul, ol { padding-left: 1.6em; }
li { margin: 0.3em 0; }
img { max-width: 100%; }
@page { margin: 16mm; }
@media print {
  body { padding: 0; max-width: none; font-size: 11pt; }
  a { color: inherit; text-decoration: underline; }
  pre, blockquote, table { break-inside: avoid; }
  h1, h2, h3 { break-after: avoid; }
  tr, img { break-inside: avoid; }
}
`

export interface HtmlDocumentOptions {
  title: string
  /** 编辑器产出的 HTML 片段 */
  body: string
}

/** 独立 HTML 文档：自带样式，脱离应用的 CSS 也能读 */
export function buildHtmlDocument(options: HtmlDocumentOptions): string {
  const title = escapeHtml(options.title)
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>${DOCUMENT_STYLE}</style>
</head>
<body>
${options.body}
</body>
</html>
`
}

/**
 * 用隐藏 iframe 打印。
 * 直接 window.print() 会把应用自身的样式和侧栏一起打进预览，
 * iframe 里只有导出的文档，分页与页边距都可控。
 */
export function printHtml(html: string): void {
  const frame = document.createElement('iframe')
  frame.setAttribute('aria-hidden', 'true')
  frame.setAttribute('title', '打印预览')
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;'
  document.body.appendChild(frame)

  const doc = frame.contentDocument
  if (!doc) {
    frame.remove()
    return
  }
  doc.open()
  doc.write(html)
  doc.close()

  // 等布局与字体落定再唤起打印，否则可能打出空白页
  window.setTimeout(() => {
    try {
      frame.contentWindow?.focus()
      frame.contentWindow?.print()
    } finally {
      window.setTimeout(() => frame.remove(), 1000)
    }
  }, 200)
}
