import { Icon } from '../LobbyIcons.tsx'
import { useRef, useState, type FormEvent } from 'react'
import {
  COLLECT_MAX_COLUMNS, COLLECT_MAX_LABEL_LENGTH, COLLECT_MAX_OPTIONS,
  COLLECT_MAX_TITLE_LENGTH, DEFAULT_COLLECT_COLUMN_DRAFTS,
  collectColumnTypeLabel,
  type CollectColumnDraft, type CollectColumnType,
} from '@colanwrite/shared/collect'
import type { CollectFormCreateInput } from '../../api/forms.ts'

interface DraftColumn {
  key: number
  label: string
  type: CollectColumnType
  required: boolean
  optionsText: string
}

const COLUMN_TYPES: CollectColumnType[] = ['text', 'number', 'select', 'time']
const TITLE_FIELD_ID = 'collect-builder-title'
const ERROR_ID = 'collect-builder-error'
const PREVIEW_ID = 'collect-builder-preview'

interface BuilderLocalError {
  message: string
  fieldId?: string
}

function parseOptions(text: string): string[] {
  return text.split(/[\n,，]/).map((item) => item.trim()).filter((item) => item.length > 0)
}

export interface FormBuilderProps {
  busy: boolean
  error: string | null
  /** 从“新建房间”进入时预填的标题 */
  initialTitle?: string
  onCreate: (input: CollectFormCreateInput) => void | Promise<void>
}

