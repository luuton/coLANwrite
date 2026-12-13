import { useCallback, useEffect, useMemo, useState } from 'react'
import type { HistoryRecorder, HistoryFrame } from '@colanwrite/shared'
import { useDialog } from './Dialog.tsx'

interface HistoryPanelProps {
  history: HistoryRecorder | null
  historySize: number
  /** 当前编辑器是否可写；回放时建议只读，避免边回放边写入 */
  onReplayModeChange?: (active: boolean) => void
  /** 请求恢复到某一帧；由外部负责真正写入文档 */
  onRestore?: (seq: number) => void
  /** 是否允许恢复：观察者或只读模式下为 false */
  canRestore?: boolean
}

/**
 * 版本历史回放。
 *
 * 工作原理：把记录下来的增量依次应用到一份空白文档，得到任意时刻的快照。
 * 全程只读——回放不会改动真实文档，也不会把回放过程记进历史。
 */
export function HistoryPanel({ history, historySize, onReplayModeChange, onRestore, canRestore = false }: HistoryPanelProps) {
  const dialog = useDialog()
  const [frames, setFrames] = useState<HistoryFrame[]>([])
  const [index, setIndex] = useState(0)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)

  // 重新计算帧序列：仅在打开面板或历史条目数变化时做
  useEffect(() => {
    if (!open || !history) {
      setFrames([])
      setIndex(0)
      return
    }
    try {
      const f = history.frames()
      setFrames(f)
      setIndex(f.length > 0 ? f.length - 1 : 0)
      setError(null)
    } catch (e) {
      setError(`无法生成历史快照：${e instanceof Error ? e.message : String(e)}`)
      setFrames([])
    }
  }, [open, history, historySize])

  // 打开回放面板时通知外部切换为只读
  useEffect(() => {
    onReplayModeChange?.(open)
    return () => { onReplayModeChange?.(false) }
  }, [open, onReplayModeChange])

  const current = frames[index] ?? null

  const toggle = useCallback(() => setOpen((v) => !v), [])

  // 覆盖式操作：先二次确认，再交给外部写入。
  // 关掉回放面板是必须的——回放期间编辑器是只读的，恢复需要一个可写的编辑器。
  const restore = useCallback(async () => {
    const frame = frames[index]
    if (!frame || !onRestore) return
    const ok = await dialog.confirm({
      title: `恢复到第 ${index + 1} 步？`,
      description: '当前正文会被这一步的内容覆盖。被覆盖的文字仍留在协作历史里，'
        + '其他人依旧能回放看到；恢复本身也会记录为一次修改，因此还能再恢复回去。',
      confirmText: '覆盖并恢复',
      danger: true,
    })
    if (!ok) return
    setRestoring(true)
    try {
      onRestore(frame.seq)
      setOpen(false)
    } finally {
      setRestoring(false)
    }
  }, [dialog, frames, index, onRestore])

  const stats = useMemo(() => {
    if (frames.length === 0) return null
    const total = frames.reduce((s, f) => s + f.bytes, 0)
    return { total, count: frames.length, avg: Math.round(total / frames.length) }
  }, [frames])

  return (
    <section className="history-panel" aria-label="版本历史">
      <header className="panel-header">
        <h2>版本历史</h2>
        <button type="button" className="btn-ghost" onClick={toggle}>
          {open ? '收起' : '回放'}
        </button>
      </header>

      {!open ? (
        <p className="persistence-note">
          已记录 {historySize} 次修改
        </p>
      ) : frames.length === 0 ? (
        <p className="persistence-note">还没有可回放的修改记录。</p>
      ) : (
        <>
          <input
            type="range"
            className="history-slider"
            min={0}
            max={frames.length - 1}
            value={index}
            onChange={(e) => setIndex(Number(e.target.value))}
            aria-label="历史时间轴"
          />

          <div className="history-meta">
            <span>
              第 {index + 1} / {frames.length} 步
            </span>
            <span>
              {current?.text.length ?? 0} 字 · {current?.bytes ?? 0} B
            </span>
          </div>

          <pre className="history-preview" aria-live="polite">
            {current?.text || '（此步文档为空）'}
          </pre>

          <div className="history-actions">
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setIndex((i) => Math.max(0, i - 1))}
              disabled={index === 0}
            >
              ← 上一步
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setIndex((i) => Math.min(frames.length - 1, i + 1))}
              disabled={index >= frames.length - 1}
            >
              下一步 →
            </button>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => setIndex(frames.length - 1)}
              disabled={index >= frames.length - 1}
            >
              回到最新
            </button>
            <button
              type="button"
              className="btn-ghost history-restore"
              onClick={() => { void restore() }}
              disabled={!canRestore || restoring || !current || index >= frames.length - 1}
              title={canRestore
                ? '用这一步的内容覆盖当前文档'
                : '只读模式下不能恢复'}
            >
              {restoring ? '恢复中…' : '恢复到此版本'}
            </button>
          </div>

          {stats && (
            <p className="metric-note">
              累计 {stats.count} 次修改、{stats.total} B，平均 {stats.avg} B/次。
              回放本身只读；恢复会把该步内容写回文档，并记为新的一次修改。
            </p>
          )}
        </>
      )}

      {error && <p className="field-error" role="alert">{error}</p>}
    </section>
  )
}
