import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { Transaction } from '@tiptap/pm/state'
import type { Editor } from '@tiptap/react'
import { collectMatches, type MatchRange } from './findSearch.ts'
import { createFindPlugin, FIND_PLUGIN_KEY, setFindDecorations } from './findHighlight.ts'
import { scrollRangeIntoView } from './findScroll.ts'

interface FindBarProps {
  editor: Editor
  /** 当前是否可编辑（只读观察者 / 回放时只能查找，不能替换） */
  editable: boolean
  onClose: () => void
}

/** 替换事务的标记：让文档变化监听跳过自身，避免替换流程与监听重复收尾 */
const FIND_SKIP_META = 'colanwriteFindSkip'

/**
 * 查找替换条。
 *
 * 交互口径（方案确认）：
 * - 跳转（下一个/上一个/输入查询）直接把编辑器选区放到命中处并滚动到可见；
 * - 高亮是本地 Decoration，不进文档；替换只针对当前这一处、走普通事务，可撤销；
 * - 不做“全部替换”、不做正则、不跨块匹配；
 * - 只读/回放状态：可查可跳，替换禁用。
 */
export function FindBar({ editor, editable, onClose }: FindBarProps) {
  const initialQuery = useMemo(() => {
    const { from, to } = editor.state.selection
    if (from === to) return ''
    return editor.state.doc.textBetween(from, to, '', '')
  }, [editor])

  const [query, setQuery] = useState(initialQuery)
  const [replacement, setReplacement] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [matches, setMatches] = useState<MatchRange[]>([])
  const [current, setCurrent] = useState(0)

  const queryRef = useRef(query)
  const caseRef = useRef(caseSensitive)
  const currentRef = useRef(0)
  const matchesRef = useRef<MatchRange[]>([])
  const inputRef = useRef<HTMLInputElement>(null)

  /** 同步更新匹配结果、React 状态与高亮装饰 */
  const commit = useCallback((found: MatchRange[], index: number): void => {
    const safeIndex = found.length > 0 ? ((index % found.length) + found.length) % found.length : 0
    matchesRef.current = found
    currentRef.current = safeIndex
    setMatches(found)
    setCurrent(safeIndex)
    setFindDecorations(editor, queryRef.current ? found : [], safeIndex)
  }, [editor])

  const selectMatch = useCallback((match: MatchRange | undefined): void => {
    if (!match || editor.isDestroyed) return
    // 只设置选区，不 focus：焦点留在查找框里，用户可继续输入。
    // 滚动不能依赖 tr.scrollIntoView()：编辑器没焦点时 prosemirror-view 会跳过
    // （scrollToSelection 要求 domSel.active），所以自己按坐标滚。
    editor.chain().setTextSelection({ from: match.from, to: match.to }).run()
    scrollRangeIntoView(editor, match.from, match.to)
  }, [editor])

  const search = useCallback((index: number, select: boolean): MatchRange[] => {
    const found = collectMatches(editor.state.doc, queryRef.current, caseRef.current)
    const safeIndex = found.length > 0 ? ((index % found.length) + found.length) % found.length : 0
    commit(found, safeIndex)
    if (select && found.length > 0) selectMatch(found[safeIndex])
    return found
  }, [commit, editor, selectMatch])

  // 1) 挂载时注册装饰插件，卸载时注销（插件只在这段时间存在）
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    editor.registerPlugin(createFindPlugin())
    return () => {
      if (!editor.isDestroyed) editor.unregisterPlugin(FIND_PLUGIN_KEY)
    }
  }, [editor])

  // 2) 打开时聚焦查找框并全选（若有预填）
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  // 3) 打开时若预填了选区文字，立即执行一次查找并跳到第一处
  useEffect(() => {
    if (queryRef.current) search(0, true)
  }, [search])

  // 4) 文档变化（本地替换或远端编辑）：重算命中并 clamp 当前项。
  //    不在这里移动选区：远端编辑时强行把光标拉回命中处会打断正常输入。
  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    const onTransaction = ({ transaction }: { transaction: Transaction }): void => {
      if (!transaction.docChanged || transaction.getMeta(FIND_SKIP_META)) return
      const found = collectMatches(editor.state.doc, queryRef.current, caseRef.current)
      const index = found.length > 0 ? Math.min(currentRef.current, found.length - 1) : 0
      commit(found, index)
    }
    editor.on('transaction', onTransaction)
    return () => {
      editor.off('transaction', onTransaction)
    }
  }, [editor, commit])

  const changeQuery = (value: string): void => {
    setQuery(value)
    queryRef.current = value
    search(0, true)
  }

  const changeCase = (checked: boolean): void => {
    setCaseSensitive(checked)
    caseRef.current = checked
    search(currentRef.current, true)
  }

  const go = (delta: number): void => {
    if (matchesRef.current.length === 0) {
      const found = collectMatches(editor.state.doc, queryRef.current, caseRef.current)
      commit(found, 0)
      if (found.length > 0) selectMatch(found[0])
      return
    }
    const index = currentRef.current + delta
    const found = collectMatches(editor.state.doc, queryRef.current, caseRef.current)
    commit(found, index)
    selectMatch(matchesRef.current[currentRef.current])
  }

  const replaceCurrent = (): void => {
    if (!editable || editor.isDestroyed) return
    const found = collectMatches(editor.state.doc, queryRef.current, caseRef.current)
    if (found.length === 0) {
      commit([], 0)
      return
    }
    const index = Math.min(currentRef.current, found.length - 1)
    const match = found[index]
    if (!match) {
      commit([], 0)
      return
    }
    // 纯文本替换：不走 insertContent（字符串会被当 HTML 解析）；继承该位置原有格式
    const tr = editor.state.tr.insertText(replacement, match.from, match.to)
    tr.setMeta(FIND_SKIP_META, true)
    editor.view.dispatch(tr)
    const after = collectMatches(editor.state.doc, queryRef.current, caseRef.current)
    // 跳到「被替换文本之后」的下一处；没有则回到开头
    const afterText = match.from + replacement.length
    let next = after.findIndex((m) => m.from >= afterText)
    if (next === -1) next = 0
    commit(after, next)
    selectMatch(after[next])
  }

  const onFindKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault()
      go(event.shiftKey ? -1 : 1)
    }
  }

  const onReplaceKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault()
      replaceCurrent()
    }
  }

  const status = query.trim().length === 0
    ? ''
    : matches.length === 0 ? '无匹配' : `${current + 1} / ${matches.length}`

  return (
    <div
      id="find-bar"
      className="find-bar"
      role="search"
      aria-label="查找替换"
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <div className="find-row">
        <input
          ref={inputRef}
          className="find-input"
          type="text"
          aria-label="查找内容"
          placeholder="查找…"
          value={query}
          onChange={(e) => changeQuery(e.target.value)}
          onKeyDown={onFindKeyDown}
          spellCheck={false}
          autoComplete="off"
        />
        <span className="find-count" role="status" aria-live="polite">{status}</span>
        <button
          type="button"
          className="find-btn"
          aria-label="上一个"
          title="上一个 (Shift+Enter)"
          disabled={matches.length === 0}
          onClick={() => go(-1)}
        >
          ↑
        </button>
        <button
          type="button"
          className="find-btn"
          aria-label="下一个"
          title="下一个 (Enter)"
          disabled={matches.length === 0}
          onClick={() => go(1)}
        >
          ↓
        </button>
        <label className="find-case" title="区分大小写">
          <input
            type="checkbox"
            aria-label="区分大小写"
            checked={caseSensitive}
            onChange={(e) => changeCase(e.target.checked)}
          />
          <span>区分大小写</span>
        </label>
        <button
          type="button"
          className="find-btn find-close"
          aria-label="关闭查找"
          title="关闭 (Esc)"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className="find-row">
        <input
          className="find-input"
          type="text"
          aria-label="替换为"
          placeholder="替换为…"
          value={replacement}
          onChange={(e) => setReplacement(e.target.value)}
          onKeyDown={onReplaceKeyDown}
          disabled={!editable}
          spellCheck={false}
          autoComplete="off"
        />
        <button
          type="button"
          className="find-btn find-replace-btn"
          aria-label="替换"
          title={editable ? '替换当前这一处 (Enter)' : '只读模式下不能替换'}
          disabled={!editable || matches.length === 0}
          onClick={replaceCurrent}
        >
          替换
        </button>
      </div>
    </div>
  )
}
