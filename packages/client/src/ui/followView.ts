import * as Y from 'yjs'
import type { Awareness } from 'y-protocols/awareness'
import type { Editor } from '@tiptap/react'
import {
  relativePositionToAbsolutePosition,
  ySyncPluginKey,
  type CursorAwarenessSelection,
  type CursorAwarenessState,
} from '@tiptap/y-tiptap'

/**
 * 跟随视角的纯逻辑：从远端 awareness 里读出对方的光标/选区，并换算成本地编辑器位置。
 *
 * TipTap v3 的 yCursorPlugin 在编辑器聚焦时写 `cursor`，失焦时把 `cursor` 置空，
 * 但会把最后一次选区保留在 `lastSelection[根字段名]`（带 focused:false）。
 * 因此跟随应优先用 `cursor`，没有时退回 `lastSelection`，否则对端刚点开侧栏
 * 或暂停输入时视口就会丢失目标。
 */
export interface PeerCursorSnapshot {
  anchor: unknown
  head: unknown
  focused: boolean
}

export interface FollowRange {
  /** 已换算并裁剪到本地文档范围内的锚点/头部位置 */
  anchor: number
  head: number
  /** 滚动目标区间 [from, to]，光标折叠时 from === to */
  from: number
  to: number
  /** 对端编辑器当前是否聚焦（仅用于展示，不阻止跟随） */
  focused: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCursorSelection(value: unknown): value is CursorAwarenessSelection {
  if (!isPlainObject(value)) return false
  return isPlainObject(value['anchor']) && isPlainObject(value['head'])
}

/**
 * 读取某个 awareness 状态里可供跟随的选区。
 *
 * `rootKey` 为本机 Y.Doc 根字段名（TipTap Collaboration 默认是 `default`），
 * 仅用于匹配 `lastSelection`；`cursor` 本身不依赖字段名。
 */
export function readPeerCursor(
  state: unknown,
  rootKey?: string | null
): PeerCursorSnapshot | null {
  if (!isPlainObject(state)) return null
  const aware = state as CursorAwarenessState
  if (isCursorSelection(aware.cursor)) {
    return { anchor: aware.cursor.anchor, head: aware.cursor.head, focused: true }
  }
  if (!rootKey) return null
  const last = aware.lastSelection
  if (!isPlainObject(last) || !Object.hasOwn(last, rootKey)) return null
  const entry = last[rootKey]
  if (!isCursorSelection(entry)) return null
  return {
    anchor: entry.anchor,
    head: entry.head,
    focused: entry.focused === true,
  }
}

/**
 * 把已换算出的 ProseMirror 位置裁剪到 `[0, docSize - 1]`，与 yCursorPlugin 的
 * 光标渲染范围保持一致（文档末尾光标位于 docSize - 1）。
 */
export function clampFollowPositions(
  anchor: number,
  head: number,
  docSize: number
): { anchor: number; head: number; from: number; to: number } | null {
  if (!Number.isFinite(anchor) || !Number.isFinite(head) || !Number.isFinite(docSize)) {
    return null
  }
  const max = Math.max(Math.trunc(docSize) - 1, 0)
  const a = Math.min(Math.max(Math.trunc(anchor), 0), max)
  const h = Math.min(Math.max(Math.trunc(head), 0), max)
  return { anchor: a, head: h, from: Math.min(a, h), to: Math.max(a, h) }
}

/**
 * 解析指定协作者的选区在当前编辑器中的位置。
 *
 * 相对位置来自远端 awareness，必须先校验并整段 try/catch：畸形数据、
 * 对端刚离开、文档结构变化后无法映射，都应安静地返回 null（本次不滚动）。
 * 历史快照回放期间不跟随，避免把视图滚到快照之外的位置。
 */
export function resolveFollowRange(
  editor: Editor,
  awareness: Awareness,
  peerClientId: number
): FollowRange | null {
  if (editor.isDestroyed) return null
  const state = awareness.getStates().get(peerClientId)
  if (!state) return null
  const sync = ySyncPluginKey.getState(editor.state)
  if (!sync || !sync.binding) return null
  if (sync.snapshot != null || sync.prevSnapshot != null) return null

  // 只有根片段有可供服务端寻址的字段名，与 yCursorPlugin 的判定一致。
  const rootKey = sync.type._item === null ? Y.findRootTypeKey(sync.type) : null
  const cursor = readPeerCursor(state, rootKey)
  if (!cursor) return null

  try {
    const anchor = relativePositionToAbsolutePosition(
      sync.doc,
      sync.type,
      Y.createRelativePositionFromJSON(cursor.anchor as Parameters<typeof Y.createRelativePositionFromJSON>[0]),
      sync.binding.mapping
    )
    const head = relativePositionToAbsolutePosition(
      sync.doc,
      sync.type,
      Y.createRelativePositionFromJSON(cursor.head as Parameters<typeof Y.createRelativePositionFromJSON>[0]),
      sync.binding.mapping
    )
    if (anchor === null || head === null) return null
    const clamped = clampFollowPositions(anchor, head, editor.state.doc.content.size)
    if (!clamped) return null
    return { ...clamped, focused: cursor.focused }
  } catch {
    return null
  }
}
