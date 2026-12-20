import { WorkspaceIcon } from '../ui/WorkspaceIcon.tsx'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { Editor } from '@tiptap/react'
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { ySyncPluginKey } from '@tiptap/y-tiptap'
import type { Doc } from 'yjs'
import { scrollRangeIntoView } from '../ui/findScroll.ts'
import {
  COMMENT_LIMIT, captureAnchor, commentStore, readThreads, resolveAnchor, writeComment,
  type CommentAnchor, type CommentBinding, type CommentThread,
} from './inlineComments.ts'
import './inlineComments.css'

const key = new PluginKey<DecorationSet>('inlineComments')

/** 只在视图中画标记，避免额外的正文格式、撤销步骤或导出内容。 */
function commentHighlights() {
  return new Plugin<DecorationSet>({
    key,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, prev) {
        const decorations = tr.getMeta(key) as DecorationSet | undefined
        return decorations ?? (tr.docChanged ? prev.map(tr.mapping, tr.doc) : prev)
      },
    },
    props: { decorations: state => key.getState(state) },
  })
}

function getBinding(editor: Editor, doc: Doc): CommentBinding | null {
  if (editor.isDestroyed || doc.isDestroyed) return null
  const sync = ySyncPluginKey.getState(editor.state)
  if (!sync?.binding || sync.doc !== doc || sync.snapshot || sync.prevSnapshot) return null
  return { type: sync.type, mapping: sync.binding.mapping, doc: editor.state.doc }
}

interface CommentPanelProps {
  editor: Editor
  doc: Doc
  author: string
  editable: boolean
  onLocate?: () => void
}

type Draft = { kind: 'create'; anchor: CommentAnchor } | { kind: 'reply'; id: string }
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
})

