import type { Editor } from '@tiptap/react'
import { EditorContent, useEditorState } from '@tiptap/react'
import { Toolbar } from '../editor/Toolbar.tsx'

interface EditorPaneProps {
  editor: Editor | null
  editable: boolean
  loading: boolean
}

interface CharacterCounter {
  characters: () => number
}

export function EditorPane({ editor, editable, loading }: EditorPaneProps) {
  // 字数由 CharacterCount 扩展在每次事务后重新计算，这里只读它的结果。
  // storage 的类型没有并入 TipTap 的声明，只能按结构断言。
  const characters = useEditorState({
    editor,
    selector: ({ editor: current }) => {
      const counter = current?.storage['characterCount'] as CharacterCounter | undefined
      return counter ? counter.characters() : 0
    },
  })

  return (
    <div className="editor-pane">
      <Toolbar editor={editor} disabled={!editable} />
      <div className="editor-scroll">
        {loading && (
          <div className="editor-loading" role="status">
            正在加载文档…
          </div>
        )}
        <EditorContent editor={editor} />
      </div>
      <div className="editor-footer">
        <span className="editor-count" aria-live="polite">{characters} 字</span>
      </div>
      {!editable && (
        <div className="editor-readonly-banner" role="status">
          只读模式：你可以查看协作内容，但不能编辑
        </div>
      )}
    </div>
  )
}
