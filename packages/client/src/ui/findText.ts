/**
 * 查找匹配核心（纯文本，无编辑器依赖，便于单测）。
 *
 * 口径：从左到右、非重叠（"aaa" 查 "aa" 只有一处，起点 0）；
 * 默认大小写不敏感；查询为空返回空。
 */

export interface TextMatch {
  /** 命中在原文中的起始下标（含） */
  start: number
  /** 命中在原文中的结束下标（不含） */
  end: number
}

/** 大小写折叠；长度变化时返回 null（调用方回退到精确匹配，避免下标偏移） */
function fold(text: string): string | null {
  const lowered = text.toLowerCase()
  return lowered.length === text.length ? lowered : null
}

export function findInText(text: string, query: string, caseSensitive: boolean): TextMatch[] {
  if (!text || !query) return []

  // 个别 Unicode 字符 toLowerCase 后长度会变，此时无法把命中下标映射回原文：
  // 该次查找退化为精确匹配，宁可少命中也不给出错误位置。
  const foldedText = caseSensitive ? null : fold(text)
  const foldedQuery = caseSensitive ? null : fold(query)
  const useFolded = foldedText !== null && foldedQuery !== null
  const haystack = useFolded ? foldedText : text
  const needle = useFolded ? foldedQuery : query

  if (needle.length === 0) return []
  const matches: TextMatch[] = []
  let from = 0
  while (from <= haystack.length - needle.length) {
    const index = haystack.indexOf(needle, from)
    if (index === -1) break
    matches.push({ start: index, end: index + needle.length })
    from = index + needle.length
  }
  return matches
}
