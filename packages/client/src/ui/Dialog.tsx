import {
  createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'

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

interface DialogCommonOptions {
  /**
   * 点击遮罩是否关闭。
   * prompt / custom 涉及已输入内容，默认不关闭；confirm / alert 默认关闭。
   */
  closeOnBackdrop?: boolean
  /** 按 Esc 是否关闭（输入法组合输入期间始终忽略 Esc） */
  closeOnEscape?: boolean
}

export interface ConfirmOptions extends DialogCommonOptions {
  title: string
  /** 补充说明，显示在标题下方 */
  description?: string
  confirmText?: string
  cancelText?: string
  /** 危险操作用红色确认按钮，默认焦点放到“取消” */
  danger?: boolean
}

export interface PromptOptions extends DialogCommonOptions {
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
export interface CustomOptions extends DialogCommonOptions {
  title: string
  description?: string
  /** 渲染内容；close 用于主动关闭（true 表示已提交） */
  render: (ctx: { close: (ok?: boolean) => void }) => ReactNode
}

type DialogState =
  | { id: number; kind: 'confirm'; opts: ConfirmOptions; resolve: (ok: boolean) => void }
  | { id: number; kind: 'prompt'; opts: PromptOptions; resolve: (value: string | null) => void }
  | { id: number; kind: 'alert'; opts: ConfirmOptions; resolve: (ok: boolean) => void }
  | { id: number; kind: 'custom'; opts: CustomOptions; resolve: (ok: boolean) => void }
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

function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229
}

export function DialogProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<DialogState>(null)
  const activeRef = useRef<DialogState>(null)
  const queueRef = useRef<NonNullable<DialogState>[]>([])
  const nextIdRef = useRef(1)

  const show = useCallback((request: Omit<NonNullable<DialogState>, 'id'>): void => {
    const next = { ...request, id: nextIdRef.current++ } as NonNullable<DialogState>
    if (activeRef.current) {
      // 已有对话框时进入队列，避免覆盖前一个 state 导致旧 Promise 永不 resolve。
      queueRef.current.push(next)
      return
    }
    activeRef.current = next
    setState(next)
  }, [])

  const confirm = useCallback((opts: ConfirmOptions): Promise<boolean> => {
    return new Promise((resolve) => show({ kind: 'confirm', opts, resolve }))
  }, [show])

  const alert = useCallback((opts: ConfirmOptions): Promise<void> => {
    return new Promise((resolve) => show({ kind: 'alert', opts, resolve: () => resolve() }))
  }, [show])

  const prompt = useCallback((opts: PromptOptions): Promise<string | null> => {
    return new Promise((resolve) => show({ kind: 'prompt', opts, resolve }))
  }, [show])

  const custom = useCallback((opts: CustomOptions): Promise<boolean> => {
    return new Promise((resolve) => show({ kind: 'custom', opts, resolve }))
  }, [show])

  const api = useMemo<DialogApi>(() => ({ confirm, alert, prompt, custom }), [confirm, alert, prompt, custom])

  const close = useCallback((ok: boolean, value?: string) => {
    const current = activeRef.current
    if (!current) return
    activeRef.current = null
    if (current.kind === 'prompt') current.resolve(ok ? (value ?? '') : null)
    else current.resolve(ok)
    const next = queueRef.current.shift() ?? null
    activeRef.current = next
    setState(next)
  }, [])

  return (
    <DialogContext.Provider value={api}>
      {children}
      {state && createPortal(
        <DialogView key={state.id} state={state} onClose={close} />,
        document.body,
      )}
    </DialogContext.Provider>
  )
}

interface DialogViewProps {
  state: NonNullable<DialogState>
  onClose: (ok: boolean, value?: string) => void
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
    .filter((el) => !el.hasAttribute('inert') && el.getAttribute('aria-hidden') !== 'true')
}

function focusElement(el: HTMLElement | null): boolean {
  if (!el) return false
  el.focus()
  return document.activeElement === el
}

