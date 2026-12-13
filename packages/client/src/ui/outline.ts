import type { JSONContent } from '@tiptap/core'

/**
 * 大纲与章节锚点。
 *
 * 锚点用标题文本而不是节点 ID：给 heading 加 id 需要改扩展配置（A 线）
 * 并给历史文档做 ID 补全迁移，成本远高于收益。代价是标题改名后旧链接失效，
 * 属于「尽力而为」的锚点，已在 docs/plan/editor-features.md 里写明边界。
 */

/** 大纲最多收录到 H3 */
const MAX_LEVEL = 3

export interface HeadingInfo {
  level: number
  text: string
}

export interface OutlineItem extends HeadingInfo {
  /** ProseMirror 文档位置，用于滚动与光标定位 */
  pos: number
}

function nodeText(node: JSONContent): string {
  if (typeof node.text === 'string') return node.text
  return (node.content ?? []).map(nodeText).join('')
}

/** 从 ProseMirror JSON 抽 H1–H3；不带位置信息，供测试与非编辑器场景使用 */
export function collectHeadings(json: JSONContent): HeadingInfo[] {
  const out: HeadingInfo[] = []
  const walk = (node: JSONContent): void => {
    if (node.type === 'heading') {
      const level = typeof node.attrs?.['level'] === 'number' ? node.attrs['level'] : 1
      if (level <= MAX_LEVEL) out.push({ level, text: nodeText(node).trim() })
      return
    }
    for (const child of node.content ?? []) walk(child)
  }
  walk(json)
  return out
}

/**
 * 生成锚点片段：`#h=<标题>`，同名标题第 n 个追加 `&n=n`。
 * 用 `&` 而非 `~` 分隔，因为 encodeURIComponent 会把文本里的 `&` 编成 %26，不会产生歧义。
 */
export function buildAnchorHash(text: string, occurrence = 1): string {
  const base = `#h=${encodeURIComponent(text.trim())}`
  return occurrence > 1 ? `${base}&n=${occurrence}` : base
}

export interface Anchor {
  text: string
  occurrence: number
}

export function parseAnchorHash(hash: string): Anchor | null {
  if (!hash) return null
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  if (!raw.startsWith('h=')) return null
  const [pair = '', extra] = raw.split('&')
  const encoded = pair.slice(2)
  if (!encoded) return null

  let text: string
  try {
    text = decodeURIComponent(encoded)
  } catch {
    return null // 非法转义，当作没有锚点
  }
  const trimmed = text.trim()
  if (!trimmed) return null

  const occurrence = extra?.startsWith('n=') ? Math.max(1, Number(extra.slice(2)) || 1) : 1
  return { text: trimmed, occurrence }
}

/** 按标题文本 + 同名序号定位到第几个大纲项；找不到返回 -1 */
export function findAnchorIndex(items: Array<{ text: string }>, anchor: Anchor): number {
  let seen = 0
  for (let i = 0; i < items.length; i++) {
    if ((items[i]?.text ?? '').trim() !== anchor.text) continue
    seen += 1
    if (seen === anchor.occurrence) return i
  }
  return -1
}

/** 该项是同名标题里的第几个（从 1 开始），用于生成链接 */
export function occurrenceOf(items: Array<{ text: string }>, index: number): number {
  const target = (items[index]?.text ?? '').trim()
  if (!target) return 1
  let seen = 0
  for (let i = 0; i <= index && i < items.length; i++) {
    if ((items[i]?.text ?? '').trim() === target) seen += 1
  }
  return seen
}
