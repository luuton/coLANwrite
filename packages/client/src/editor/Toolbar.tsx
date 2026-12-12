import { useState } from 'react'
import { useEditorState, type Editor } from '@tiptap/react'
import { useDialog } from '../ui/Dialog.tsx'
import { normalizeEditorLink } from './link.ts'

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
  enabled?: () => boolean
}

export function Toolbar({ editor, disabled = false }: ToolbarProps) {
  const dialog = useDialog()
  // TipTap 不会因光标或远端更新让 React 自动重绘工具栏。
  // 订阅事务，令当前格式、表格上下文和撤销状态跟随实际选区。
  const state = useEditorState({
    editor,
    selector: ({ editor: current }) => current ? {
      bold: current.isActive('bold'), italic: current.isActive('italic'),
      strike: current.isActive('strike'), heading: current.getAttributes('heading').level,
      bullet: current.isActive('bulletList'), ordered: current.isActive('orderedList'),
      quote: current.isActive('blockquote'), code: current.isActive('codeBlock'),
      table: current.isActive('table'), task: current.isActive('taskList'),
      link: current.isActive('link'), from: current.state.selection.from, to: current.state.selection.to,
      undo: current.can().undo?.() ?? false, redo: current.can().redo?.() ?? false,
    } : null,
  })
  if (!editor) return null
  const blocked = disabled || editor.isDestroyed
  const openLink = async () => {
    if (blocked || !editor.isEditable) return
    await dialog.custom({
      title: '设置链接',
      render: ({ close }) => <LinkForm editor={editor} close={close} />,
    })
    if (!editor.isDestroyed) editor.commands.focus()
  }

  const buttons: ToolButton[] = [
    { label: 'B', title: '加粗 (Ctrl+B)', isActive: () => editor.isActive('bold'), run: () => editor.chain().focus().toggleBold().run() },
    { label: 'I', title: '斜体 (Ctrl+I)', isActive: () => editor.isActive('italic'), run: () => editor.chain().focus().toggleItalic().run() },
    { label: 'S', title: '删除线', isActive: () => editor.isActive('strike'), run: () => editor.chain().focus().toggleStrike().run() },
    { label: 'H1', title: '一级标题', isActive: () => editor.isActive('heading', { level: 1 }), run: () => editor.chain().focus().toggleHeading({ level: 1 }).run() },
    { label: 'H2', title: '二级标题', isActive: () => editor.isActive('heading', { level: 2 }), run: () => editor.chain().focus().toggleHeading({ level: 2 }).run() },
    { label: 'H3', title: '三级标题', isActive: () => editor.isActive('heading', { level: 3 }), run: () => editor.chain().focus().toggleHeading({ level: 3 }).run() },
    { label: '•', title: '无序列表', isActive: () => editor.isActive('bulletList'), run: () => editor.chain().focus().toggleBulletList().run() },
    { label: '1.', title: '有序列表', isActive: () => editor.isActive('orderedList'), run: () => editor.chain().focus().toggleOrderedList().run() },
    { label: '☑', title: '任务列表', isActive: () => editor.isActive('taskList'), run: () => editor.chain().focus().toggleTaskList().run() },
    { label: '❝', title: '引用', isActive: () => editor.isActive('blockquote'), run: () => editor.chain().focus().toggleBlockquote().run() },
    { label: '</>', title: '代码块', isActive: () => editor.isActive('codeBlock'), run: () => editor.chain().focus().toggleCodeBlock().run() },
    { label: '—', title: '分隔线', isActive: () => false, run: () => editor.chain().focus().setHorizontalRule().run() },
    { label: '链接', title: '设置链接', isActive: () => editor.isActive('link'), run: () => { void openLink() } },
    { label: '表格', title: '插入表格', isActive: () => false, enabled: () => !state?.table, run: () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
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
          disabled={blocked || (b.enabled ? !b.enabled() : false)}
          // 用 onMouseDown + preventDefault，避免点击按钮时编辑器失焦导致选区丢失
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => { if (!blocked && editor.isEditable) b.run() }}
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
        disabled={blocked || !state?.undo}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => { if (!blocked && editor.isEditable) editor.chain().focus().undo().run() }}
      >
        ↶
      </button>
      <button
        type="button"
        title="重做 (Ctrl+Shift+Z)"
        aria-label="重做"
        className="tool-btn"
        disabled={blocked || !state?.redo}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => { if (!blocked && editor.isEditable) editor.chain().focus().redo().run() }}
      >
        ↷
      </button>
      {state?.table && (
        <div className="table-tools" role="group" aria-label="表格编辑">
          <span className="table-tools-label">表格</span>
          {([
            ['下方插入行', () => editor.can().addRowAfter(), () => editor.chain().focus().addRowAfter().run()],
            ['右侧插入列', () => editor.can().addColumnAfter(), () => editor.chain().focus().addColumnAfter().run()],
            ['删除行', () => editor.can().deleteRow(), () => editor.chain().focus().deleteRow().run()],
            ['删除列', () => editor.can().deleteColumn(), () => editor.chain().focus().deleteColumn().run()],
            ['合并单元格', () => editor.can().mergeCells(), () => editor.chain().focus().mergeCells().run()],
            ['拆分单元格', () => editor.can().splitCell(), () => editor.chain().focus().splitCell().run()],
            ['切换表头行', () => editor.can().toggleHeaderRow(), () => editor.chain().focus().toggleHeaderRow().run()],
            ['删除表格', () => editor.can().deleteTable(), () => editor.chain().focus().deleteTable().run()],
          ] as const).map(([label, canRun, run]) => (
            <button key={label} type="button" className="tool-btn" aria-label={label} title={label}
              disabled={blocked || !canRun()} onMouseDown={e => e.preventDefault()}
              onClick={() => { if (!blocked && editor.isEditable) run() }}>{label}</button>
          ))}
        </div>
      )}
      {state?.task && (
        <div className="table-tools" role="group" aria-label="任务层级">
          <button type="button" className="tool-btn" aria-label="缩进任务" title="缩进任务 (Tab)"
            disabled={blocked || !editor.can().sinkListItem('taskItem')} onMouseDown={e => e.preventDefault()}
            onClick={() => { if (!blocked && editor.isEditable) editor.chain().focus().sinkListItem('taskItem').run() }}>缩进任务</button>
          <button type="button" className="tool-btn" aria-label="减少任务缩进" title="减少任务缩进 (Shift+Tab)"
            disabled={blocked || !editor.can().liftListItem('taskItem')} onMouseDown={e => e.preventDefault()}
            onClick={() => { if (!blocked && editor.isEditable) editor.chain().focus().liftListItem('taskItem').run() }}>减少缩进</button>
        </div>
      )}
    </div>
  )
}