export function FormBuilder({ busy, error, initialTitle, onCreate }: FormBuilderProps) {
  const nextKeyRef = useRef(0)
  const [title, setTitle] = useState(() => (initialTitle ?? '').trim().slice(0, COLLECT_MAX_TITLE_LENGTH))
  const [drafts, setDrafts] = useState<DraftColumn[]>(() => DEFAULT_COLLECT_COLUMN_DRAFTS.map((draft) => ({
    key: nextKeyRef.current++,
    label: draft.label,
    type: draft.type,
    required: draft.required === true,
    optionsText: (draft.options ?? []).join('\n'),
  })))
  const [localError, setLocalError] = useState<BuilderLocalError | null>(null)

  const showLocalError = (message: string, fieldId?: string): void => {
    setLocalError({ message, fieldId })
    if (fieldId) {
      window.setTimeout(() => document.getElementById(fieldId)?.focus(), 0)
    }
  }

  const updateDraft = (key: number, patch: Partial<DraftColumn>): void => {
    setDrafts((current) => current.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft)))
    setLocalError(null)
  }

  const addColumn = (): void => {
    if (drafts.length >= COLLECT_MAX_COLUMNS) return
    setDrafts((current) => [...current, {
      key: nextKeyRef.current++,
      label: '',
      type: 'text',
      required: false,
      optionsText: '',
    }])
    setLocalError(null)
  }

  const removeColumn = (key: number): void => {
    setDrafts((current) => (current.length <= 1 ? current : current.filter((draft) => draft.key !== key)))
    setLocalError(null)
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (busy) return
    const normalizedTitle = title.trim()
    if (!normalizedTitle) {
      showLocalError('请填写收集表标题', TITLE_FIELD_ID)
      return
    }
    if (normalizedTitle.length > COLLECT_MAX_TITLE_LENGTH) {
      showLocalError(`标题不能超过 ${COLLECT_MAX_TITLE_LENGTH} 个字符`, TITLE_FIELD_ID)
      return
    }
    if (drafts.length < 1) {
      showLocalError('至少需要一列')
      return
    }
    const columns: CollectColumnDraft[] = []
    for (let i = 0; i < drafts.length; i++) {
      const draft = drafts[i]!
      const label = draft.label.trim()
      if (!label) {
        showLocalError(`第 ${i + 1} 列缺少标题`, `collect-builder-label-${draft.key}`)
        return
      }
      const column: CollectColumnDraft = { label, type: draft.type, required: draft.required }
      if (draft.type === 'select') {
        const options = parseOptions(draft.optionsText)
        if (options.length < 1 || options.length > COLLECT_MAX_OPTIONS) {
          showLocalError(
            `第 ${i + 1} 列（${label}）需要 1-${COLLECT_MAX_OPTIONS} 个不重复选项`,
            `collect-builder-options-${draft.key}`,
          )
          return
        }
        column.options = options
      }
      columns.push(column)
    }
    setLocalError(null)
    void onCreate({ title: normalizedTitle, columns })
  }

  return (
    <form className="collect-builder" onSubmit={handleSubmit}>
      <section className="lobby-card builder-settings">
        <h2><Icon name="edit" />表单设置</h2>
        <label className="collect-builder-title">
          <span>标题</span>
          <input
            id={TITLE_FIELD_ID}
            className="input"
            value={title}
            onChange={(event) => { setTitle(event.target.value); setLocalError(null) }}
            maxLength={COLLECT_MAX_TITLE_LENGTH}
            placeholder="例如：周五社团活动报名"
            disabled={busy}
            aria-invalid={localError?.fieldId === TITLE_FIELD_ID ? true : undefined}
            aria-describedby={localError?.fieldId === TITLE_FIELD_ID ? ERROR_ID : undefined}
          />
        </label>

        <div className="collect-builder-columns-head">
          <span>填写列 <small>{drafts.length} / {COLLECT_MAX_COLUMNS}</small></span>
          <div className="collect-builder-head-actions">
            <a className="collect-builder-preview-link" href={`#${PREVIEW_ID}`}>查看预览</a>
            <button
              type="button"
              className="btn-ghost"
              onClick={addColumn}
              disabled={busy || drafts.length >= COLLECT_MAX_COLUMNS}
            >
              ＋ 添加列
            </button>
          </div>
        </div>

        <div className="collect-builder-columns">
          {drafts.map((draft, index) => (
            <div className="collect-builder-col" key={draft.key}>
              <span className="collect-builder-index">{index + 1}</span>
              <input
                id={`collect-builder-label-${draft.key}`}
                className="input collect-builder-label"
                value={draft.label}
                onChange={(event) => updateDraft(draft.key, { label: event.target.value })}
                maxLength={COLLECT_MAX_LABEL_LENGTH}
                placeholder="列标题"
                aria-label={`第 ${index + 1} 列标题`}
                disabled={busy}
                aria-invalid={localError?.fieldId === `collect-builder-label-${draft.key}` ? true : undefined}
                aria-describedby={localError?.fieldId === `collect-builder-label-${draft.key}` ? ERROR_ID : undefined}
              />
              <select
                className="input collect-builder-type"
                value={draft.type}
                onChange={(event) => {
                  const nextType = event.target.value as CollectColumnType
                  updateDraft(draft.key, {
                    type: nextType,
                    optionsText: nextType === 'select' && !draft.optionsText.trim()
                      ? '选项一\n选项二'
                      : draft.optionsText,
                  })
                }}
                aria-label={`第 ${index + 1} 列类型`}
                disabled={busy}
              >
                {COLUMN_TYPES.map((type) => (
                  <option key={type} value={type}>{collectColumnTypeLabel(type)}</option>
                ))}
              </select>
              <label className="collect-builder-required">
                <input
                  type="checkbox"
                  checked={draft.required}
                  onChange={(event) => updateDraft(draft.key, { required: event.target.checked })}
                  disabled={busy}
                />
                <span>必填</span>
              </label>
              <button
                type="button"
                className="collect-delete-btn"
                onClick={() => removeColumn(draft.key)}
                disabled={busy || drafts.length <= 1}
                aria-label={`移除第 ${index + 1} 列`}
              >
                移除
              </button>
              {draft.type === 'select' && (
                <textarea
                  id={`collect-builder-options-${draft.key}`}
                  className="input collect-builder-options"
                  value={draft.optionsText}
                  onChange={(event) => updateDraft(draft.key, { optionsText: event.target.value })}
                  placeholder={'每行一个选项，也可用逗号分隔\n例如：现场\n线上'}
                  rows={2}
                  aria-label={`第 ${index + 1} 列选项`}
                  disabled={busy}
                  aria-invalid={localError?.fieldId === `collect-builder-options-${draft.key}` ? true : undefined}
                  aria-describedby={localError?.fieldId === `collect-builder-options-${draft.key}` ? ERROR_ID : undefined}
                />
              )}
            </div>
          ))}
        </div>

        {(localError || error) && (
          <p className="field-error" role="alert" id={ERROR_ID}>{localError?.message ?? error}</p>
        )}
        <div className="collect-builder-actions">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? '正在创建…' : '创建收集表'}
          </button>
          <span className="collect-builder-hint">
            新建收集表后，提交结果默认仅你可见。
          </span>
        </div>
      </section>
      <aside id={PREVIEW_ID} className="builder-preview" aria-label="填写预览">
        <h2>填写预览 <span>共 {drafts.length} 项</span></h2>
        <div className="builder-sheet">
          <h3>{title.trim() || '未命名收集表'}</h3>
          {drafts.map((draft, index) => (
            <div key={draft.key}>
              <strong>
                {draft.label.trim() || `第 ${index + 1} 列`}
                {draft.required && <span aria-label="必填"> *</span>}
              </strong>
              <div className="builder-placeholder">
                {draft.type === 'select'
                  ? <><span>{parseOptions(draft.optionsText).join(' / ') || '请选择'}</span><Icon name="down" size={15} /></>
                  : draft.type === 'time' ? '-- : --' : `请输入${collectColumnTypeLabel(draft.type)}`}
              </div>
            </div>
          ))}
          <div>
            <strong>填写人（可选）</strong>
            <div className="builder-placeholder">匿名填写者</div>
          </div>
        </div>
      </aside>
    </form>
  )
}
