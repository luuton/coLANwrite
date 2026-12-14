import { useState } from 'react'
import { TEMPLATES, type TemplateId } from './templates.ts'

interface TemplatePickerProps {
  initial: TemplateId
  onChange: (id: TemplateId) => void
  onCancel: () => void
  onConfirm: () => void
}

/**
 * 新建房间时的模板选择。
 *
 * 用卡片而不是下拉：卡片能直接展示每个模板包含哪些小节，
 * 用户不必先选再进去看。默认停在「空白」，与旧行为一致。
 */
export function TemplatePicker({ initial, onChange, onCancel, onConfirm }: TemplatePickerProps) {
  const [selected, setSelected] = useState<TemplateId>(initial)
  const choose = (id: TemplateId): void => {
    setSelected(id)
    onChange(id)
  }

  return (
    <div className="template-picker">
      <div className="template-grid" role="radiogroup" aria-label="文档模板">
        {TEMPLATES.map((template) => (
          <button
            key={template.id}
            type="button"
            role="radio"
            aria-checked={selected === template.id}
            className={selected === template.id ? 'template-card is-selected' : 'template-card'}
            onClick={() => choose(template.id)}
          >
            <span className="template-name">{template.name}</span>
            <span className="template-summary">{template.summary}</span>
            <span className="template-sections">
              {template.sections.length > 0 ? template.sections.join(' · ') : '不写入任何内容'}
            </span>
          </button>
        ))}
      </div>
      <p className="dialog-desc">
        模板只决定新房间的初始内容，进入后可以随时删改；已有内容的房间不会被套用。
      </p>
      <div className="dialog-actions">
        <button type="button" className="btn-ghost" onClick={onCancel}>取消</button>
        <button type="button" className="btn-primary" onClick={onConfirm}>创建房间</button>
      </div>
    </div>
  )
}
