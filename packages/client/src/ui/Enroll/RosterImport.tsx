import { useState, type ChangeEvent } from 'react'
import { parseRosterRows, readRosterFile } from './parseRoster.ts'

interface Props {
  disabled: boolean
  pattern: string
  onApply: (text: string) => void
}

export function RosterImport({ disabled, pattern, onApply }: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [preview, setPreview] = useState<ReturnType<typeof parseRosterRows> | null>(null)

  async function pick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setBusy(true)
    setPreview(null)
    setError('')
    try {
      setPreview(parseRosterRows(await readRosterFile(file), pattern))
    } catch (e) {
      setError(e instanceof Error ? e.message : '名单解析失败，请检查文件。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="enroll-roster-import">
      <div className="enroll-rule-actions">
        <label className="btn-secondary">
          {busy ? '读取中…' : '导入班级名单'}
          <input type="file" aria-label="导入班级名单" accept=".xlsx,.csv"
            disabled={busy || disabled} onChange={event => void pick(event)} />
        </label>
        <span className="enroll-hint">Excel 或 CSV，首行包含「学号」。只读取首张表，原文件留在本机。</span>
      </div>
      {error && <p className="field-error" role="alert">{error}</p>}
      {preview && (
        <div className="enroll-roster-preview">
          <strong>共 {preview.ids.length} 个学号，已去重 {preview.duplicates} 项</strong>
          <p>{preview.ids.slice(0, 5).join('、')}{preview.ids.length > 5 ? ' …' : ''}</p>
          {preview.numeric > 0 && <p>发现数字单元格，前导零可能丢失。请核对学号或将原列改为文本。</p>}
          <p>下方操作会替换文本框内容。点击「保存校验规则」后才会更新服务器名单。</p>
          <div className="enroll-rule-actions">
            <button type="button" className="btn-primary" disabled={disabled}
              onClick={() => { onApply(preview.ids.join('\n')); setPreview(null) }}>填入允许名单</button>
            <button type="button" className="btn-ghost" onClick={() => setPreview(null)}>取消导入</button>
          </div>
        </div>
      )}
    </div>
  )
}
