import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { validatePassword } from '@colanwrite/shared'
import { MAX_ENROLL_TITLE_LENGTH, normalizeEnrollTitle } from '@colanwrite/shared/enroll'
import { TEMPLATES, type TemplateId } from './templates.ts'
import { AppIcon, Icon } from './LobbyIcons.tsx'

/** 新建房间的选项：文档模板或局域网应用 */
export type NewRoomChoice = TemplateId | 'tool:collect' | 'tool:enroll' | 'tool:sheet'

const APP_TOOL_IDS: readonly NewRoomChoice[] = ['tool:collect', 'tool:enroll', 'tool:sheet']

export function isTemplateChoice(choice: NewRoomChoice): choice is TemplateId {
  return !APP_TOOL_IDS.includes(choice)
}

/** 确认时附带的创建参数：选课系统标题与房间是否不公开在列表 */
export interface NewRoomConfirmMeta {
  title?: string
  unlisted?: boolean
}

interface TemplatePickerProps {
  initial: NewRoomChoice
  password: string
  /** 选课系统标题输入框的初始值（由当前显示名推导） */
  defaultEnrollTitle?: string
  /** 收集表/选课系统依赖服务端，P2P 模式下禁用 */
  allowServerApps?: boolean
  /** 服务器模式才提供「不在房间列表中公开」选项 */
  allowUnlisted?: boolean
  onCancel: () => void
  onConfirm: (choice: NewRoomChoice, password: string, meta?: NewRoomConfirmMeta) => void
}

interface AppToolOption {
  id: 'tool:collect' | 'tool:enroll' | 'tool:sheet'
  name: string
  summary: string
}

const APP_TOOLS: readonly AppToolOption[] = [
  {
    id: 'tool:collect',
    name: '收集表',
    summary: '默认仅创建者可见全部内容与汇总；填写者只提交表单。',
  },
  {
    id: 'tool:enroll',
    name: '选课系统',
    summary: '创建者使用独立管理后台，学生端只显示名额与本人结果。',
  },
  {
    id: 'tool:sheet',
    name: '电子表格',
    summary: '新建可多人协作的电子表格，支持导入与导出 Excel。',
  },
]

/**
 * 新建房间时的选择器：保留原文档模板，同时加入「收集表」「选课系统」应用。
 * 默认停在「空白」，与旧行为一致。
 */
