import type { Node as PMNode } from '@tiptap/pm/model'
import {
  absolutePositionToRelativePosition, relativePositionToAbsolutePosition,
  type ProsemirrorMapping,
} from '@tiptap/y-tiptap'
import { makeNonce } from '@colanwrite/shared/protocol'
import * as Y from 'yjs'

export const COMMENT_LIMIT = 1000
const QUOTE_LIMIT = 100

export interface CommentAnchor {
  start: Uint8Array
  end: Uint8Array
  quote: string
}

interface CommentMessage {
  author: string
  text: string
  at: number
}

export interface CommentThread extends CommentAnchor {
  id: string
  resolved: boolean
  messages: CommentMessage[]
}

export interface CommentRange { from: number; to: number }

/** 仅使用编辑器已有绑定，测试也能直接传入 initProseMirrorDoc 的映射。 */
export interface CommentBinding {
  type: Y.XmlFragment
  mapping: ProsemirrorMapping
  doc: PMNode
}

/** 起点跟随首字符，终点跟随末字符。紧贴两端插入的相邻文字不属于原评论。 */
export function captureAnchor(binding: CommentBinding, selection: CommentRange): CommentAnchor | null {
  const { doc, type, mapping } = binding
  if (!type.doc || selection.from < 0 || selection.to > doc.content.size || selection.from >= selection.to) return null
  let first: number | undefined
  let last = 0
  doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (!node.isText) return
    first ??= Math.max(pos, selection.from)
    last = Math.min(pos + node.nodeSize, selection.to)
  })
  if (first === undefined || first >= last) return null
  const quote = doc.textBetween(first, last, ' ').trim()
  if (!quote) return null
  try {
    const left = absolutePositionToRelativePosition(first, type, mapping)
    const right = absolutePositionToRelativePosition(last, type, mapping)
    const origin = Y.createAbsolutePositionFromRelativePosition(left, type.doc)
    if (!origin || !(origin.type instanceof Y.XmlText)) return null
    const start = Y.createRelativePositionFromTypeIndex(origin.type, origin.index, 0)
    const anchor = {
      start: Y.encodeRelativePosition(start),
      end: Y.encodeRelativePosition(right),
      quote: quote.length > QUOTE_LIMIT ? quote.slice(0, QUOTE_LIMIT - 1) + '…' : quote,
    }
    // 绑定刚重建时可能映射不全，避免错误地评论到其他段落。
    const range = resolveAnchor(binding, anchor)
    return range?.from === first && range.to === last ? anchor : null
  } catch {
    return null
  }
}

/** 锚点失效后只展示原始摘录，不按相同文字猜测位置。 */
export function resolveAnchor(binding: CommentBinding, anchor: CommentAnchor): CommentRange | null {
  const { type, mapping, doc } = binding
  if (!type.doc) return null
  try {
    const start = Y.decodeRelativePosition(anchor.start)
    const end = Y.decodeRelativePosition(anchor.end)
    if (!start.item || !end.item) return null
    const from = relativePositionToAbsolutePosition(type.doc, type, start, mapping)
    const to = relativePositionToAbsolutePosition(type.doc, type, end, mapping)
    if (from === null || to === null || from < 0 || from >= to || to > doc.content.size) return null
    if (!doc.textBetween(from, to).trim()) return null
    return { from, to }
  } catch {
    return null
  }
}

/** 独立根字段，评论不修改正文 schema。每条讨论用 Y.Array 合并并发回复。 */
export function commentStore(doc: Y.Doc) {
  return doc.getMap<Y.Map<unknown>>('inline-comments')
}

type CommentStore = ReturnType<typeof commentStore>

function isMessage(raw: unknown): raw is CommentMessage {
  if (!raw || typeof raw !== 'object') return false
  const { author, text, at } = raw as Partial<CommentMessage>
  return typeof author === 'string' && author.length <= 64 &&
    typeof text === 'string' && text.length <= COMMENT_LIMIT && !!text.trim() &&
    typeof at === 'number' && Number.isSafeInteger(at) && at > 0 && at <= 8.64e15
}

export function readThreads(store: CommentStore): CommentThread[] {
  const threads: CommentThread[] = []
  store.forEach((thread, id) => {
    if (!(thread instanceof Y.Map) || !/^[A-Z0-9]{12}$/.test(id)) return
    const start = thread.get('start')
    const end = thread.get('end')
    const quote = thread.get('quote')
    const entries = thread.get('messages')
    if (!(start instanceof Uint8Array) || start.length > 64 || !(end instanceof Uint8Array) || end.length > 64 ||
      typeof quote !== 'string' || !quote || quote.length > QUOTE_LIMIT || !(entries instanceof Y.Array)) return
    const messages = entries.toArray().filter(isMessage)
    if (!messages.length) return
    threads.push({ id, start, end, quote, messages, resolved: thread.get('resolved') === true })
  })
  return threads.sort((a, b) => b.messages[0]!.at - a.messages[0]!.at || a.id.localeCompare(b.id))
}

export type CommentAction =
  | { kind: 'create'; anchor: CommentAnchor; author: string; text: string }
  | { kind: 'reply'; id: string; author: string; text: string }
  | { kind: 'resolve'; id: string; resolved: boolean }

/** 写入集中校验。回复时重新读取讨论状态，避免对端已经解决后仍然追加。 */
export function writeComment(store: CommentStore, editable: boolean, action: CommentAction): string | null {
  if (!editable || !store.doc || store.doc.isDestroyed) return null
  if (action.kind === 'resolve') {
    const thread = store.get(action.id)
    if (!(thread instanceof Y.Map)) return null
    thread.set('resolved', action.resolved)
    return action.id
  }
  const message = { author: action.author.trim() || '匿名', text: action.text.trim(), at: Date.now() }
  if (!isMessage(message)) return null
  if (action.kind === 'reply') {
    const thread = store.get(action.id)
    if (!(thread instanceof Y.Map) || thread.get('resolved') === true) return null
    const messages = thread.get('messages')
    if (!(messages instanceof Y.Array)) return null
    messages.push([message])
    return action.id
  }
  const id = makeNonce()
  const thread = new Y.Map<unknown>()
  thread.set('quote', action.anchor.quote)
  thread.set('start', action.anchor.start)
  thread.set('end', action.anchor.end)
  thread.set('resolved', false)
  const messages = new Y.Array<CommentMessage>()
  messages.push([message])
  thread.set('messages', messages)
  store.set(id, thread)
  return id
}
