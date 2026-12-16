import type { Node as PMNode } from '@tiptap/pm/model'
import { findInText } from './findText.ts'

export interface MatchRange {
  from: number
  to: number
}

/**
 * 在文档里找全部命中，返回可直接用于 Decoration / Selection 的文档位置。
 *
 * 按「文本块」分别搜索，不跨块（段落、标题、列表项、引用、代码块、单元格里的段落都算块）：
 * - 块内把相邻文本节点拼成一条字符串，并记录每个字符对应的文档位置，
 *   因此跨 mark 的命中（如 `he` + 加粗 `llo`）也能找到；
 * - 块内遇到 hardBreak 等非文本节点时断开，查询不能跨过它；
 * - 不搜索图片 alt、占位提示等非正文内容。
 */
export function collectMatches(doc: PMNode, query: string, caseSensitive: boolean): MatchRange[] {
  if (!query) return []
  const out: MatchRange[] = []

  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true

    // 逐个 inline 子节点收集文本；非文本节点（hardBreak 等）会断开当前片段
    let segment = ''
    let positions: number[] = []
    const flush = (): void => {
      if (!segment) return
      for (const match of findInText(segment, query, caseSensitive)) {
        const from = positions[match.start]
        const last = positions[match.end - 1]
        if (from !== undefined && last !== undefined) out.push({ from, to: last + 1 })
      }
      segment = ''
      positions = []
    }

    node.forEach((child, offset) => {
      if (child.isText && child.text) {
        const startPos = pos + 1 + offset
        for (let i = 0; i < child.text.length; i += 1) positions.push(startPos + i)
        segment += child.text
      } else {
        flush()
      }
    })
    flush()

    // 文本块内部的 inline 节点已处理完，不再向下遍历（避免把 text 当块处理）
    return false
  })

  return out
}