export function TemplatePicker({
  initial, password, defaultEnrollTitle, allowServerApps = true, allowUnlisted = true,
  onCancel, onConfirm,
}: TemplatePickerProps) {
  const [selected, setSelected] = useState<NewRoomChoice>(initial)
  const [secret, setSecret] = useState(password)
  const [unlisted, setUnlisted] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [enrollTitle, setEnrollTitle] = useState(defaultEnrollTitle ?? '')
  const [enrollError, setEnrollError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const enrollInputRef = useRef<HTMLInputElement>(null)
  const supportsPassword = isTemplateChoice(selected) || selected === 'tool:sheet'
  const selectChoice = (choice: NewRoomChoice): void => {
    setSelected(choice)
    setError(null)
    setEnrollError(null)
  }
  const confirm = (): void => {
    const value = supportsPassword ? secret.trim() : ''
    const message = value && validatePassword(value)
    if (message) {
      setError(message)
      inputRef.current?.focus()
      return
    }
    if (selected === 'tool:enroll') {
      const title = normalizeEnrollTitle(enrollTitle)
      if (!title) {
        setEnrollError(`系统标题需为 1-${MAX_ENROLL_TITLE_LENGTH} 个字符`)
        enrollInputRef.current?.focus()
        return
      }
      onConfirm(selected, '', { title })
      return
    }
    onConfirm(selected, value, supportsPassword && unlisted && allowUnlisted ? { unlisted: true } : undefined)
  }
  const confirmLabel = selected === 'tool:collect'
    ? '下一步：配置收集表'
    : selected === 'tool:enroll'
      ? '创建选课系统'
      : selected === 'tool:sheet'
        ? '创建电子表格'
        : '创建房间'
  const description = selected === 'tool:collect'
    ? '创建收集表时只需填写标题与列标题；管理权限保存在当前浏览器，填写者只会看到填写表单。'
    : selected === 'tool:enroll'
      ? '将创建一个独立的选课系统并保存管理权限到当前浏览器，随后进入管理后台添加课程；学生端不显示完整名单。'
      : selected === 'tool:sheet'
        ? '将创建一个可多人协作的电子表格，进入后可填写数据，并支持导入与导出 Excel 文件。'
        : '模板只决定新房间的初始内容，进入后可以随时修改；已有内容的房间不会被套用。'

  const templateIds = TEMPLATES.map((template) => template.id)
  const enabledToolIds = APP_TOOLS.filter((tool) => {
    const requiresServer = tool.id === 'tool:collect' || tool.id === 'tool:enroll'
    return !(requiresServer && !allowServerApps)
  }).map((tool) => tool.id)
  const templateRovingId = templateIds.includes(selected as TemplateId) ? selected : templateIds[0]
  const toolRovingId = enabledToolIds.includes(selected as (typeof enabledToolIds)[number])
    ? selected
    : enabledToolIds[0]

  const handleGroupKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>, ids: readonly NewRoomChoice[]): void => {
    const target = event.target
    if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'radio') return
    const currentId = target.dataset.choice as NewRoomChoice | undefined
    const currentIndex = currentId ? ids.indexOf(currentId) : -1
    if (currentIndex < 0 || ids.length === 0) return
    let nextIndex = -1
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (currentIndex + 1) % ids.length
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (currentIndex - 1 + ids.length) % ids.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = ids.length - 1
    if (nextIndex < 0) return
    event.preventDefault()
    const nextId = ids[nextIndex]!
    selectChoice(nextId)
    for (const button of event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')) {
      if (button.dataset.choice === nextId) {
        button.focus()
        break
      }
    }
  }

  return (
    <div className="template-picker">
      <button type="button" className="picker-close" aria-label="关闭模板选择" onClick={onCancel}><Icon name="close" /></button>
      <span className="template-tool-heading">文档模板</span>
      <div className="template-grid" role="radiogroup" aria-label="文档模板"
        onKeyDown={(event) => handleGroupKeyDown(event, templateIds)}>
        {TEMPLATES.map((template) => (
          <button
            key={template.id}
            type="button"
            role="radio"
            aria-checked={selected === template.id}
            tabIndex={template.id === templateRovingId ? 0 : -1}
            data-choice={template.id}
            className={selected === template.id ? 'template-card is-selected' : 'template-card'}
            onClick={() => selectChoice(template.id)}
          >
            <span className="template-name"><Icon name={template.id === 'blank' ? 'add' : template.id === 'minutes' ? 'guide' : template.id === 'todo' ? 'collect' : 'pulse'} />{template.name}</span>
            <span className="template-summary">{template.summary}</span>
          </button>
        ))}
      </div>
      <div className="template-tool-section">
        <span className="template-tool-heading">局域网应用</span>
        <div className="template-grid template-tool-grid" role="radiogroup" aria-label="局域网应用"
          onKeyDown={(event) => handleGroupKeyDown(event, enabledToolIds)}>
          {APP_TOOLS.map((tool) => {
            const requiresServer = tool.id === 'tool:collect' || tool.id === 'tool:enroll'
            const disabled = requiresServer && !allowServerApps
            return (
              <button
                key={tool.id}
                type="button"
                role="radio"
                aria-checked={selected === tool.id}
                tabIndex={tool.id === toolRovingId ? 0 : -1}
                data-choice={tool.id}
                aria-disabled={disabled || undefined}
                disabled={disabled}
                title={disabled ? '仅服务器模式可用，请先在工作台切换到服务器模式' : undefined}
                className={selected === tool.id ? 'template-card template-tool-card is-selected' : 'template-card template-tool-card'}
                onClick={() => selectChoice(tool.id)}
              >
                <span className="template-name"><AppIcon kind={tool.id === 'tool:collect' ? 'collect' : tool.id === 'tool:enroll' ? 'enroll' : 'sheet'} size={28} />{tool.name}{disabled ? '（仅服务器模式）' : ''}</span>
                <span className="template-summary">{tool.summary}</span>
              </button>
            )
          })}
        </div>
      </div>
      <p className="dialog-desc">{description}</p>
      {selected === 'tool:enroll' && (
        <>
          <label className="create-secret">
            <Icon name="edit" size={16} />系统标题
            <input ref={enrollInputRef} className="dialog-input" value={enrollTitle}
              maxLength={MAX_ENROLL_TITLE_LENGTH} autoComplete="off"
              aria-invalid={!!enrollError} aria-describedby={enrollError ? 'enroll-title-error' : undefined}
              onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) confirm() }}
              onChange={event => { setEnrollTitle(event.target.value); setEnrollError(null) }}
              placeholder={`1-${MAX_ENROLL_TITLE_LENGTH} 个字符`} />
          </label>
          {enrollError && <p className="field-error" id="enroll-title-error" role="alert">{enrollError}</p>}
        </>
      )}
      {supportsPassword && (
        <label className="create-secret">
          <Icon name="lock" size={16} />新房间口令
          <input type="password" ref={inputRef} className="dialog-input" value={secret} autoComplete="new-password"
            aria-invalid={!!error} aria-describedby={error ? 'new-room-password-error' : undefined}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) confirm() }}
            onChange={event => { setSecret(event.target.value); setError(null) }} placeholder="至少 8 个字符，留空则公开" />
        </label>
      )}
      {supportsPassword && error && <p className="field-error" id="new-room-password-error" role="alert">{error}</p>}
      {supportsPassword && allowUnlisted && (
        <label className="create-visibility">
          <input type="checkbox" checked={unlisted} onChange={event => setUnlisted(event.target.checked)} />
          <span>不在房间列表中公开</span>
          <small>仅凭短码或邀请链接加入</small>
        </label>
      )}
      <div className="dialog-actions">
        <button type="button" className="btn-ghost" onClick={onCancel}>取消</button>
        <button type="button" className="btn-primary" onClick={confirm}>{confirmLabel}</button>
      </div>
    </div>
  )
}
