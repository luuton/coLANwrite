import { useCallback, useEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/react'
import {
  buildAnchorHash,
  findAnchorIndex,
  occurrenceOf,
  parseAnchorHash,
  type OutlineItem,
} from './outline.ts'

interface OutlinePanelProps {
  editor: Editor | null
  /** 文档是否已同步：新页面带锚点打开时，要等内容到位再滚动 */
  synced: boolean
}

const MAX_LEVEL = 3
const FLASH_MS = 1200

/** 从当前编辑器状态抽标题，带 ProseMirror 位置 */
function collect(editor: Editor): OutlineItem[] {
  const items: OutlineItem[] = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return
    const level = typeof node.attrs['level'] === 'number' ? node.attrs['level'] : 1
    if (level > MAX_LEVEL) return
    items.push({ level, text: node.textContent.trim(), pos })
  })
  return items
}

function sameOutline(a: OutlineItem[], b: OutlineItem[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (!x || !y) return false
    if (x.level !== y.level || x.text !== y.text || x.pos !== y.pos) return false
  }
  return true
}

/**
 * 复制文本。
 *
 * 先用异步剪贴板 API；未信任证书的 https（非安全上下文）下 navigator.clipboard 不可用，
 * 退化为隐藏 textarea + execCommand，这条路在非安全上下文仍然有效。
 */
async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 授权被拒或非安全上下文，继续尝试旧接口
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

/**
 * 大纲导航。
 *
 * 只读操作：观察者与回放态都能用。点击只滚动 + 定位光标，不改内容。
 * 标题列表靠订阅编辑器事务刷新，150 ms 防抖——协作时远端每敲一个字
 * 都会触发一次 update，不能每次都重算。
 */
export function OutlinePanel({ editor, synced }: OutlinePanelProps) {
  const [items, setItems] = useState<OutlineItem[]>([])
  const [flash, setFlash] = useState(-1)
  const [note, setNote] = useState<string | null>(null)
  const anchorState = useRef<{ hash: string; done: boolean; tries: number }>({ hash: '', done: false, tries: 0 })
  const timers = useRef<number[]>([])
  const [retryTick, setRetryTick] = useState(0)

  useEffect(() => {
    if (!editor || editor.isDestroyed) {
      setItems([])
      return
    }
    let timer = 0
    const refresh = (): void => {
      const next = collect(editor)
      setItems((prev) => (sameOutline(prev, next) ? prev : next))
    }
    refresh()
    const onUpdate = (): void => {
      window.clearTimeout(timer)
      timer = window.setTimeout(refresh, 150)
    }
    editor.on('update', onUpdate)
    return () => {
      window.clearTimeout(timer)
      editor.off('update', onUpdate)
    }
  }, [editor])

  const jumpTo = useCallback((item: OutlineItem, index: number): void => {
    if (!editor || editor.isDestroyed) return

    // 先定位光标：点大纲的意图就是「跳过去继续写」，可写态下顺带聚焦；
    // 只读态只设置选择，避免抢走别人正在输入时的焦点。
    const maxPos = editor.state.doc.content.size
    const pos = Math.min(item.pos + 1, maxPos)
    if (editor.isEditable) {
      editor.chain().focus().setTextSelection(pos).run()
    } else {
      try {
        editor.commands.setTextSelection(pos)
      } catch {
        // 空标题等极端结构下位置可能非法，忽略即可，滚动仍然生效
      }
    }

    const node = editor.view.nodeDOM(item.pos)
    const element = node instanceof HTMLElement ? node : null
    element?.scrollIntoView({ block: 'start', behavior: 'smooth' })

    setFlash(index)
    window.setTimeout(() => setFlash((cur) => (cur === index ? -1 : cur)), FLASH_MS)
  }, [editor])

  // 带锚点打开：内容是一批批同步进来的，滚动太早会停在错误位置（标题随后被后面的段落下推）。
  // 因此跳完要复查一次：没对齐就重试，对齐才锁定，上限 5 次防止死循环。
  useEffect(() => {
    if (!editor || editor.isDestroyed || !synced) return
    const anchor = parseAnchorHash(location.hash)
    if (!anchor) return

    if (anchorState.current.hash !== location.hash) {
      anchorState.current = { hash: location.hash, done: false, tries: 0 }
    }
    if (anchorState.current.done || anchorState.current.tries >= 5) return

    const index = findAnchorIndex(items, anchor)
    const item = index >= 0 ? items[index] : undefined
    if (!item) return

    const jumpTimer = window.setTimeout(() => {
      jumpTo(item, index)
      anchorState.current.tries += 1

      // 复查：仍然对齐说明内容已经稳定，锁定；否则触发下一轮
      const verifyTimer = window.setTimeout(() => {
        const element = editor.view.nodeDOM(item.pos)
        const scroller = editor.view.dom.parentElement?.closest('.editor-scroll')
        if (element instanceof HTMLElement && scroller instanceof HTMLElement) {
          const delta = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top
          if (Math.abs(delta) <= 48) {
            anchorState.current.done = true
            return
          }
        }
        setRetryTick((n) => n + 1)
      }, 1000)
      timers.current.push(verifyTimer)
    }, 350)
    timers.current.push(jumpTimer)

    return () => {
      for (const timer of timers.current) window.clearTimeout(timer)
      timers.current = []
    }
  }, [editor, synced, items, jumpTo, retryTick])

  const copyLink = async (item: OutlineItem, index: number): Promise<void> => {
    const url = new URL(location.href)
    url.hash = buildAnchorHash(item.text, occurrenceOf(items, index))
    const href = url.toString()
    const ok = await copyText(href)
    setNote(ok ? `已复制章节链接：${href}` : `复制失败，请手动复制：${href}`)
  }

  return (
    <section className="outline-panel" aria-label="大纲导航">
      <header className="panel-header">
        <h2>大纲</h2>
        <span className="outline-count">{items.length > 0 ? `${items.length} 节` : ''}</span>
      </header>

      {items.length === 0 ? (
        <p className="outline-empty">本文档还没有标题（H1–H3）。</p>
      ) : (
        <ul className="outline-list">
          {items.map((item, index) => (
            <li key={`${item.pos}-${item.text}`} className={`outline-item is-l${item.level}${flash === index ? ' is-target' : ''}`}>
              <button
                type="button"
                className="outline-jump"
                // 鼠标点击后用 blur 收掉焦点框；键盘操作（detail === 0）保留焦点
                onClick={(e) => { if (e.detail > 0) e.currentTarget.blur(); jumpTo(item, index) }}
                title={`跳到「${item.text || '空标题'}」`}
              >
                <span className="outline-text">{item.text || '（空标题）'}</span>
              </button>
              <button
                type="button"
                className="outline-anchor"
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur()
                  void copyLink(item, index)
                }}
                title="复制该章节的直达链接"
                aria-label={`复制「${item.text || '空标题'}」的链接`}
              >
                #
              </button>
            </li>
          ))}
        </ul>
      )}

      {note && <p className="outline-note" role="status">{note}</p>}
    </section>
  )
}
