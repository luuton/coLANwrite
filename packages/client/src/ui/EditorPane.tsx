import { Icon } from './LobbyIcons.tsx'
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import type { Editor } from '@tiptap/react'
import { EditorContent, useEditorState } from '@tiptap/react'
import { Toolbar } from '../editor/Toolbar.tsx'
import { CommentPanel } from '../editor/CommentPanel.tsx'
import type { Doc } from 'yjs'
import { FindBar } from './FindBar.tsx'
import { SlashMenu } from './SlashMenu.tsx'
import { IMAGE_BLOCKED_EVENT, type ImageBlockedDetail } from '../editor/image.ts'
import { loadPageTheme, pageThemeValue, savePageTheme, type PageThemeId } from './pageTheme.ts'

interface EditorPaneProps {
  editor: Editor | null
  doc: Doc | null
  author: string
  editable: boolean
  loading: boolean
  /** 当前房间号，用于把上传的图片归档到对应 WebDAV 子目录 */
  room?: string
  /** 正在跟随的协作者名称；null/未传表示未开启跟随视角 */
  followName?: string | null
  onStopFollow?: () => void
}

interface CharacterCounter {
  characters: () => number
}

// 光标移动不会改变 ProseMirror 文档引用，无需在每次事务中遍历全文。
const CharacterTotal = memo(function CharacterTotal({ editor }: { editor: Editor | null }) {
  const doc = useEditorState({
    editor,
    selector: ({ editor: current }) => current?.state.doc,
    equalityFn: Object.is,
  })
  const counter = editor?.storage['characterCount'] as CharacterCounter | undefined
  return <span className="editor-count">{doc && counter ? counter.characters() : 0} 字</span>
})

export const EditorPane = memo(function EditorPane({ editor, doc, author, editable, loading, room, followName = null, onStopFollow }: EditorPaneProps) {
  // 查找替换条的开/关（Ctrl+F 或页脚「查找」按钮打开）
  const [findOpen, setFindOpen] = useState(false)
  const findReturnFocusRef = useRef<HTMLElement | null>(null)
  const openFind = useCallback((): void => {
    const active = document.activeElement
    findReturnFocusRef.current = active instanceof HTMLElement ? active : null
    setFindOpen(true)
  }, [])
  const closeFind = useCallback((): void => {
    setFindOpen(false)
    requestAnimationFrame(() => {
      const previous = findReturnFocusRef.current
      findReturnFocusRef.current = null
      if (previous && previous.isConnected) {
        previous.focus()
      } else if (editor && !editor.isDestroyed) {
        editor.commands.focus()
      }
    })
  }, [editor])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!editor) return
      if (event.key.toLowerCase() !== 'f' || !(event.ctrlKey || event.metaKey) || event.altKey) return
      event.preventDefault()
      openFind()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [editor, openFind])

  // 页面底色是本机偏好：只在本地保存，不写入协同文档
  const [paper, setPaper] = useState<PageThemeId>(() => loadPageTheme())
  const changePaper = (id: PageThemeId): void => {
    setPaper(id)
    savePageTheme(id)
  }

  // 图片被拦时在底栏提示一次，避免用户以为"粘贴没反应"
  const [notice, setNotice] = useState<string | null>(null)
  useEffect(() => {
    const onBlocked = (event: Event): void => {
      const detail = (event as CustomEvent<ImageBlockedDetail>).detail
      setNotice(detail?.reason === 'file'
        ? '已忽略图片文件：只支持图片链接'
        : '已忽略内嵌图片：只支持图片链接')
    }
    document.addEventListener(IMAGE_BLOCKED_EVENT, onBlocked)
    return () => document.removeEventListener(IMAGE_BLOCKED_EVENT, onBlocked)
  }, [])
  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 5000)
    return () => window.clearTimeout(timer)
  }, [notice])

  return (
    <div className="editor-pane" style={{ '--paper': pageThemeValue(paper) } as CSSProperties}>
      <Toolbar editor={editor} disabled={!editable} paper={paper} onPaperChange={changePaper} room={room} />
      {findOpen && editor && (
        <FindBar editor={editor} editable={editable} onClose={closeFind} />
      )}
      {followName && (
        <div className="editor-follow-banner" role="status">
          <span>正在跟随 {followName} 的视口</span>
          {onStopFollow && (
            <button type="button" className="editor-follow-stop" onClick={onStopFollow}>
              退出跟随 (Esc)
            </button>
          )}
        </div>
      )}
      <div className="editor-scroll">
        {loading && (
          <div className="editor-loading" role="status">
            正在加载文档…
          </div>
        )}
        <EditorContent editor={editor} />
      </div>
      <SlashMenu editor={editor} editable={editable} />
      <div className="editor-footer">
        <button
          type="button"
          className="editor-find-open"
          title="查找替换 (Ctrl+F)"
          aria-expanded={findOpen}
          aria-controls="find-bar"
          disabled={!editor}
          onClick={openFind}
        >
          <Icon name="search" size={15} /> 查找
        </button>
        {editor && doc && (
          <CommentPanel editor={editor} doc={doc} author={author}
            editable={editable && !loading} onLocate={onStopFollow} />
        )}
        {notice
          ? <span className="editor-notice" role="status">{notice}</span>
          : <CharacterTotal editor={editor} />}
      </div>
      {!editable && (
        <div className="editor-readonly-banner" role="status">
          只读模式：你可以查看协作内容，但不能编辑
        </div>
      )}
    </div>
  )
})
