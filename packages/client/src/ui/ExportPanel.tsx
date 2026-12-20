import { WorkspaceIcon } from './WorkspaceIcon.tsx'
import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import type { Editor } from '@tiptap/react'
import { toMarkdown } from './export/markdown.ts'
import { buildFileName, buildHtmlDocument, downloadText, printHtml } from './export/download.ts'
import { exportDocxDocument } from './export/docx.ts'
import { MAX_IMPORT_BYTES, insertImportedNodes, markdownToNodes, type ImportStats } from './markdownImport.ts'
import { insertDocxContent, importDocxFile } from './docxImport.ts'

type ExportKind = 'markdown' | 'html' | 'print'

interface ExportPanelProps {
  editor: Editor | null
  room: string
  /** 当前是否可编辑（只读观察者 / 回放时不能导入） */
  editable: boolean
}

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}

/**
 * 文档导出。
 *
 * 放在侧栏而不是工具栏，是因为按 CONTRIBUTING 的目录归属，
 * packages/client/src/editor/* 属于 A 线，ui/* 属于 C 线；
 * 导出读的是整篇文档，不是编辑动作，落在 ui 里也符合它的定位。
 */
function describeStats(stats: ImportStats): string {
  const parts: string[] = []
  if (stats.headings) parts.push(`标题 ${stats.headings}`)
  if (stats.paragraphs) parts.push(`段落 ${stats.paragraphs}`)
  if (stats.lists) parts.push(`列表 ${stats.lists}`)
  if (stats.taskLists) parts.push(`任务列表 ${stats.taskLists}`)
  if (stats.codeBlocks) parts.push(`代码块 ${stats.codeBlocks}`)
  if (stats.tables) parts.push(`表格 ${stats.tables}`)
  if (stats.images) parts.push(`图片 ${stats.images}`)
  if (stats.links) parts.push(`链接 ${stats.links}`)
  return parts.join(' · ')
}

