import { ToolGlyph, WorkspaceIcon } from '../ui/WorkspaceIcon.tsx'
import { Icon } from '../ui/LobbyIcons.tsx'
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useEditorState, type Editor } from '@tiptap/react'
import { useDialog } from '../ui/Dialog.tsx'
import { normalizeEditorLink } from './link.ts'
import { altFromUrl, normalizeImageUrl } from './image.ts'
import { CODE_LANGUAGES } from './codeLanguages.ts'
import { PAGE_THEMES, pageThemeValue, type PageThemeId } from '../ui/pageTheme.ts'
import {
  WEBDAV_IMAGE_ACCEPT, WebDavError, loadWebDavConfig, uploadWebDavImage,
  type WebDavConfig,
} from '../storage/webdav.ts'

/** 文字颜色：深色系，白底上足够清晰 */
const TEXT_COLORS = [
  { name: '红色', value: '#dc2626' },
  { name: '橙色', value: '#ea580c' },
  { name: '绿色', value: '#16a34a' },
  { name: '蓝色', value: '#2563eb' },
  { name: '紫色', value: '#7c3aed' },
  { name: '灰色', value: '#475569' },
] as const

/** 高亮可选颜色。取值偏柔和，避免正文里出现刺眼的荧光色。 */
const HIGHLIGHT_COLORS = [
  { name: '黄色', value: '#fde68a' },
  { name: '绿色', value: '#bbf7d0' },
  { name: '蓝色', value: '#bfdbfe' },
  { name: '紫色', value: '#e9d5ff' },
  { name: '粉色', value: '#fecdd3' },
  { name: '橙色', value: '#fed7aa' },
] as const

/** 色板的键盘交互：Escape 关闭并把焦点还给触发按钮，方向键/Home/End 在可用按钮间移动。 */
function handlePaletteKeyDown(
  event: ReactKeyboardEvent<HTMLDivElement>,
  palette: HTMLElement | null,
  trigger: HTMLElement | null,
  close: () => void,
): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close()
    trigger?.focus()
    return
  }
  if (
    event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' &&
    event.key !== 'ArrowUp' && event.key !== 'ArrowDown' &&
    event.key !== 'Home' && event.key !== 'End'
  ) return
  if (!palette) return
  const items = [...palette.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
  if (items.length === 0) return
  event.preventDefault()
  const current = items.indexOf(document.activeElement as HTMLButtonElement)
  let next = current
  if (current < 0) {
    next = event.key === 'ArrowUp' || event.key === 'ArrowLeft' || event.key === 'End' ? items.length - 1 : 0
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    next = (current - 1 + items.length) % items.length
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    next = (current + 1) % items.length
  } else if (event.key === 'Home') {
    next = 0
  } else {
    next = items.length - 1
  }
  items[next]?.focus()
}

interface ToolbarProps {
  editor: Editor | null
  /** 只读模式下禁用全部按钮 */
  disabled?: boolean
  /** 页面底色（本机偏好，由外部保存，工具栏只负责选择） */
  paper?: string
  onPaperChange?: (id: PageThemeId) => void
  /** 当前房间号，用于把上传的图片归档到对应 WebDAV 子目录 */
  room?: string
}

interface ToolButton {
  label: string
  title: string
  groupStart?: boolean
  active: boolean
  run: () => void
  enabled?: () => boolean
}

