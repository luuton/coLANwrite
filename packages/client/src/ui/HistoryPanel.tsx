import { WorkspaceIcon } from './WorkspaceIcon.tsx'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { sampleHistoryFrames, type HistoryRecorder, type HistoryFrameMeta } from '@colanwrite/shared'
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
  const [frames, setFrames] = useState<HistoryFrameMeta[]>([])
  const [index, setIndex] = useState(0)
  const [preview, setPreview] = useState<{ seq: number; text: string } | null>(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [restoring, setRestoring] = useState(false)

  // 只读取轻量帧元数据，不逐帧重建文本；仅在打开、刷新或历史实例变化时调用
  const loadFrames = useCallback((keepSeq?: number | null) => {
    if (!history) {
      setFrames([])
      setIndex(0)
      return
    }
    try {
      const f = history.frames()
      setFrames(f)
      setIndex((prev) => {
        if (keepSeq != null) {
          const found = f.findIndex((item) => item.seq === keepSeq)
          if (found >= 0) return found
        }
        return f.length > 0 ? f.length - 1 : 0
      })
      setError(null)
    } catch (e) {
      setError(`无法生成历史记录预览：${e instanceof Error ? e.message : String(e)}`)
      setFrames([])
    }
  }, [history])

  // 打开面板时计算一次；historySize 变化不触发重算（回放期间用「刷新」按钮手动更新）
  useEffect(() => {
    if (!open || !history) {
      setFrames([])
      setIndex(0)
      setPreview(null)
      return
    }
    loadFrames()
  }, [open, history, loadFrames])

  // 打开回放面板时通知外部切换为只读
  useEffect(() => {
    onReplayModeChange?.(open)
    return () => { onReplayModeChange?.(false) }
  }, [open, onReplayModeChange])

  const current = frames[index] ?? null
  const currentSeq = current?.seq
  const previewText = preview && preview.seq === currentSeq ? preview.text : null

  // 选中帧才按需回放取文本，避免打开面板时计算所有帧
  useEffect(() => {
    if (!open || !history || currentSeq === undefined) {
      setPreview(null)
      return
    }
    try {
      const frame = history.frameAt(currentSeq)
      if (!frame) {
        setPreview(null)
        setError(`无法生成第 ${currentSeq} 帧预览`)
        return
      }
      setPreview({ seq: currentSeq, text: frame.text })
      setError(null)
    } catch (e) {
      setPreview(null)
      setError(`无法生成历史记录预览：${e instanceof Error ? e.message : String(e)}`)
    }
  }, [open, history, currentSeq])

  // 时间轴超过 200 帧时均匀采样，拖动滑块按采样点映射回原始帧
  const sampled = useMemo(() => sampleHistoryFrames(frames, 200), [frames])
  const sampledIndex = useMemo(() => {
    if (!current) return 0
    const exact = sampled.findIndex((frame) => frame.seq === current.seq)
    if (exact >= 0) return exact
    // 用上/下一步走到非采样帧时，滑块显示最近的采样点而不是跳回开头
    let nearest = 0
    let bestDiff = Infinity
    for (let i = 0; i < sampled.length; i++) {
      const diff = Math.abs(sampled[i]!.seq - current.seq)
      if (diff < bestDiff) {
        bestDiff = diff
        nearest = i
      }
    }
    return nearest
  }, [sampled, current])

  const toggle = useCallback(() => setOpen((v) => !v), [])
  const refresh = useCallback(() => {
    loadFrames(current?.seq ?? null)
  }, [loadFrames, current])

  // 覆盖式操作：先二次确认，再交给外部写入。
  // 关掉回放面板是必须的——回放期间编辑器是只读的，恢复需要一个可写的编辑器。
  const restore = useCallback(async () => {
    const frame = frames[index]
    if (!frame || !onRestore) return
    const ok = await dialog.confirm({
      title: `恢复到第 ${index + 1} 步？`,
      description: '当前正文会被这一步的内容覆盖。仍可回放查看其他版本，恢复后也可以再次恢复回来。',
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

  return (
    <section className="history-panel" aria-label="版本历史">
      <header className="panel-header">
        <h2><WorkspaceIcon name="history" size={17} /> 版本历史</h2>
        <div className="history-header-actions">
          {open && (
            <button type="button" className="btn-ghost" onClick={refresh} disabled={!history} title="按最新历史重新生成时间轴">
              刷新
            </button>
          )}
          <button type="button" className="btn-ghost" onClick={toggle}>
            {open ? '收起' : '回放'}
          </button>
        </div>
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
            max={Math.max(0, sampled.length - 1)}
            value={sampledIndex}
            onChange={(e) => {
              const picked = sampled[Number(e.target.value)]
              if (!picked) return
              const rawIndex = frames.findIndex((frame) => frame.seq === picked.seq)
              if (rawIndex >= 0) setIndex(rawIndex)
            }}
            aria-label="历史时间轴"
          />

          <div className="history-meta">
            <span>
              第 {index + 1} / {frames.length} 步
              {sampled.length < frames.length ? `（时间轴采样 ${sampled.length} 点）` : ''}
            </span>
            <span>
              {previewText !== null ? previewText.length : 0} 字
            </span>
          </div>

          <pre className="history-preview" aria-live="polite">
            {previewText !== null
              ? (previewText || '（此步文档为空）')
              : error ? '（无法预览此帧）' : '（正在生成预览…）'}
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

          <p className="metric-note">
            回放只读；恢复会把该步内容写回文档，并记为新的一次修改。
          </p>
        </>
      )}

      {error && <p className="field-error" role="alert">{error}</p>}
    </section>
  )
}
