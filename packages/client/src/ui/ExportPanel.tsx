import { useState } from 'react'
import type { Editor } from '@tiptap/react'
import { toMarkdown } from './export/markdown.ts'
import { buildFileName, buildHtmlDocument, downloadText, printHtml } from './export/download.ts'

type ExportKind = 'markdown' | 'html' | 'print'

interface ExportPanelProps {
  editor: Editor | null
  room: string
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
export function ExportPanel({ editor, room }: ExportPanelProps) {
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // 编辑器实例可能已被销毁（切房间、重连重建），此时按钮必须禁用
  const ready = editor !== null && !editor.isDestroyed

  const run = (kind: ExportKind): void => {
    if (!editor || editor.isDestroyed) return
    setNote(null)
    setError(null)

    try {
      const started = performance.now()
      if (kind === 'markdown') {
        const text = toMarkdown(editor.getJSON())
        if (text.trim().length === 0) {
          setError('文档是空的，没有可导出的内容')
          return
        }
        const name = buildFileName({ code: room, extension: 'md' })
        downloadText(name, text, 'text/markdown')
        setNote(`已导出 ${name} · ${formatSize(new Blob([text]).size)} · ${Math.round(performance.now() - started)} ms`)
        return
      }

      const html = buildHtmlDocument({ title: `coLANwrite ${room}`, body: editor.getHTML() })
      if (kind === 'html') {
        const name = buildFileName({ code: room, extension: 'html' })
        downloadText(name, html, 'text/html')
        setNote(`已导出 ${name} · ${formatSize(new Blob([html]).size)} · ${Math.round(performance.now() - started)} ms`)
        return
      }

      printHtml(html)
      setNote('已打开打印预览，在打印对话框里选「另存为 PDF」即可')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '导出失败')
    }
  }

  return (
    <section className="export-panel" aria-label="导出文档">
      <header className="panel-header">
        <h2>导出</h2>
      </header>
      <div className="export-actions">
        <button type="button" className="btn-secondary" disabled={!ready}
          title="导出为 Markdown 文件" onClick={() => run('markdown')}>
          Markdown
        </button>
        <button type="button" className="btn-secondary" disabled={!ready}
          title="导出为独立 HTML 文件" onClick={() => run('html')}>
          HTML
        </button>
        <button type="button" className="btn-ghost" disabled={!ready}
          title="打印或另存为 PDF" onClick={() => run('print')}>
          打印 / PDF
        </button>
      </div>
      {note && <p className="export-note" role="status">{note}</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
      <p className="export-hint">导出只读取当前文档快照，不写入协作内容；观察者同样可用。</p>
    </section>
  )
}
