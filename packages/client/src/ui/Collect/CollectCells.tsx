import { useEffect, useState, type CSSProperties, type FocusEvent } from 'react'
import { COLLECT_MAX_TEXT_LENGTH, parseCollectCellInput, type CollectColumn } from '@colanwrite/shared/collect'
import type { FocusPeer } from './useCollectSession.ts'

interface CellEditorProps {
  column: CollectColumn
  value: string | number | null
  peers: FocusPeer[] | undefined
  onCommit: (value: string | number | null) => void
  onFocus: () => void
  onBlur: () => void
}

function textOf(value: string | number | null): string {
  if (value === null) return ''
  return typeof value === 'string' ? value : String(value)
}

/** 数字输入保留本地草稿：允许输入中间的 "-"/"1." 等未完成状态，仅提交有效数字 */
function NumberCell({ label, value, onCommit, onFocus, onBlur }: Omit<CellEditorProps, 'column' | 'peers'> & { label: string }) {
  const format = (v: string | number | null): string => (typeof v === 'number' ? String(v) : '')
  const [draft, setDraft] = useState(() => format(value))
  const [focused, setFocused] = useState(false)
  const [invalid, setInvalid] = useState(false)

  useEffect(() => {
    if (!focused) {
      setDraft(format(value))
      setInvalid(false)
    }
  }, [value, focused])

  const handleFocus = (_event: FocusEvent<HTMLInputElement>) => {
    setFocused(true)
    onFocus()
  }
  const handleBlur = () => {
    setFocused(false)
    setDraft(format(value))
    setInvalid(false)
    onBlur()
  }

  return (
    <input
      type="text"
      inputMode="decimal"
      className={`collect-cell-input${invalid ? ' is-invalid' : ''}`}
      value={draft}
      placeholder="数字"
      aria-label={`${label}（数字）`}
      aria-invalid={invalid ? 'true' : 'false'}
      title={invalid ? '请输入有效数字' : undefined}
      onChange={(event) => {
        const raw = event.target.value.slice(0, 32)
        setDraft(raw)
        const trimmed = raw.trim()
        if (!trimmed) {
          setInvalid(false)
          onCommit(null)
          return
        }
        if (!/^-?\d*\.?\d*$/.test(trimmed)) {
          setInvalid(true)
          return
        }
        const parsed = Number(trimmed)
        if (!Number.isFinite(parsed)) {
          setInvalid(true)
          return
        }
        setInvalid(false)
        onCommit(parsed)
      }}
      onFocus={handleFocus}
      onBlur={handleBlur}
    />
  )
}

export function CellEditor({ column, value, peers, onCommit, onFocus, onBlur }: CellEditorProps) {
  const peerNames = peers?.length ? peers.map((peer) => peer.name).join('、') : ''
  const style = peers?.[0] ? ({ '--peer-color': peers[0].color } as CSSProperties) : undefined
  return (
    <div
      className={`collect-cell collect-cell-${column.type}${peers?.length ? ' is-peer-focus' : ''}`}
      style={style}
      title={peerNames ? `${peerNames} 正在填写此单元格` : undefined}
      data-column-type={column.type}
    >
      {column.type === 'number' ? (
        <NumberCell label={column.label} value={value} onCommit={onCommit} onFocus={onFocus} onBlur={onBlur} />
      ) : column.type === 'select' ? (
        <select
          className="collect-cell-input"
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => onCommit(event.target.value || null)}
          onFocus={onFocus}
          onBlur={onBlur}
          aria-label={`${column.label}（选项）`}
        >
          <option value="">—</option>
          {(column.options ?? []).map((option) => (
            <option key={option} value={option}>{option}</option>
          ))}
        </select>
      ) : column.type === 'time' ? (
        <input
          type="datetime-local"
          className="collect-cell-input"
          value={typeof value === 'string' ? value.slice(0, 16) : ''}
          onChange={(event) => {
            const parsed = parseCollectCellInput(column, event.target.value)
            if (parsed.ok) onCommit(parsed.value)
          }}
          onFocus={onFocus}
          onBlur={onBlur}
          aria-label={`${column.label}（时间）`}
        />
      ) : (
        <input
          type="text"
          className="collect-cell-input"
          value={textOf(value)}
          maxLength={COLLECT_MAX_TEXT_LENGTH}
          placeholder="填写内容"
          onChange={(event) => onCommit(event.target.value)}
          onFocus={onFocus}
          onBlur={onBlur}
          aria-label={column.label}
        />
      )}
      {peers?.length ? (
        <span className="collect-peer-tag" style={{ backgroundColor: peers[0]!.color }}>
          {peerNames}
        </span>
      ) : null}
    </div>
  )
}
