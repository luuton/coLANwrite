import { useState } from 'react'
import type { SheetListRule } from '@colanwrite/shared/sheet'

interface Props {
  initial?: SheetListRule
  row: number
  rows: number
  apply: (rule: SheetListRule | null) => void
  close: (ok?: boolean) => void
}

export function SheetRuleEditor({ initial, row, rows, apply, close }: Props) {
  const [start, setStart] = useState(String((initial?.start ?? row) + 1))
  const [end, setEnd] = useState(String(initial ? initial.end + 1 : rows))
  const [options, setOptions] = useState(initial?.options.join('\n') ?? '')
  const [error, setError] = useState('')

  const save = (rule: SheetListRule | null) => {
    try {
      apply(rule)
      close(true)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法设置数据验证')
    }
  }

  return (
    <form className="sheet-rule-editor" onSubmit={event => {
      event.preventDefault()
      save({ start: Number(start) - 1, end: Number(end) - 1, options: options.split('\n').filter(s => s.trim()) })
    }}>
      <div className="sheet-rule-range">
        <label>起始行<input required type="number" min={1} max={rows} className="input"
          value={start} onChange={e => setStart(e.target.value)} /></label>
        <label>结束行<input required type="number" min={1} max={rows} className="input"
          value={end} onChange={e => setEnd(e.target.value)} /></label>
      </div>
      <label>下拉选项（每行一个）
        <textarea className="input" autoFocus rows={5} required value={options} maxLength={512}
          placeholder={'未开始\n进行中\n已完成'} onChange={e => setOptions(e.target.value)} />
      </label>
      {error && <p role="alert" className="field-error">{error}</p>}
      <div className="dialog-actions">
        {initial && <button type="button" className="sheet-btn sheet-btn-danger"
          onClick={() => save(null)}>移除规则</button>}
        <button type="button" className="sheet-btn" onClick={() => close()}>取消</button>
        <button className="sheet-btn sheet-btn-primary" type="submit">应用</button>
      </div>
    </form>
  )
}