// 提升任务层级、更新表格结构时选区坐标可能不变，直接订阅命令可用性。
function selectToolState({ editor: current }: { editor: Editor | null }) {
  if (!current) return null
  const table = current.isActive('table')
  const task = current.isActive('taskList')
  const heading = current.getAttributes('heading')
  return {
    bold: current.isActive('bold'), italic: current.isActive('italic'),
    strike: current.isActive('strike'), underline: current.isActive('underline'),
    highlight: current.isActive('highlight'),
    markColor: current.getAttributes('highlight')['color'] as string | undefined,
    textColor: (current.getAttributes('textStyle')['color'] as string | undefined) ?? '',
    textAlign: (current.getAttributes('paragraph')['textAlign'] ?? heading['textAlign'] ?? 'left') as string,
    h1: heading.level === 1 && current.isActive('heading', { level: 1 }),
    h2: heading.level === 2 && current.isActive('heading', { level: 2 }),
    h3: heading.level === 3 && current.isActive('heading', { level: 3 }),
    bullet: current.isActive('bulletList'), ordered: current.isActive('orderedList'),
    quote: current.isActive('blockquote'), code: current.isActive('codeBlock'),
    codeLanguage: (current.getAttributes('codeBlock')['language'] as string | undefined) ?? '',
    task: task ? {
      sink: current.can().sinkListItem('taskItem'),
      lift: current.can().liftListItem('taskItem'),
    } : null,
    table: table ? {
      addRow: current.can().addRowAfter(),
      addColumn: current.can().addColumnAfter(),
      deleteRow: current.can().deleteRow(),
      deleteColumn: current.can().deleteColumn(),
      merge: current.can().mergeCells(),
      split: current.can().splitCell(),
      toggleHeader: current.can().toggleHeaderRow(),
      delete: current.can().deleteTable(),
    } : null,
    link: current.isActive('link'),
    undo: current.can().undo?.() ?? false, redo: current.can().redo?.() ?? false,
  }
}

