import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { Editor } from '@tiptap/react'
import type { MatchRange } from './findSearch.ts'

/**
 * 查找命中的高亮插件。
 *
 * 只在查找条打开期间由 FindBar 动态注册、关闭即注销，平时零开销。
 * 装饰（Decoration）属于视图层：不写 Y.Doc、不同步，对端看不到。
 */
export const FIND_PLUGIN_KEY = new PluginKey<DecorationSet>('colanwriteFind')

interface FindMeta {
  matches: MatchRange[]
  current: number
}

function buildDecorations(doc: PMNode, matches: MatchRange[], current: number): DecorationSet {
  const valid = matches.filter((m) => m.from >= 0 && m.to > m.from && m.to <= doc.content.size)
  if (valid.length === 0) return DecorationSet.empty
  // 命中下标以「传入 matches 的顺序」为准；越界位置直接丢弃，避免过期位置抛错
  const decorations: Decoration[] = []
  for (const [index, match] of matches.entries()) {
    if (!valid.includes(match)) continue
    decorations.push(Decoration.inline(match.from, match.to, {
      class: index === current ? 'find-match is-current' : 'find-match',
    }))
  }
  return DecorationSet.create(doc, decorations)
}

export function createFindPlugin(): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: FIND_PLUGIN_KEY,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, value) {
        const meta = tr.getMeta(FIND_PLUGIN_KEY) as FindMeta | undefined
        if (meta) return buildDecorations(tr.doc, meta.matches, meta.current)
        // 文档变化但未带元数据（例如远端编辑）时，尽量把已有高亮映射到新位置；
        // FindBar 的事务监听会紧接着重算并覆盖成精确结果。
        if (tr.docChanged) return value.map(tr.mapping, tr.doc)
        return value
      },
    },
    props: {
      decorations(state) {
        return FIND_PLUGIN_KEY.getState(state) ?? null
      },
    },
  })
}

/** 把命中与当前项写进插件状态（会立刻触发一次重绘） */
export function setFindDecorations(editor: Editor, matches: MatchRange[], current: number): void {
  if (editor.isDestroyed) return
  editor.view.dispatch(
    editor.state.tr.setMeta(FIND_PLUGIN_KEY, { matches, current } satisfies FindMeta),
  )
}