function DialogView({ state, onClose }: DialogViewProps) {
  const isPrompt = state.kind === 'prompt'
  const opts = state.opts
  const [value, setValue] = useState(isPrompt ? (opts as PromptOptions).defaultValue ?? '' : '')
  const inputRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const descriptionId = useId()

  const promptOpts = isPrompt ? (opts as PromptOptions) : null
  const confirmOpts = !isPrompt ? (opts as ConfirmOptions) : null

  const confirmDisabled = promptOpts?.requireNonEmpty ? value.trim().length === 0 : false

  const confirmLabel = (opts as ConfirmOptions).confirmText
    ?? (state.kind === 'alert' ? '知道了' : '确定')
  const cancelLabel = (opts as ConfirmOptions).cancelText ?? '取消'

  const closeOnBackdrop = opts.closeOnBackdrop ?? (state.kind === 'confirm' || state.kind === 'alert')
  const closeOnEscape = opts.closeOnEscape ?? true

  // 模态焦点管理、背景 inert、滚动锁与键盘处理
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = document.getElementById('root')
    const previousOverflow = document.body.style.overflow
    if (root) {
      root.setAttribute('inert', '')
      root.setAttribute('aria-hidden', 'true')
    }
    document.body.style.overflow = 'hidden'

    const dialog = dialogRef.current
    if (dialog) {
      const target = isPrompt
        ? inputRef.current
        : state.kind === 'confirm' && confirmOpts?.danger
          ? cancelRef.current
          : state.kind === 'alert' || state.kind === 'confirm'
            ? confirmRef.current
            : dialog.querySelector<HTMLElement>('[role="radiogroup"] [aria-checked="true"]')
              ?? getFocusableElements(dialog)[0] ?? dialog
      if (!focusElement(target)) {
        dialog.focus()
        if (isPrompt && inputRef.current) {
          inputRef.current.focus()
          inputRef.current.select()
        }
      } else if (isPrompt) {
        inputRef.current?.select()
      }
    }

    const onKey = (event: KeyboardEvent): void => {
      if (isImeComposing(event)) return
      if (event.key === 'Escape') {
        if (!closeOnEscape) return
        event.preventDefault()
        event.stopPropagation()
        onClose(false)
        return
      }
      if (event.key === 'Tab') {
        const container = dialogRef.current
        if (!container) return
        const focusable = getFocusableElements(container)
        if (focusable.length === 0) {
          event.preventDefault()
          container.focus()
          return
        }
        const first = focusable[0]!
        const last = focusable[focusable.length - 1]!
        const active = document.activeElement
        if (event.shiftKey) {
          if (active === first || !container.contains(active)) {
            event.preventDefault()
            last.focus()
          }
        } else if (active === last || !container.contains(active)) {
          event.preventDefault()
          first.focus()
        }
      }
    }
    // capture 阶段处理：模态打开时优先于页面级快捷键，避免 Esc 同时关闭背景查找/跟随等。
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      if (root) {
        root.removeAttribute('inert')
        root.removeAttribute('aria-hidden')
      }
      document.body.style.overflow = previousOverflow
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
    }
  // 仅随对话框实例挂载/卸载执行；内容变化不应重建焦点。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.id])

  const handleConfirm = (): void => {
    if (confirmDisabled) return
    onClose(true, isPrompt ? value : undefined)
  }

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) onClose(false)
      }}
    >
      <div
        ref={dialogRef}
        className="dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={opts.description ? descriptionId : undefined}
        tabIndex={-1}
      >
        <h2 className="dialog-title" id={titleId}>{opts.title}</h2>
        {opts.description && <p className="dialog-desc" id={descriptionId}>{opts.description}</p>}

        {state.kind === 'custom' && (
          state.opts.render({ close: (ok) => onClose(ok ?? false) })
        )}

        {state.kind === 'custom' ? null : (
          <form
            className="dialog-form"
            onSubmit={(e) => {
              e.preventDefault()
              handleConfirm()
            }}
          >
            {promptOpts && (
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

            <div className="dialog-actions">
              {state.kind !== 'alert' && (
                <button
                  ref={cancelRef}
                  type="button"
                  className="btn-ghost dialog-cancel"
                  onClick={() => onClose(false)}
                >
                  {cancelLabel}
                </button>
              )}
              <button
                ref={confirmRef}
                type="submit"
                className={confirmOpts?.danger ? 'btn-danger dialog-confirm' : 'btn-primary dialog-confirm'}
                disabled={confirmDisabled}
                onClick={(e) => {
                  // type=submit 已在表单 onSubmit 统一处理；阻止外层重复触发。
                  e.preventDefault()
                  handleConfirm()
                }}
              >
                {confirmLabel}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}
