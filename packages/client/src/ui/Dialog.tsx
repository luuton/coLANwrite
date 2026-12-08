import {
  createContext, useCallback, useContext, useEffect, useRef, useState,
  type ReactNode,
} from 'react'

/**
 * 统一的应用内对话框，替代 window.confirm / prompt / alert。
 *
 * 为什么不用原生：
 * - 原生弹窗样式由浏览器决定，与界面割裂，演示时观感差
 * - 原生 prompt 在部分浏览器里被禁用（如移动端、部分嵌入式 WebView）
 * - 原生弹窗阻塞主线程，且无法定制按钮文案
 *
 * 用法：
 *   const dialog = useDialog()
 *   if (!(await dialog.confirm({ title: '关闭房间？', danger: true }))) return
 *   const name = await dialog.prompt({ title: '新标题', defaultValue: '旧标题' })
 */

export interface ConfirmOptions {
  title: string
  /** 补充说明，显示在标题下方 */
  description?: string
  confirmText?: string
  cancelText?: string
  /** 危险操作用红色确认按钮 */
  danger?: boolean
}

export interface PromptOptions {
  title: string
  description?: string
  defaultValue?: string
  placeholder?: string
  confirmText?: string
  cancelText?: string
  /** 输入为空时禁止确认 */
  requireNonEmpty?: boolean
  maxLength?: number
}

/**
 * 自定义内容对话框。
 * 用于需要「输入 + 校验 + 额外按钮」的复杂场景，
 * 避免为每个场景单独写一个弹窗组件。
 */
export interface CustomOptions {
  title: string
  description?: string
  /** 渲染内容；close 用于主动关闭（true 表示已提交） */
  render: (ctx: { close: (ok?: boolean) => void }) => ReactNode
}

type DialogState =
  | { kind: 'confirm'; opts: ConfirmOptions; resolve: (ok: boolean) => void }
  | { kind: 'prompt'; opts: PromptOptions; resolve: (value: string | null) => void }
  | { kind: 'alert'; opts: ConfirmOptions; resolve: (ok: boolean) => void }
  | { kind: 'custom'; opts: CustomOptions; resolve: (ok: boolean) => void }
  | null

export interface DialogApi {
  confirm: (opts: ConfirmOptions) => Promise<boolean>
  alert: (opts: ConfirmOptions) => Promise<void>
  prompt: (opts: PromptOptions) => Promise<string | null>
  /** 自定义内容；内容通过 ctx.close(true) 表示提交 */
  custom: (opts: CustomOptions) => Promise<boolean>
}

const DialogContext = createContext<DialogApi | null>(null)

/** 在组件内获取对话框 API */
export function useDialog(): DialogApi {
  const ctx = useContext(DialogContext)
  if (!ctx) throw new Error('useDialog 必须在 <DialogProvider> 内使用')
  return ctx
}

export function DialogProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<DialogState>(null)

  const confirm = useCallback((opts: ConfirmOptions): Promise<boolean> => {
    return new Promise((resolve) => setState({ kind: 'confirm', opts, resolve }))
  }, [])

  const alert = useCallback((opts: ConfirmOptions): Promise<void> => {
    return new Promise((resolve) => setState({ kind: 'alert', opts, resolve: () => resolve() }))
  }, [])

  const prompt = useCallback((opts: PromptOptions): Promise<string | null> => {
    return new Promise((resolve) => setState({ kind: 'prompt', opts, resolve }))
  }, [])

  const custom = useCallback((opts: CustomOptions): Promise<boolean> => {
    return new Promise((resolve) => setState({ kind: 'custom', opts, resolve }))
  }, [])

  const api: DialogApi = { confirm, alert, prompt, custom }

  const close = useCallback((ok: boolean, value?: string) => {
    setState((cur) => {
      if (!cur) return null
      if (cur.kind === 'prompt') cur.resolve(ok ? (value ?? '') : null)
      else cur.resolve(ok)
      return null
    })
  }, [])

  return (
    <DialogContext.Provider value={api}>
      {children}
      {state && <DialogView state={state} onClose={close} />}
    </DialogContext.Provider>
  )
}

interface DialogViewProps {
  state: NonNullable<DialogState>
  onClose: (ok: boolean, value?: string) => void
}

function DialogView({ state, onClose }: DialogViewProps) {
  const isPrompt = state.kind === 'prompt'
  const opts = state.opts
  const [value, setValue] = useState(isPrompt ? (opts as PromptOptions).defaultValue ?? '' : '')
  const inputRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)

  // 打开时聚焦：prompt 聚焦输入框并全选，confirm 聚焦确认按钮
  useEffect(() => {
    if (isPrompt) {
      inputRef.current?.focus()
      inputRef.current?.select()
    } else {
      confirmRef.current?.focus()
    }
  }, [isPrompt])

  // custom 模式由内容自己处理键盘，这里只保留 Esc 关闭
  useEffect(() => {
    if (state.kind === 'custom') {
      const onKey = (e: KeyboardEvent): void => {
        if (e.key === 'Escape') { e.preventDefault(); onClose(false) }
      }
      window.addEventListener('keydown', onKey)
      return () => window.removeEventListener('keydown', onKey)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose(false)
      } else if (e.key === 'Enter') {
        const p = isPrompt ? { ...(opts as PromptOptions), value } : null
        if (p && p.requireNonEmpty && !p.value.trim()) return
        e.preventDefault()
        onClose(true, isPrompt ? value : undefined)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isPrompt, opts, value, onClose])

  const promptOpts = isPrompt ? (opts as PromptOptions) : null
  const confirmOpts = !isPrompt ? (opts as ConfirmOptions) : null

  const confirmDisabled = promptOpts?.requireNonEmpty ? value.trim().length === 0 : false

  const confirmLabel = (opts as ConfirmOptions).confirmText
    ?? (state.kind === 'alert' ? '知道了' : '确定')
  const cancelLabel = (opts as ConfirmOptions).cancelText ?? '取消'

  return (
    <div
      className="dialog-backdrop"
      // 点击遮罩关闭（与原生行为一致的心理预期）
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(false) }}
    >
      <div
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dialog-title"
      >
        <h2 className="dialog-title" id="dialog-title">{opts.title}</h2>
        {opts.description && <p className="dialog-desc">{opts.description}</p>}

        {state.kind === 'custom' && (
          state.opts.render({ close: (ok) => onClose(ok ?? false) })
        )}

        {state.kind === 'custom' ? null : promptOpts && (
          <input
            ref={inputRef}
            className="dialog-input"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={promptOpts.placeholder}
            maxLength={promptOpts.maxLength ?? 80}
            aria-label={opts.title}
          />
        )}

        {state.kind !== 'custom' && (
          <div className="dialog-actions">
            {state.kind !== 'alert' && (
              <button type="button" className="btn-ghost dialog-cancel" onClick={() => onClose(false)}>
                {cancelLabel}
              </button>
            )}
            <button
              ref={confirmRef}
              type="button"
              className={confirmOpts?.danger ? 'btn-danger dialog-confirm' : 'btn-primary dialog-confirm'}
              disabled={confirmDisabled}
              onClick={() => onClose(true, isPrompt ? value : undefined)}
            >
              {confirmLabel}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
