import { useEffect, useState, type FormEvent } from 'react'
import {
  COLLECT_MAX_TEXT_LENGTH, collectColumnTypeLabel, parseCollectCellInput,
  type CollectColumn, type CollectPublicForm, type CollectSubmitResult,
} from '@colanwrite/shared/collect'
import { FormApiError, submitFormResponse } from '../../api/forms.ts'
import { BrandMark } from '../BrandMark.tsx'
import { SiteFooter } from '../SiteFooter.tsx'
import { withBackendQuery } from '../navigation.ts'

export interface CollectFillPageProps {
  form: CollectPublicForm
  defaultAuthor: string
  onExit: () => void
}

function fieldErrorText(err: unknown): string {
  if (err instanceof FormApiError) {
    if (err.status === 404) return '收集表不存在或已失效'
    return err.message
  }
  if (err instanceof DOMException && err.name === 'AbortError') return '请求超时，请稍后重试'
  return err instanceof Error ? err.message : String(err)
}

function formatSubmittedAt(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 每次提交尝试的幂等令牌：网络重试复用同一令牌，服务端不会重复写入 */
function createSubmitToken(): string {
  try {
    const cryptoObj = globalThis.crypto
    if (cryptoObj && typeof cryptoObj.randomUUID === 'function') return cryptoObj.randomUUID()
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
      const bytes = new Uint8Array(16)
      cryptoObj.getRandomValues(bytes)
      return 't-' + [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
    }
  } catch { /* 回退到非加密随机令牌 */ }
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
}

/** 填写者页面：只展示表头字段与提交表单，不连接 Y.Doc、不展示行内容/汇总。 */
export function CollectFillPage({ form, defaultAuthor, onExit }: CollectFillPageProps) {
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [author, setAuthor] = useState(defaultAuthor)
  const [busy, setBusy] = useState(false)
  const [submitted, setSubmitted] = useState<CollectSubmitResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [clientToken, setClientToken] = useState(createSubmitToken)
  const [now, setNow] = useState(() => Date.now())
  const [serverUnavailable, setServerUnavailable] = useState<string | null>(null)

  const status = form.status ?? 'open'
  const deadlineAt = form.deadlineAt ?? null
  const deadlinePassed = deadlineAt !== null && now >= deadlineAt
  const unavailableMessage = serverUnavailable ?? (status === 'archived'
    ? '该收集表已归档，不再接受填写。'
    : status === 'closed'
      ? '该收集表已关闭，不再接受填写。'
      : deadlinePassed
        ? '该收集表已过截止时间，不再接受填写。'
        : null)
  const unavailable = unavailableMessage !== null
  const locked = busy || unavailable

  // 到达截止时间后自动切换到“已截止”不可填写状态
  useEffect(() => {
    if (deadlineAt === null || status !== 'open') return
    const delay = deadlineAt - Date.now()
    if (delay <= 0) {
      if (now <= deadlineAt) setNow(Date.now())
      return
    }
    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.min(delay + 20, 2_147_483_647),
    )
    return () => window.clearTimeout(timer)
  }, [deadlineAt, status, now])

  const updateAnswer = (columnId: string, value: string): void => {
    setAnswers((current) => ({ ...current, [columnId]: value }))
    setFieldErrors((current) => {
      if (!current[columnId]) return current
      const next = { ...current }
      delete next[columnId]
      return next
    })
    setError(null)
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busy || unavailable) return
    const nextErrors: Record<string, string> = {}
    for (const column of form.columns) {
      const parsed = parseCollectCellInput(column, answers[column.id] ?? '')
      if (!parsed.ok) { nextErrors[column.id] = parsed.error ?? '输入不合法'; continue }
      const value = parsed.value
      const empty = value === null || (typeof value === 'string' && value.trim() === '')
      if (column.required && empty) nextErrors[column.id] = '此处为必填'
    }
    if (Object.keys(nextErrors).length > 0) {
      setFieldErrors(nextErrors)
      setError('请检查标红的字段后再提交')
      return
    }
    setBusy(true)
    setError(null)
    try {
      // 同一填写尝试的网络重试复用 clientToken；成功前不更换
      const result = await submitFormResponse(form.id, { answers, author: author.trim(), clientToken })
      setSubmitted(result)
    } catch (err) {
      if (err instanceof FormApiError && err.status === 409) {
        setServerUnavailable('该收集表已停止收集或已过截止时间，不再接受填写；请刷新页面确认。')
      }
      setError(fieldErrorText(err))
    } finally {
      setBusy(false)
    }
  }

  const handleAgain = (): void => {
    setAnswers({})
    setFieldErrors({})
    setError(null)
    setSubmitted(null)
    setClientToken(createSubmitToken())
  }

  const renderField = (column: CollectColumn) => {
    const value = answers[column.id] ?? ''
    const errorText = fieldErrors[column.id]
    const common = {
      className: errorText ? 'input collect-fill-input is-invalid' : 'input collect-fill-input',
      id: `fill-${column.id}`,
      disabled: locked,
      'aria-invalid': errorText ? true : undefined,
      'aria-describedby': errorText ? `fill-error-${column.id}` : undefined,
    }
    if (column.type === 'select') {
      return (
        <select {...common} value={value} onChange={(event) => updateAnswer(column.id, event.target.value)}>
          <option value="">请选择</option>
          {(column.options ?? []).map((option) => (
            <option key={option} value={option}>{option}</option>
          ))}
        </select>
      )
    }
    if (column.type === 'time') {
      return (
        <input {...common} type="datetime-local" value={value}
          onChange={(event) => updateAnswer(column.id, event.target.value)} />
      )
    }
    if (column.type === 'number') {
      return (
        <input {...common} type="text" inputMode="decimal" value={value}
          onChange={(event) => updateAnswer(column.id, event.target.value)}
          placeholder="请输入数字" autoComplete="off" />
      )
    }
    return (
      <input {...common} type="text" value={value}
        onChange={(event) => updateAnswer(column.id, event.target.value)}
        maxLength={COLLECT_MAX_TEXT_LENGTH} autoComplete="off" />
    )
  }

  return (
    <div className="collect-page collect-fill-page">
      <header className="collect-page-head">
        <button type="button" className="collect-back-link" onClick={onExit}>← 收集表入口</button>
        <div className="collect-page-title">
          <a className="collect-brand-link" href={withBackendQuery('/')} aria-label="coLANwrite 主页" title="返回主页">
            <BrandMark size={30} />
          </a>
          <h1>{form.title}</h1>
        </div>
        <p className="collect-page-lead">
          <span className="collect-fill-badge">填写表单</span>
          {' '}只需填写以下内容；你的提交仅创建者可见，不会展示他人填写内容或汇总。
        </p>
        {(status !== 'open' || deadlineAt !== null) && (
          <p className="collect-page-lead collect-fill-deadline">
            <span>状态：{status === 'open' ? '开放中' : status === 'closed' ? '已关闭' : '已归档'}</span>
            {deadlineAt !== null && (
              <span> · 截止时间：{formatSubmittedAt(deadlineAt)}</span>
            )}
          </p>
        )}
      </header>

      {submitted ? (
        <section className="lobby-card collect-fill-card collect-fill-success" aria-live="polite">
          <h2>提交成功</h2>
          <p>感谢填写，内容已记录并仅对创建者可见。</p>
          <p className="collect-muted">
            提交时间：{formatSubmittedAt(submitted.createdAt)}
          </p>
          <div className="collect-state-actions">
            <button type="button" className="btn btn-primary" onClick={handleAgain}>再填一份</button>
            <a className="btn btn-ghost" href={withBackendQuery('/')}>返回大厅</a>
          </div>
        </section>
      ) : (
        <section className="lobby-card collect-fill-card">
          {unavailableMessage && (
            <p className="collect-alert is-error" role="alert">{unavailableMessage}</p>
          )}
          <form className="collect-fill-form" onSubmit={(event) => void handleSubmit(event)} noValidate>
            <div className="collect-fill-fields">
              {form.columns.map((column) => {
                const errorText = fieldErrors[column.id]
                return (
                  <div className="collect-fill-field" key={column.id}>
                    <label htmlFor={`fill-${column.id}`} className="collect-fill-label">
                      <span>{column.label}</span>
                      {column.required && <span className="collect-required" title="必填">*</span>}
                      <span className="collect-col-type">{collectColumnTypeLabel(column.type)}</span>
                    </label>
                    {renderField(column)}
                    {errorText && (
                      <p className="field-error collect-fill-field-error" id={`fill-error-${column.id}`}>
                        {errorText}
                      </p>
                    )}
                  </div>
                )
              })}
              <div className="collect-fill-field">
                <label htmlFor="fill-author" className="collect-fill-label">
                  <span>填写人（可选）</span>
                </label>
                <input id="fill-author" className="input collect-fill-input" value={author}
                  onChange={(event) => setAuthor(event.target.value)} maxLength={64}
                  placeholder="匿名填写者" disabled={locked} autoComplete="off" />
              </div>
            </div>
            {error && <p className="field-error" role="alert">{error}</p>}
            <div className="collect-fill-actions">
              <button type="submit" className="btn btn-primary" disabled={locked}>
                {busy ? '正在提交…' : unavailable ? '已停止收集' : '提交填写'}
              </button>
              <span className="collect-builder-hint">
                短码 {form.id} · 共 {form.columns.length} 项
              </span>
            </div>
          </form>
        </section>
      )}

      <SiteFooter />
    </div>
  )
}
