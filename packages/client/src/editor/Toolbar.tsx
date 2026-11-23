import type { Editor } from '@tiptap/react'

interface ToolbarProps {
  editor: Editor | null
  /** 只读模式下禁用全部按钮 */
  disabled?: boolean
}

interface ToolButton {
  label: string
  title: string
  isActive: () => boolean
  run: () => void
}

export function Toolbar({ editor, disabled = false }: ToolbarProps) {
  if (!editor) return null

  const buttons: ToolButton[] = [
    { label: 'B', title: '加粗 (Ctrl+B)', isActive: () => editor.isActive('bold'), run: () => editor.chain().focus().toggleBold().run() },
    { label: 'I', title: '斜体 (Ctrl+I)', isActive: () => editor.isActive('italic'), run: () => editor.chain().focus().toggleItalic().run() },
    { label: 'S', title: '删除线', isActive: () => editor.isActive('strike'), run: () => editor.chain().focus().toggleStrike().run() },
    { label: 'H1', title: '一级标题', isActive: () => editor.isActive('heading', { level: 1 }), run: () => editor.chain().focus().toggleHeading({ level: 1 }).run() },
    { label: 'H2', title: '二级标题', isActive: () => editor.isActive('heading', { level: 2 }), run: () => editor.chain().focus().toggleHeading({ level: 2 }).run() },
    { label: 'H3', title: '三级标题', isActive: () => editor.isActive('heading', { level: 3 }), run: () => editor.chain().focus().toggleHeading({ level: 3 }).run() },
    { label: '•', title: '无序列表', isActive: () => editor.isActive('bulletList'), run: () => editor.chain().focus().toggleBulletList().run() },
    { label: '1.', title: '有序列表', isActive: () => editor.isActive('orderedList'), run: () => editor.chain().focus().toggleOrderedList().run() },
    { label: '❝', title: '引用', isActive: () => editor.isActive('blockquote'), run: () => editor.chain().focus().toggleBlockquote().run() },
    { label: '</>', title: '代码块', isActive: () => editor.isActive('codeBlock'), run: () => editor.chain().focus().toggleCodeBlock().run() },
    { label: '—', title: '分隔线', isActive: () => false, run: () => editor.chain().focus().setHorizontalRule().run() },
  ]

  return (
    <div className="toolbar" role="toolbar" aria-label="编辑工具栏">
      {buttons.map((b) => (
        <button
          key={b.label}
          type="button"
          title={b.title}
          aria-label={b.title}
          aria-pressed={b.isActive()}
          className={b.isActive() ? 'tool-btn is-active' : 'tool-btn'}
          disabled={disabled}
          // 用 onMouseDown + preventDefault，避免点击按钮时编辑器失焦导致选区丢失
          onMouseDown={(e) => e.preventDefault()}
          onClick={b.run}
        >
          {b.label}
        </button>
      ))}
      <span className="toolbar-sep" />
      <button
        type="button"
        title="撤销 (Ctrl+Z)"
        aria-label="撤销"
        className="tool-btn"
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => editor.chain().focus().undo().run()}
      >
        ↶
      </button>
      <button
        type="button"
        title="重做 (Ctrl+Shift+Z)"
        aria-label="重做"
        className="tool-btn"
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => editor.chain().focus().redo().run()}
      >
        ↷
      </button>
    </div>
  )
}
