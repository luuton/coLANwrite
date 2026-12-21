import { ToolGlyph } from './WorkspaceIcon.tsx'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Editor } from '@tiptap/react'
import {
  clampSlashSelection,
  filterSlashItems,
  findSlashTrigger,
  moveSlashSelection,
  placeSlashMenu,
  type SlashItem,
  type SlashRange,
} from './slashMenu.ts'

interface SlashMenuProps {
  editor: Editor | null
  editable: boolean
}

interface OpenSlashMenu {
  trigger: SlashRange
  items: SlashItem[]
  activeIndex: number
  left: number
  top: number
}

const MENU_WIDTH = 240
const ITEM_HEIGHT = 32
const MENU_PADDING = 10
const EMPTY_HEIGHT = 44

function estimatedMenuHeight(items: SlashItem[]): number {
  return items.length === 0 ? EMPTY_HEIGHT : items.length * ITEM_HEIGHT + MENU_PADDING
}

/** editor 重建期间旧实例可能已关闭视图，取不到 DOM 时跳过本次绑定。 */
function editorDom(editor: Editor): HTMLElement | null {
  if (editor.isDestroyed) return null
  try {
    return editor.view.dom
  } catch {
    return null
  }
}

/** 用编辑器视图坐标定位光标；位置失效时回退到编辑器容器。 */
function anchorAt(editor: Editor, pos: number): { left: number; top: number; bottom: number } {
  try {
    const coords = editor.view.coordsAtPos(pos)
    if (Number.isFinite(coords.left) && Number.isFinite(coords.top) && Number.isFinite(coords.bottom)) {
      return { left: coords.left, top: coords.top, bottom: coords.bottom }
    }
  } catch {
    // 并发编辑可能让旧位置失效，走下面的容器兜底
  }
  const rect = editor.view.dom.getBoundingClientRect()
  return { left: rect.left + 8, top: rect.top + 8, bottom: rect.top + 28 }
}

/**
 * 删除 `/...` 触发文本后执行命令，全部在一条 TipTap chain 里完成，
 * 因此产生单个正常的 ProseMirror / Yjs 事务（可撤销、可同步）。
 */
function runSlashItem(editor: Editor, item: SlashItem, range: SlashRange): boolean {
  if (editor.isDestroyed || !editor.isEditable) return false
  const chain = editor.chain().focus().deleteRange({ from: range.from, to: range.to })
  switch (item.id) {
    case 'heading1': return chain.setHeading({ level: 1 }).run()
    case 'heading2': return chain.setHeading({ level: 2 }).run()
    case 'heading3': return chain.setHeading({ level: 3 }).run()
    case 'bulletList': return chain.toggleBulletList().run()
    case 'orderedList': return chain.toggleOrderedList().run()
    case 'taskList': return chain.toggleTaskList().run()
    case 'blockquote': return chain.toggleBlockquote().run()
    case 'codeBlock': return chain.toggleCodeBlock().run()
    case 'horizontalRule': return chain.setHorizontalRule().run()
    case 'table': return chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
    default: return false
  }
}

/**
 * 斜杠命令菜单。
 *
 * 交互口径：
 * - 仅在可编辑状态、文本块块首（允许前导空白）输入 `/` 时弹出；代码块不触发；
 * - 继续输入过滤，上下键循环选择，Enter 执行，Esc 关闭并取消（保留 `/...` 文本，
 *   同一触发在内容/选区变化前不再自动弹出）；
 * - 菜单通过 portal 以固定定位渲染，点击/滚动/失焦/缩放/选区离开触发范围时关闭。
 */