export function CommentPanel({ editor, doc, author, editable, onLocate }: CommentPanelProps) {
  const store = useMemo(() => commentStore(doc), [doc])
  const [threads, setThreads] = useState(() => readThreads(store))
  const [open, setOpen] = useState(false)
  const [showResolved, setShowResolved] = useState(false)
  const [active, setActive] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  const panel = useRef<HTMLElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const unresolved = threads.filter(thread => !thread.resolved).length

  useEffect(() => {
    const update = () => setThreads(readThreads(store))
    store.observeDeep(update)
    update()
    return () => store.unobserveDeep(update)
  }, [store])

  // 等 Yjs 绑定完成当前事务后再换算相对位置。只有正文变更才重算高亮。
  const enabled = !!threads.length || open
  useEffect(() => {
    if (editor.isDestroyed || !enabled) return
    let frame = 0
    const invalidate = ({ transaction }: { transaction: Transaction }) => {
      if (!transaction.docChanged || frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        setRevision(value => value + 1)
      })
    }
    const clicked = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !editor.state.selection.empty) return
      const id = event.target.closest<HTMLElement>('[data-comment-id]')?.dataset.commentId
      if (!id) return
      setOpen(true)
      setActive(id)
      requestAnimationFrame(() => {
        const item = panel.current?.querySelector<HTMLElement>('.inline-comment-thread.is-active')
        item?.scrollIntoView({ block: 'nearest' })
      })
    }
    const dom = editor.view.dom
    editor.registerPlugin(commentHighlights())
    editor.on('transaction', invalidate)
    dom.addEventListener('click', clicked)
    return () => {
      cancelAnimationFrame(frame)
      dom.removeEventListener('click', clicked)
      editor.off('transaction', invalidate)
      if (!editor.isDestroyed) editor.unregisterPlugin(key)
    }
  }, [editor, enabled])

  const located = useMemo(() => {
    const binding = getBinding(editor, doc)
    return threads.map(thread => ({ thread, range: binding && resolveAnchor(binding, thread) }))
  }, [threads, doc, editor, revision])

  useEffect(() => {
    if (!enabled || editor.isDestroyed) return
    const marks: Decoration[] = []
    for (const { range, thread } of located) {
      if (!range || thread.resolved || range.to > editor.state.doc.content.size) continue
      marks.push(Decoration.inline(range.from, range.to, {
        class: 'inline-comment-mark' + (thread.id === active && open ? ' is-active' : ''),
        'data-comment-id': thread.id,
        title: '查看评论',
      }))
    }
    const set = DecorationSet.create(editor.state.doc, marks)
    editor.view.dispatch(editor.state.tr.setMeta(key, set).setMeta('addToHistory', false))
  }, [editor, enabled, active, open, located])

  // 一旦填入草稿就锁定相对位置，远端改文、焦点和光标移动都不会把它附到另一段。
  useEffect(() => {
    if (!open || !editable || editor.isDestroyed || text || draft?.kind === 'reply') return
    const select = () => {
      const binding = getBinding(editor, doc)
      const anchor = binding && captureAnchor(binding, editor.state.selection)
      setDraft(anchor ? { kind: 'create', anchor } : null)
      setError('')
      if (anchor) {
        setActive(null)
        if (panel.current) panel.current.scrollTop = 0
      }
    }
    select()
    editor.on('selectionUpdate', select)
    return () => { editor.off('selectionUpdate', select) }
  }, [editor, doc, open, editable, text, draft?.kind === 'reply'])

  const locate = (thread: CommentThread) => {
    const binding = getBinding(editor, doc)
    const range = binding && resolveAnchor(binding, thread)
    if (!range) return
    onLocate?.()
    setActive(thread.id)
    scrollRangeIntoView(editor, range.from, range.to)
  }
  const clear = () => {
    setDraft(null)
    setText('')
    setError('')
  }
  const canWrite = () => editable && !editor.isDestroyed && editor.isEditable && !!getBinding(editor, doc)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!draft || !canWrite()) return
    const binding = getBinding(editor, doc)
    if (draft.kind === 'create' && (!binding || !resolveAnchor(binding, draft.anchor))) {
      setError('选中的原文已删除，请复制草稿后重新选择文字。')
      return
    }
    const id = writeComment(store, true, { ...draft, author, text })
    if (!id) {
      setError('讨论已关闭或内容无效，请检查后重试。')
      return
    }
    clear()
    setActive(id)
  }
  const replying = draft?.kind === 'reply'
  const replyTo = replying && threads.find(thread => thread.id === draft.id)

  return (
    <>
      <button type="button" className="editor-find-open inline-comment-toggle" aria-label="评论"
        title="选中文字后发表评论，或查看讨论" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        <WorkspaceIcon name="comment" size={15} /> 评论{unresolved > 0 && <span>{unresolved}</span>}
      </button>
      {open && (
        <section ref={panel} className="inline-comments-panel" aria-label="行内评论">
          <div className="inline-comment-heading">
            <strong>评论 · {unresolved} 条待处理</strong>
            <label>
              <input type="checkbox" checked={showResolved} onChange={e => setShowResolved(e.target.checked)} />
              显示已解决
            </label>
            <button type="button" onClick={() => setOpen(false)} aria-label="关闭评论">收起</button>
          </div>
          {editable && draft ? (
            <form className="inline-comment-composer" onSubmit={submit}>
              <div className="inline-comment-quote">
                {draft.kind === 'create' ? draft.anchor.quote : (replyTo && '回复 · ' + replyTo.quote)}
              </div>
              <textarea ref={input} rows={2} maxLength={COMMENT_LIMIT} value={text}
                aria-label={replying ? '回复内容' : '评论内容'} placeholder={replying ? '写下回复…' : '写下评论…'}
                onChange={event => setText(event.target.value)} />
              {error && <span role="alert">{error}</span>}
              <div className="inline-comment-actions">
                <span>{text.length} / {COMMENT_LIMIT}</span>
                <button type="button" onClick={clear}>取消</button>
                <button type="submit" className="inline-comment-send" disabled={!text.trim()}>
                  {replying ? '发送回复' : '发表评论'}
                </button>
              </div>
            </form>
          ) : (
            <p>{editable ? '选中正文里的文字即可发表评论。' : '只读模式下可以查看评论和定位原文。'}</p>
          )}
          {located.map(({ thread, range }) => {
            if (thread.resolved && !showResolved) return null
            return (
              <article key={thread.id} className={'inline-comment-thread' + (active === thread.id ? ' is-active' : '')}>
                <div className="inline-comment-quote">{thread.quote}</div>
                {thread.messages.map((message, index) => (
                  <div className="inline-comment-message" key={index}>
                    <strong>{message.author}</strong>
                    <time>{timestamp.format(message.at)}</time>
                    <p>{message.text}</p>
                  </div>
                ))}
                <div className="inline-comment-actions">
                  {thread.resolved && <span>已解决</span>}
                  {range
                    ? <button type="button" onClick={() => locate(thread)}>定位原文</button>
                    : <span>原文已删除或无法定位</span>}
                  {editable && !thread.resolved && (
                    <button type="button" disabled={!!text} onClick={() => {
                      setDraft({ kind: 'reply', id: thread.id })
                      setActive(thread.id)
                      setError('')
                      if (panel.current) panel.current.scrollTop = 0
                      requestAnimationFrame(() => input.current?.focus())
                    }}>回复</button>
                  )}
                  {editable && (
                    <button type="button" onClick={() => {
                      if (!canWrite()) return
                      writeComment(store, true, { kind: 'resolve', id: thread.id, resolved: !thread.resolved })
                    }}>{thread.resolved ? '重新打开' : '解决'}</button>
                  )}
                </div>
              </article>
            )
          })}
        </section>
      )}
    </>
  )
}