export function ExportPanel({ editor, room, editable }: ExportPanelProps) {
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [wordBusy, setWordBusy] = useState(false)
  const [importBusy, setImportBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const docxFileRef = useRef<HTMLInputElement>(null)
  const mountedRef = useRef(true)
  const editorRef = useRef<Editor | null>(editor)
  editorRef.current = editor
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // 编辑器实例可能已被销毁（切房间、重连重建），此时按钮必须禁用
  const ready = editor !== null && !editor.isDestroyed
  const busy = wordBusy || importBusy

  const run = (kind: ExportKind): void => {
    if (!editor || editor.isDestroyed || busy) return
    setNote(null)
    setError(null)

    try {
      if (kind === 'markdown') {
        const text = toMarkdown(editor.getJSON())
        if (text.trim().length === 0) {
          setError('文档是空的，没有可导出的内容')
          return
        }
        const name = buildFileName({ code: room, extension: 'md' })
        downloadText(name, text, 'text/markdown')
        setNote(`已导出 ${name} · ${formatSize(new Blob([text]).size)}`)
        return
      }

      const html = buildHtmlDocument({ title: `coLANwrite ${room}`, body: editor.getHTML() })
      if (kind === 'html') {
        const name = buildFileName({ code: room, extension: 'html' })
        downloadText(name, html, 'text/html')
        setNote(`已导出 ${name} · ${formatSize(new Blob([html]).size)}`)
        return
      }

      printHtml(html)
      setNote('已打开打印预览，在打印对话框里选「另存为 PDF」即可')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导出失败')
    }
  }

  const exportWord = async (): Promise<void> => {
    if (!editor || editor.isDestroyed || busy) return
    if (editor.getText().trim().length === 0) {
      setNote(null)
      setError('文档是空的，没有可导出的内容')
      return
    }
    setNote(null)
    setError(null)
    setWordBusy(true)
    try {
      const result = await exportDocxDocument(editor.getJSON(), room, {
        title: `coLANwrite ${room}`,
      })
      if (!mountedRef.current) return
      if (editorRef.current !== editor || editor.isDestroyed) {
        setError('文档已切换或关闭，Word 导出已取消')
        return
      }
      setNote(`已导出 ${result.fileName} · ${formatSize(result.bytes)}`)
    } catch (cause) {
      if (!mountedRef.current) return
      setError(cause instanceof Error ? cause.message : '导出 Word 失败')
    } finally {
      if (mountedRef.current) setWordBusy(false)
    }
  }

  const importMarkdown = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    // 清空 value：同一个文件改完再选一次也能触发 change
    event.target.value = ''
    if (!file || !editor || editor.isDestroyed || busy) return
    setNote(null)
    setError(null)
    if (!editor.isEditable) {
      setError('只读模式下不能导入')
      return
    }
    if (file.size > MAX_IMPORT_BYTES) {
      setError(`文件超过 512 KB 上限（当前 ${formatSize(file.size)}）`)
      return
    }
    setImportBusy(true)
    try {
      const text = await file.text()
      if (!mountedRef.current) return
      if (editorRef.current !== editor || editor.isDestroyed) {
        setError('文档已切换或关闭，Markdown 导入已取消')
        return
      }
      if (!editor.isEditable) {
        setError('文档已切换为只读/回放状态，Markdown 导入已取消')
        return
      }
      const result = markdownToNodes(text)
      if (result.nodes.length === 0) {
        setError('文件为空，或没有可导入的内容')
        return
      }
      insertImportedNodes(editor, result.nodes)
      const detail = describeStats(result.stats)
      const warn = result.warnings.length > 0 ? ` · ${result.warnings.join('；')}` : ''
      setNote(`已导入${detail ? `（${detail}）` : ''}${warn}`)
    } catch (cause) {
      if (!mountedRef.current) return
      setError(`导入失败：${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      if (mountedRef.current) setImportBusy(false)
    }
  }

  const importWord = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    // 清空 value：同一个文件改完再选一次也能触发 change
    event.target.value = ''
    if (!file || !editor || editor.isDestroyed || busy) return
    setNote(null)
    setError(null)
    if (!editor.isEditable) {
      setError('只读模式下不能导入')
      return
    }
    setImportBusy(true)
    try {
      const result = await importDocxFile(file)
      if (!mountedRef.current) return
      if (editorRef.current !== editor || editor.isDestroyed) {
        setError('文档已切换或关闭，Word 导入已取消')
        return
      }
      if (!editor.isEditable) {
        setError('文档已切换为只读/回放状态，Word 导入已取消')
        return
      }
      if (result.nodes.length === 0) {
        setError('文件为空，或没有可导入的内容')
        return
      }
      insertDocxContent(editor, result.nodes)
      const detail = describeStats(result.stats)
      const warn = result.warnings.length > 0 ? ` · ${result.warnings.join('；')}` : ''
      setNote(`已导入${detail ? `（${detail}）` : ''}${warn}`)
    } catch (cause) {
      if (!mountedRef.current) return
      setError(cause instanceof Error ? cause.message : '导入失败')
    } finally {
      if (mountedRef.current) setImportBusy(false)
    }
  }

  return (
    <section className="export-panel" aria-label="导入导出文档">
      <header className="panel-header">
        <h2><WorkspaceIcon name="transfer" size={17} /> 导入 / 导出</h2>
      </header>

      <div className="export-group">
        <span className="export-group-label">导出</span>
        <div className="export-grid">
          <button type="button" className="export-btn" disabled={!ready || busy}
            title="导出为 Markdown 文件" onClick={() => run('markdown')}>
            Markdown
          </button>
          <button type="button" className="export-btn" disabled={!ready || busy}
            title="导出为独立 HTML 文件" onClick={() => run('html')}>
            HTML
          </button>
          <button type="button" className="export-btn" disabled={!ready || busy}
            title="导出为 Word 文档 (.docx)" onClick={() => { void exportWord() }}>
            {wordBusy ? '生成中…' : 'Word (.docx)'}
          </button>
          <button type="button" className="export-btn" disabled={!ready || busy}
            title="打印或另存为 PDF" onClick={() => run('print')}>
            打印 / PDF
          </button>
        </div>
      </div>

      <div className="export-group">
        <span className="export-group-label">导入</span>
        <button
          type="button"
          className="export-import"
          disabled={!ready || !editable || busy}
          title={editable ? '从 Markdown 文件导入（插入到光标处，最大 512 KB）' : '只读模式下不能导入'}
          onClick={() => fileRef.current?.click()}
        >
          <svg className="export-import-icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M8 2v8m0 0 3-3m-3 3L5 7M3 13h10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {importBusy ? '正在导入…' : '导入 Markdown'}
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".md,.markdown,text/markdown"
          hidden
          disabled={!ready || !editable || busy}
          aria-label="选择 Markdown 文件"
          onChange={(e) => { void importMarkdown(e) }}
        />
        <button
          type="button"
          className="export-import"
          disabled={!ready || !editable || busy}
          title={editable ? '从 Word (.docx) 文件导入（插入到光标处，最大 5MB）' : '只读模式下不能导入'}
          onClick={() => docxFileRef.current?.click()}
        >
          <svg className="export-import-icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M8 2v8m0 0 3-3m-3 3L5 7M3 13h10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {importBusy ? '正在导入…' : '导入 Word (.docx)'}
        </button>
        <input
          ref={docxFileRef}
          type="file"
          accept=".docx,.doc,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/msword"
          hidden
          disabled={!ready || !editable || busy}
          aria-label="选择 Word 文档"
          onChange={(e) => { void importWord(e) }}
        />
      </div>

      {note && <p className="export-note" role="status">{note}</p>}
      {error && <p className="field-error export-error" role="alert">{error}</p>}
      <p className="export-hint">
        {editable
          ? '导出为只读副本；导入会插入光标处，可撤销（Markdown 最大 512 KB，Word 最大 5MB）。'
          : '导出为只读副本，观察者同样可用。'}
      </p>
    </section>
  )
}