function LinkForm({ editor, close }: { editor: Editor; close: (ok?: boolean) => void }) {
  const [address, setAddress] = useState<string>(() => editor.getAttributes('link').href ?? '')
  const [error, setError] = useState('')
  const hasLink = editor.isActive('link')
  const apply = (remove = false) => {
    if (editor.isDestroyed || !editor.isEditable) {
      setError('当前为只读模式，无法修改链接')
      return
    }
    const href = normalizeEditorLink(address)
    if (!remove && !href) {
      setError('请输入有效的网址或 mailto 邮件地址')
      return
    }
    const chain = editor.chain().focus().extendMarkRange('link')
    if (remove) chain.unsetLink().run()
    else if (editor.state.selection.empty && !hasLink) {
      chain.insertContent({ type: 'text', text: href!, marks: [{ type: 'link', attrs: { href } }] })
        .unsetMark('link').run()
    } else chain.setLink({ href: href! }).run()
    close(true)
  }
  return (
    <form onSubmit={e => { e.preventDefault(); apply() }}>
      <label className="link-field">链接地址
        <input className="dialog-input" aria-label="链接地址" placeholder="https://example.com"
          value={address} autoFocus onChange={e => { setAddress(e.target.value); setError('') }}
          aria-invalid={!!error} aria-describedby="editor-link-hint" />
      </label>
      <p id="editor-link-hint" className="dialog-desc">选中文字后设置链接。没有选中文字时会插入网址。</p>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {hasLink && <button type="button" className="btn-ghost" onClick={() => apply(true)}>移除链接</button>}
        <button type="button" className="btn-ghost" onClick={() => close()}>取消</button>
        <button type="submit" className="btn-primary">保存链接</button>
      </div>
    </form>
  )
}
