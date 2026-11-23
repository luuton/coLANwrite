import type { Editor } from '@tiptap/react'
import { EditorContent } from '@tiptap/react'
import { Toolbar } from '../editor/Toolbar.tsx'

interface EditorPaneProps {
  editor: Editor | null
  editable: boolean
  loading: boolean
}

export function EditorPane({ editor, editable, loading }: EditorPaneProps) {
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
      {!editable && (
        <div className="editor-readonly-banner" role="status">
          只读模式：你可以查看协作内容，但不能编辑
        </div>
      )}
    </div>
  )
}