export function Toolbar({ editor, disabled = false, paper, onPaperChange, room }: ToolbarProps) {
  const dialog = useDialog()
  const state = useEditorState({ editor, selector: selectToolState })
  // 高亮：按钮开关 + 旁边的小箭头展开调色板。
  // 记住上次选的颜色，这样连续标记同一处不必每次重开调色板。
  // 这些 hooks 必须在下面的 early return 之前调用，否则 editor 从 null 变非 null 时会崩。
  const [pickerOpen, setPickerOpen] = useState(false)
  const [defaultColor, setDefaultColor] = useState<string>(HIGHLIGHT_COLORS[0].value)
  const pickerRef = useRef<HTMLDivElement | null>(null)
  const highlightTriggerRef = useRef<HTMLButtonElement | null>(null)
  const highlightPaletteRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!pickerOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      if (!pickerRef.current?.contains(event.target as Node)) setPickerOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [pickerOpen])

  if (!editor) return null
  const blocked = disabled || editor.isDestroyed

  // 光标在已有高亮里时，以其颜色为准，避免"点了却换成别的色"
  const markColor = state?.markColor
  const activeColor = markColor ?? defaultColor

  /** 取消高亮。光标没有选区时先扩展到整段，否则 unsetHighlight 只影响"接下来输入的字"。 */
  const clearHighlight = (): void => {
    if (blocked || !editor.isEditable) return
    const chain = editor.chain().focus()
    if (editor.state.selection.empty && editor.isActive('highlight')) chain.extendMarkRange('highlight')
    chain.unsetHighlight().run()
    setPickerOpen(false)
  }

  const applyHighlight = (color?: string): void => {
    if (blocked || !editor.isEditable) return
    if (color) {
      setDefaultColor(color)
      const chain = editor.chain().focus()
      if (editor.state.selection.empty && editor.isActive('highlight')) chain.extendMarkRange('highlight')
      chain.setHighlight({ color }).run()
      setPickerOpen(false)
      return
    }
    // 无参数时按开关处理：已高亮则取消（含光标落在高亮里的情况），否则用当前颜色标记
    if (editor.isActive('highlight')) clearHighlight()
    else editor.chain().focus().setHighlight({ color: activeColor }).run()
  }

  const applyTextColor = (color: string): void => {
    if (blocked || !editor.isEditable) return
    const chain = editor.chain().focus()
    if (editor.state.selection.empty && editor.isActive('textStyle')) chain.extendMarkRange('textStyle')
    chain.setColor(color).run()
  }

  const clearTextColor = (): void => {
    if (blocked || !editor.isEditable) return
    const chain = editor.chain().focus()
    if (editor.state.selection.empty && editor.isActive('textStyle')) chain.extendMarkRange('textStyle')
    chain.unsetColor().run()
  }

  const openLink = async () => {
    if (blocked || !editor.isEditable) return
    await dialog.custom({
      title: '设置链接',
      render: ({ close }) => <LinkForm editor={editor} close={close} />,
    })
    if (!editor.isDestroyed) editor.commands.focus()
  }

  const openImage = async () => {
    if (blocked || !editor.isEditable) return
    await dialog.custom({
      title: '插入图片',
      render: ({ close }) => <ImageForm editor={editor} close={close} room={room} />,
    })
    if (!editor.isDestroyed) editor.commands.focus()
  }

  const buttons: ToolButton[] = [
    { label: 'B', title: '加粗 (Ctrl+B)', active: state?.bold ?? false, run: () => editor.chain().focus().toggleBold().run() },
    { label: 'I', title: '斜体 (Ctrl+I)', active: state?.italic ?? false, run: () => editor.chain().focus().toggleItalic().run() },
    { label: 'S', title: '删除线', active: state?.strike ?? false, run: () => editor.chain().focus().toggleStrike().run() },
    { label: 'U', title: '下划线 (Ctrl+U)', active: state?.underline ?? false, run: () => editor.chain().focus().toggleUnderline().run() },
    { label: '高亮', title: '高亮标记', active: state?.highlight ?? false, run: () => applyHighlight() },
    // 由 map 里的分支渲染成颜色菜单（开关 + ▾ 调色板）
    { label: '文字颜色', title: '文字颜色', active: false, run: () => {} },
    { label: 'H1', title: '一级标题', groupStart: true, active: state?.h1 ?? false, run: () => editor.chain().focus().toggleHeading({ level: 1 }).run() },
    { label: 'H2', title: '二级标题', active: state?.h2 ?? false, run: () => editor.chain().focus().toggleHeading({ level: 2 }).run() },
    { label: 'H3', title: '三级标题', active: state?.h3 ?? false, run: () => editor.chain().focus().toggleHeading({ level: 3 }).run() },
    { label: '左', title: '左对齐', groupStart: true, active: (state?.textAlign ?? 'left') === 'left', run: () => editor.chain().focus().setTextAlign('left').run() },
    { label: '中', title: '居中对齐', active: state?.textAlign === 'center', run: () => editor.chain().focus().setTextAlign('center').run() },
    { label: '右', title: '右对齐', active: state?.textAlign === 'right', run: () => editor.chain().focus().setTextAlign('right').run() },
    { label: '•', title: '无序列表', groupStart: true, active: state?.bullet ?? false, run: () => editor.chain().focus().toggleBulletList().run() },
    { label: '1.', title: '有序列表', active: state?.ordered ?? false, run: () => editor.chain().focus().toggleOrderedList().run() },
    { label: '☑', title: '任务列表', active: !!state?.task, run: () => editor.chain().focus().toggleTaskList().run() },
    { label: '❝', title: '引用', active: state?.quote ?? false, run: () => editor.chain().focus().toggleBlockquote().run() },
    { label: '</>', title: '代码块', active: state?.code ?? false, run: () => editor.chain().focus().toggleCodeBlock().run() },
    { label: '—', title: '分隔线', active: false, run: () => editor.chain().focus().setHorizontalRule().run() },
    { label: '链接', title: '设置链接', groupStart: true, active: state?.link ?? false, run: () => { void openLink() } },
    { label: '图片', title: '插入图片链接', active: false, run: () => { void openImage() } },
    { label: '表格', title: '插入表格', active: false, enabled: () => !state?.table, run: () => editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run() },
  ]

  return (
    <div className="toolbar" role="toolbar" aria-label="编辑工具栏">
      <div className="toolbar-track">
      {buttons.map((b) => {
        if (b.label === '文字颜色') {
          return (
            <ColorMenu
              key={b.label}
              label="A"
              title="文字颜色"
              colors={TEXT_COLORS}
              activeColor={state?.textColor ?? ''}
              disabled={blocked || !editor.isEditable}
              swatchSuffix="文字"
              clearLabel="清除文字颜色"
              onPick={applyTextColor}
              onClear={clearTextColor}
            />
          )
        }
        if (b.label !== '高亮') {
          return (
            <button
              key={b.label}
              data-group-start={b.groupStart}
              type="button"
              title={b.title}
              aria-label={b.title}
              aria-pressed={b.active}
              className={b.active ? 'tool-btn is-active' : 'tool-btn'}
              disabled={blocked || (b.enabled ? !b.enabled() : false)}
              // 用 onMouseDown + preventDefault，避免点击按钮时编辑器失焦导致选区丢失
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => { if (!blocked && editor.isEditable) b.run() }}
            >
              <ToolGlyph label={b.label} />
            </button>
          )
        }
        // 高亮做成「开关 + 小箭头」的组合控件，调色板浮在按钮下方
        return (
          <div
            key="highlight"
            className="highlight-tools"
            ref={pickerRef}
            onKeyDown={(e) => {
              if (!pickerOpen) return
              handlePaletteKeyDown(e, highlightPaletteRef.current, highlightTriggerRef.current, () => setPickerOpen(false))
            }}
          >
            <button
              type="button"
              title={b.title}
              aria-label={b.title}
              aria-pressed={b.active}
              className={b.active ? 'tool-btn is-active' : 'tool-btn'}
              disabled={blocked}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => b.run()}
            >
              <ToolGlyph label={b.label} />
            </button>
            <button
              ref={highlightTriggerRef}
              type="button"
              className="tool-btn tool-btn-caret"
              title="选择高亮颜色"
              aria-label="选择高亮颜色"
              aria-haspopup="true"
              aria-expanded={pickerOpen}
              disabled={blocked}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setPickerOpen((v) => !v)}
            >
              <Icon name="down" size={12} />
            </button>
            {pickerOpen && (
              <div className="highlight-palette" role="group" aria-label="高亮颜色" ref={highlightPaletteRef}>
                {HIGHLIGHT_COLORS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    className={markColor === c.value ? 'swatch is-active' : 'swatch'}
                    style={{ '--swatch-color': c.value } as CSSProperties}
                    title={c.name}
                    aria-label={c.name + '高亮'}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyHighlight(c.value)}
                  />
                ))}
                <button
                  type="button"
                  className="swatch swatch-clear"
                  title="清除高亮"
                  aria-label="清除高亮"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={clearHighlight}
                >
                  ×
                </button>
              </div>
            )}
          </div>
        )
      })}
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
        <WorkspaceIcon name="undo" />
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
        <WorkspaceIcon name="redo" />
      </button>
      <div className="toolbar-end">
        {state?.task && (
          <div className="task-tools" role="group" aria-label="任务层级">
            <button type="button" className="tool-btn" aria-label="缩进任务" title="缩进任务 (Tab)"
              disabled={blocked || !state.task.sink} onMouseDown={e => e.preventDefault()}
              onClick={() => { if (!blocked && editor.isEditable) editor.chain().focus().sinkListItem('taskItem').run() }}>
              <WorkspaceIcon name="indent" size={16} /><span>缩进任务</span>
            </button>
            <button type="button" className="tool-btn" aria-label="减少任务缩进" title="减少任务缩进 (Shift+Tab)"
              disabled={blocked || !state.task.lift} onMouseDown={e => e.preventDefault()}
              onClick={() => { if (!blocked && editor.isEditable) editor.chain().focus().liftListItem('taskItem').run() }}>
              <WorkspaceIcon name="outdent" size={16} /><span>减少缩进</span>
            </button>
          </div>
        )}
        {paper && onPaperChange && (
          <PageThemeMenu paper={paper as PageThemeId} disabled={editor.isDestroyed} onPick={onPaperChange} />
        )}
      </div>
      {state?.table && (
        <div className="table-tools" role="group" aria-label="表格编辑">
          <span className="table-tools-label">表格</span>
          {([
            ['下方插入行', state.table.addRow, () => editor.chain().focus().addRowAfter().run()],
            ['右侧插入列', state.table.addColumn, () => editor.chain().focus().addColumnAfter().run()],
            ['删除行', state.table.deleteRow, () => editor.chain().focus().deleteRow().run()],
            ['删除列', state.table.deleteColumn, () => editor.chain().focus().deleteColumn().run()],
            ['合并单元格', state.table.merge, () => editor.chain().focus().mergeCells().run()],
            ['拆分单元格', state.table.split, () => editor.chain().focus().splitCell().run()],
            ['切换表头行', state.table.toggleHeader, () => editor.chain().focus().toggleHeaderRow().run()],
            ['删除表格', state.table.delete, () => editor.chain().focus().deleteTable().run()],
          ] as const).map(([label, canRun, run]) => (
            <button key={label} type="button" className="tool-btn" aria-label={label} title={label}
              disabled={blocked || !canRun} onMouseDown={e => e.preventDefault()}
              onClick={() => { if (!blocked && editor.isEditable) run() }}>{label}</button>
          ))}
        </div>
      )}
      {state?.code && (
        <div className="code-tools" role="group" aria-label="代码块">
          <span className="table-tools-label">语言</span>
          <select
            className="code-language"
            aria-label="代码块语言"
            value={state.codeLanguage}
            disabled={blocked || !editor.isEditable}
            onChange={(e) => {
              if (blocked || !editor.isEditable) return
              const language = e.target.value || null
              editor.chain().focus().updateAttributes('codeBlock', { language }).run()
            }}
          >
            <option value="">纯文本</option>
            {CODE_LANGUAGES.map((language) => (
              <option key={language.id} value={language.id}>{language.label}</option>
            ))}
          </select>
        </div>
      )}
      </div>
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


function formatImageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function altFromFileName(filename: string): string {
  const base = filename.replace(/\\/g, '/').split('/').pop() ?? ''
  return base.replace(/\.[a-z0-9]{1,8}$/i, '').trim() || '图片'
}

function ImageForm({ editor, close, room }: { editor: Editor; close: (ok?: boolean) => void; room?: string }) {
  const [address, setAddress] = useState('')
  const [alt, setAlt] = useState('')
  const [error, setError] = useState('')
  const [broken, setBroken] = useState(false)
  const [webdav] = useState<WebDavConfig | null>(() => loadWebDavConfig())
  const [uploading, setUploading] = useState(false)
  const [selectedFile, setSelectedFile] = useState<{ name: string; size: number } | null>(null)
  const [uploadNote, setUploadNote] = useState('')
  const [uploadError, setUploadError] = useState('')
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const src = normalizeImageUrl(address)

  const upload = async (file: File): Promise<void> => {
    if (!webdav || uploading) return
    const displayName = file.name || '未命名图片'
    setUploading(true)
    setSelectedFile({ name: displayName, size: file.size })
    setUploadNote('')
    setUploadError('')
    setError('')
    try {
      const result = await uploadWebDavImage({
        config: webdav,
        file,
        filename: file.name || 'image',
        room,
        pageOrigin: typeof location !== 'undefined' ? location.origin : undefined,
      })
      if (!mountedRef.current) return
      setAddress(result.url)
      setBroken(false)
      setAlt((current) => current.trim() ? current : altFromFileName(file.name))
      const baseNote = `已上传 ${displayName}（${formatImageBytes(result.bytes)}）并填入地址，点击「插入图片」写入文档。`
      setUploadNote(result.usesPublicBase
        ? baseNote
        : `${baseNote} 未配置图片公共访问地址前缀，链接使用 WebDAV 文件地址，仅在服务允许匿名读取时可显示。`)
    } catch (cause) {
      if (!mountedRef.current) return
      setUploadError(cause instanceof WebDavError
        ? cause.message
        : '图片上传失败，请检查 WebDAV 设置或网络后重试。')
    } finally {
      if (mountedRef.current) setUploading(false)
    }
  }

  const apply = () => {
    if (uploading) {
      setError('图片仍在上传，请稍候再插入')
      return
    }
    const url = normalizeImageUrl(address)
    if (!url) {
      setError('请输入以 http:// 或 https:// 开头的图片地址')
      return
    }
    if (editor.isDestroyed || !editor.isEditable) {
      setError('当前为只读模式，无法插入图片')
      return
    }
    editor.chain().focus().setImage({ src: url, alt: alt.trim() || altFromUrl(url) }).run()
    close(true)
  }

  return (
    <form onSubmit={(e) => { e.preventDefault(); apply() }}>
      <label className="link-field">图片地址
        <input className="dialog-input" aria-label="图片地址" placeholder="https://example.com/chart.png"
          value={address} autoFocus
          onChange={(e) => { setAddress(e.target.value); setError(''); setBroken(false); setUploadNote('') }}
          aria-invalid={!!error} aria-describedby="editor-image-hint" />
      </label>
      <label className="link-field">替代文字（可留空）
        <input className="dialog-input" aria-label="替代文字" placeholder="例如：采样曲线"
          value={alt} onChange={(e) => setAlt(e.target.value)} />
      </label>
      <p id="editor-image-hint" className="dialog-desc">
        只支持图片链接（可上传到自己的 WebDAV 或填写外链）。图片不会上传到 coLANwrite 服务器，也不支持粘贴内嵌图片——那样会让文档体积暴涨。
      </p>
      <div className="image-upload">
        <span className="image-upload-title">上传图片到我的 WebDAV</span>
        {webdav ? (
          <>
            <label className={uploading ? 'btn-secondary image-upload-btn is-disabled' : 'btn-secondary image-upload-btn'}>
              {uploading ? '上传中…' : '选择图片上传'}
              <input
                className="image-upload-input"
                type="file"
                accept={WEBDAV_IMAGE_ACCEPT}
                disabled={uploading}
                aria-label="选择要上传到 WebDAV 的图片"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) void upload(file)
                }}
              />
            </label>
            <p className="dialog-desc image-upload-hint">
              图片只会从当前浏览器上传到你自己的 WebDAV，不经过 coLANwrite 服务器；文档只保存图片链接。
            </p>
            {selectedFile && (
              <p className="image-upload-file">
                已选择：{selectedFile.name}（{formatImageBytes(selectedFile.size)}）
              </p>
            )}
            {uploading && selectedFile && (
              <p className="image-upload-status" role="status">
                正在上传 {selectedFile.name}（{formatImageBytes(selectedFile.size)}）…
              </p>
            )}
            {uploadNote && <p className="image-upload-note" role="status">{uploadNote}</p>}
            {uploadError && <p className="field-error" role="alert">{uploadError}</p>}
          </>
        ) : (
          <p className="dialog-desc image-upload-hint">可在云备份设置中配置 WebDAV 后上传图片。</p>
        )}
      </div>
      {src && !broken && (
        <img className="image-preview" src={src} alt="预览" onError={() => setBroken(true)} />
      )}
      {src && broken && <p className="field-error" role="alert">图片无法加载，请检查地址是否正确</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="btn-ghost" onClick={() => close()}>取消</button>
        <button type="submit" className="btn-primary" disabled={uploading}>插入图片</button>
      </div>
    </form>
  )
}