export function SlashMenu({ editor, editable }: SlashMenuProps) {
  const [menu, setMenu] = useState<OpenSlashMenu | null>(null)
  const baseId = useId()
  const listboxId = `${baseId}-listbox`
  const optionId = useCallback((item: SlashItem): string => `${baseId}-option-${item.id}`, [baseId])
  const activeItem = menu && menu.items.length > 0
    ? menu.items[clampSlashSelection(menu.activeIndex, menu.items.length)]
    : undefined
  const activeOptionId = activeItem ? optionId(activeItem) : undefined
  const menuElRef = useRef<HTMLDivElement | null>(null)
  const dismissedRef = useRef<{ from: number; query: string } | null>(null)
  const queryRef = useRef<string | null>(null)

  const dismiss = useCallback((rememberTrigger = true): void => {
    if (rememberTrigger && editor && !editor.isDestroyed) {
      const current = findSlashTrigger(editor.state)
      dismissedRef.current = current ? { from: current.from, query: current.query } : null
    } else if (!rememberTrigger) {
      dismissedRef.current = null
    }
    setMenu(null)
  }, [editor])

  const applyItem = useCallback((item: SlashItem): void => {
    if (!editor || editor.isDestroyed || !editable || !editor.isEditable) {
      setMenu(null)
      return
    }
    // 用当前状态重新定位触发，避免远端编辑后沿用过期位置
    const trigger = findSlashTrigger(editor.state)
    setMenu(null)
    if (!trigger) return
    runSlashItem(editor, item, trigger)
  }, [editor, editable])

  // 每次事务 / 选区变化后重算触发与过滤结果
  useEffect(() => {
    if (!editor || !editable || editor.isDestroyed) {
      dismissedRef.current = null
      queryRef.current = null
      setMenu(null)
      return
    }
    const sync = (): void => {
      if (editor.isDestroyed) return
      if (!editable || !editor.isEditable || editor.view.composing) {
        setMenu(null)
        return
      }
      const trigger = findSlashTrigger(editor.state)
      if (!trigger) {
        dismissedRef.current = null
        queryRef.current = null
        setMenu(null)
        return
      }
      if (dismissedRef.current && dismissedRef.current.from === trigger.from && dismissedRef.current.query === trigger.query) {
        setMenu(null)
        return
      }
      dismissedRef.current = null
      const items = filterSlashItems(trigger.query)
      const queryChanged = queryRef.current !== trigger.query
      queryRef.current = trigger.query
      const anchor = anchorAt(editor, trigger.from)
      const viewport = { width: window.innerWidth || 1024, height: window.innerHeight || 768 }
      const placed = placeSlashMenu(anchor, viewport, {
        width: MENU_WIDTH,
        height: estimatedMenuHeight(items),
      })
      setMenu((prev) => {
        const keep = prev && !queryChanged && prev.trigger.from === trigger.from
          ? prev.activeIndex
          : 0
        return {
          trigger,
          items,
          activeIndex: clampSlashSelection(keep, items.length),
          left: placed.left,
          top: placed.top,
        }
      })
    }
    const dom = editorDom(editor)
    if (!dom) return
    editor.on('transaction', sync)
    // IME 组合输入期间不触发；组合结束后再同步一次
    const onCompositionEnd = (): void => {
      window.setTimeout(sync, 0)
    }
    dom.addEventListener('compositionend', onCompositionEnd)
    return () => {
      editor.off('transaction', sync)
      dom.removeEventListener('compositionend', onCompositionEnd)
    }
  }, [editor, editable])

  // 键盘：窗口捕获阶段先于 ProseMirror / IME 处理
  useEffect(() => {
    if (!editor || !menu) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return
      const dom = editorDom(editor)
      if (!dom) return
      const target = event.target
      const inEditor = target instanceof Node && dom.contains(target)
      const inMenu = target instanceof Node && !!menuElRef.current?.contains(target)
      if (!inEditor && !inMenu) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        dismiss()
        return
      }
      if (menu.items.length === 0) return
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setMenu((prev) => prev ? {
          ...prev,
          activeIndex: moveSlashSelection(prev.activeIndex, prev.items.length, delta),
        } : prev)
        return
      }
      if (event.key === 'Enter') {
        event.preventDefault()
        event.stopPropagation()
        const index = clampSlashSelection(menu.activeIndex, menu.items.length)
        const item = menu.items[index]
        if (item) applyItem(item)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [editor, menu, applyItem, dismiss])

  // 外部点击 / 滚动 / 窗口缩放 / 失焦时关闭
  useEffect(() => {
    if (!editor || !menu) return
    const dom = editorDom(editor)
    if (!dom) return
    const onPointerDown = (event: MouseEvent): void => {
      if (event.target instanceof Node && menuElRef.current?.contains(event.target)) return
      dismiss(false)
    }
    const onScroll = (event: Event): void => {
      // 菜单自身滚动列表不算外部滚动
      if (event.target instanceof Node && menuElRef.current?.contains(event.target)) return
      dismiss(false)
    }
    const onResize = (): void => dismiss(false)
    const onWindowBlur = (): void => dismiss(false)
    const onEditorBlur = (): void => dismiss(false)
    window.addEventListener('mousedown', onPointerDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    window.addEventListener('blur', onWindowBlur)
    dom.addEventListener('blur', onEditorBlur)
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('blur', onWindowBlur)
      dom.removeEventListener('blur', onEditorBlur)
    }
  }, [editor, menu, dismiss])

  // 键盘切换选中项时让其滚入菜单可视区
  useEffect(() => {
    if (!menu) return
    menuElRef.current
      ?.querySelector<HTMLElement>('.slash-menu-item.is-active')
      ?.scrollIntoView({ block: 'nearest' })
  }, [menu])

  // 把 listbox 与当前选中项关联到编辑器，方便辅助技术读出菜单状态
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const dom = editorDom(editor)
    if (!dom) return
    if (!menu) {
      dom.removeAttribute('aria-controls')
      dom.removeAttribute('aria-activedescendant')
      return
    }
    dom.setAttribute('aria-controls', listboxId)
    if (activeOptionId) dom.setAttribute('aria-activedescendant', activeOptionId)
    else dom.removeAttribute('aria-activedescendant')
    return () => {
      if (editor.isDestroyed) return
      dom.removeAttribute('aria-controls')
      dom.removeAttribute('aria-activedescendant')
    }
  }, [editor, menu, listboxId, activeOptionId])

  if (!menu || !editor || !editable) return null

  const activeIndex = clampSlashSelection(menu.activeIndex, menu.items.length)
  const setActive = (index: number): void => {
    setMenu((prev) => prev && prev.activeIndex !== index ? { ...prev, activeIndex: index } : prev)
  }

  return createPortal(
    <div
      ref={menuElRef}
      id={listboxId}
      className="slash-menu"
      role="listbox"
      aria-label="插入命令"
      aria-activedescendant={activeOptionId}
      style={{ left: menu.left, top: menu.top }}
      // 保持编辑器焦点与选区，菜单项点击后仍会在原光标处执行命令
      onMouseDown={(event) => event.preventDefault()}
    >
      {menu.items.length === 0 ? (
        <div className="slash-menu-empty" role="status">没有匹配的命令</div>
      ) : menu.items.map((item, index) => (
        <button
          key={item.id}
          id={optionId(item)}
          type="button"
          role="option"
          aria-selected={index === activeIndex}
          className={index === activeIndex ? 'slash-menu-item is-active' : 'slash-menu-item'}
          onMouseEnter={() => setActive(index)}
          onClick={() => applyItem(item)}
        >
          <span className="slash-menu-icon" aria-hidden="true"><ToolGlyph label={item.icon} size={15} /></span>
          <span className="slash-menu-label">{item.label}</span>
          {item.detail && <span className="slash-menu-detail">{item.detail}</span>}
        </button>
      ))}
    </div>,
    document.body,
  )
}