interface ColorMenuProps {
  /** 触发按钮上的文字，如 A / ▤ */
  label: string
  title: string
  colors: readonly { name: string; value: string }[]
  activeColor: string
  disabled: boolean
  /** 色块读屏后缀：区分"红色文字"与"红色背景" */
  swatchSuffix: string
  clearLabel: string
  onPick: (color: string) => void
  onClear: () => void
}

/**
 * 文字颜色 / 背景色的开关按钮 + 色板。
 *
 * 与高亮调色板同一套交互：点 ▾ 展开，选色应用后自动收起，点外部关闭。
 * 注意按钮在选中文字后点击，所以同样需要 onMouseDown preventDefault 保住选区。
 */
function ColorMenu({
  label, title, colors, activeColor, disabled, swatchSuffix, clearLabel, onPick, onClear,
}: ColorMenuProps) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const paletteRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [open])

  return (
    <div
      className="color-menu"
      ref={rootRef}
      onKeyDown={(e) => {
        if (!open) return
        handlePaletteKeyDown(e, paletteRef.current, triggerRef.current, () => setOpen(false))
      }}
    >
      <button
        type="button"
        className={activeColor ? 'tool-btn is-active' : 'tool-btn'}
        title={title}
        aria-label={title}
        aria-pressed={!!activeColor}
        aria-haspopup="true"
        aria-expanded={open}
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="color-menu-glyph">{label}</span>
      </button>
      <button
        ref={triggerRef}
        type="button"
        className="tool-btn tool-btn-caret"
        title={title}
        aria-label={title + '色板'}
        aria-haspopup="true"
        aria-expanded={open}
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="down" size={12} />
      </button>
      {open && (
        <div className="highlight-palette" role="group" aria-label={title} ref={paletteRef}>
          {colors.map((color) => (
            <button
              key={color.value}
              type="button"
              className={activeColor === color.value ? 'swatch is-active' : 'swatch'}
              style={{ '--swatch-color': color.value } as CSSProperties}
              title={color.name}
              aria-label={color.name + swatchSuffix}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onPick(color.value)
                setOpen(false)
              }}
            />
          ))}
          <button
            type="button"
            className="swatch swatch-clear"
            title={clearLabel}
            aria-label={clearLabel}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              onClear()
              setOpen(false)
            }}
          >
            ×
          </button>
        </div>
      )}
    </div>
  )
}


interface PageThemeMenuProps {
  paper: PageThemeId
  disabled: boolean
  onPick: (id: PageThemeId) => void
}

/**
 * 页面底色选择（本机偏好，不写入文档）。
 *
 * 放在工具栏最右：它是"看起来怎样"的设置，与文字格式不是一类，
 * 用 margin-left:auto 推到右侧，避免夹在格式按钮中间被误点。
 */
function PageThemeMenu({ paper, disabled, onPick }: PageThemeMenuProps) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const paletteRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    return () => window.removeEventListener('mousedown', onPointerDown)
  }, [open])

  return (
    <div
      className="page-theme-menu"
      ref={rootRef}
      onKeyDown={(e) => {
        if (!open) return
        handlePaletteKeyDown(e, paletteRef.current, triggerRef.current, () => setOpen(false))
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="tool-btn page-theme-btn"
        title="页面底色（仅本机显示）"
        aria-label="页面底色"
        aria-haspopup="true"
        aria-expanded={open}
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="page-theme-dot" style={{ background: pageThemeValue(paper) }} />
        页面 <Icon name="down" size={12} />
      </button>
      {open && (
        <div className="highlight-palette page-theme-palette" role="group" aria-label="页面底色" ref={paletteRef}>
          {PAGE_THEMES.map((theme) => (
            <button
              key={theme.id}
              type="button"
              className={paper === theme.id ? 'swatch is-active' : 'swatch'}
              style={{ '--swatch-color': theme.value } as CSSProperties}
              title={theme.name}
              aria-label={theme.name + '页面底色'}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                onPick(theme.id)
                setOpen(false)
              }}
            />
          ))}
        </div>
      )}
    </div>
  )
}
