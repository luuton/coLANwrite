import { useEffect, useRef, useState, type FormEvent } from 'react'
import { rememberOwnedFeature } from '@colanwrite/shared/ownedFeatures'
import {
  OWNER_TRANSFER_CODE_LENGTH, OWNER_TRANSFER_TTL_MS,
  formatOwnerTransferCode, normalizeOwnerTransferCode, ownerTransferErrorText,
  type OwnerTransferCreateResponse, type OwnerTransferKind, type OwnerTransferRedeemResponse,
} from '@colanwrite/shared/ownerTransfer'
import {
  createOwnerTransfer, redeemOwnerTransfer,
} from '../api/ownerTransfer.ts'

function formatExpiryTime(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function statusOf(error: unknown): number | null {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status
    if (typeof status === 'number') return status
  }
  return null
}

function rememberAndRedirect(result: OwnerTransferRedeemResponse): void {
  rememberOwnedFeature(result.kind, {
    id: result.id,
    token: result.ownerToken,
    title: result.title,
    createdAt: result.createdAt,
  })
  if (result.kind === 'enroll') {
    window.location.assign(`/enroll/admin?system=${encodeURIComponent(result.id)}`)
  } else {
    window.location.assign(`/collect?form=${encodeURIComponent(result.id)}`)
  }
}

/** 复制到剪贴板：优先 Clipboard API，失败时回退到临时 textarea + execCommand */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* 继续尝试旧式回退 */ }
  try {
    if (typeof document === 'undefined') return false
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '-1000px'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

export interface OwnerTransferRedeemFormProps {
  /** 输入框 id 前缀，便于页面上有多个表单时保持唯一 */
  idPrefix: string
  disabled?: boolean
  note?: string
}

/**
 * 「使用转移码导入」表单：兑换一次性转移码、记住轮换后的新凭证并跳转到对应管理页面。
 * 不提供任何后门：只有持有原设备生成的转移码才能取得管理权限。
 */
export function OwnerTransferRedeemForm({ idPrefix, disabled = false, note }: OwnerTransferRedeemFormProps) {
  const [codeInput, setCodeInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputId = `${idPrefix}-transfer-code`
  const hintId = `${idPrefix}-transfer-code-hint`
  const errorId = `${idPrefix}-transfer-code-error`

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busy || disabled) return
    const normalized = normalizeOwnerTransferCode(codeInput)
    if (normalized === null) {
      setError(`请输入有效的 ${OWNER_TRANSFER_CODE_LENGTH} 位转移码（字母与数字，可含空格或短横线）`)
      return
    }
    setBusy(true)
    setError(null)
    try {
      const result = await redeemOwnerTransfer(normalized)
      rememberAndRedirect(result)
    } catch (err) {
      setError(ownerTransferErrorText(err))
      setBusy(false)
    }
  }

  const describedBy = error ? `${hintId} ${errorId}` : hintId

  return (
    <form onSubmit={(event) => void handleSubmit(event)} noValidate style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <label
        htmlFor={inputId}
        style={{ fontSize: '0.75rem', fontWeight: 600, color: 'var(--text-muted)' }}
      >
        一次性转移码
      </label>
      <div className="collect-join-row">
        <input
          id={inputId}
          className="input room-input"
          value={codeInput}
          onChange={(event) => { setCodeInput(event.target.value); setError(null) }}
          placeholder="XXXX-XXXX-XXXX"
          maxLength={32}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          disabled={busy || disabled}
          aria-invalid={error ? 'true' : 'false'}
          aria-describedby={describedBy}
          style={{ fontFamily: 'var(--font-mono)', letterSpacing: '0.06em', textTransform: 'uppercase' }}
        />
        <button
          type="submit"
          className="btn-primary"
          disabled={busy || disabled || !codeInput.trim()}
        >
          {busy ? '正在导入…' : '使用转移码导入'}
        </button>
      </div>
      <p id={hintId} className="collect-muted" style={{ margin: 0 }}>
        {note ?? '在原设备的管理后台生成 12 位一次性转移码，输入后即可在本浏览器继续管理原收集表或选课系统。'}
      </p>
      {error && (
        <p id={errorId} className="field-error" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
    </form>
  )
}

interface TransferCodeCardProps {
  code: string
  expiresAt: number
  onClose: () => void
}

function TransferCodeCard({ code, expiresAt, onClose }: TransferCodeCardProps) {
  const normalized = normalizeOwnerTransferCode(code)
  const displayCode = normalized ? formatOwnerTransferCode(normalized) : code
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const timerRef = useRef<number | undefined>(undefined)
  const ttlMinutes = Math.round(OWNER_TRANSFER_TTL_MS / 60_000)

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
  }, [])

  const handleCopy = async (): Promise<void> => {
    const ok = await copyToClipboard(displayCode)
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
    if (ok) {
      setCopied(true)
      setCopyError(null)
      timerRef.current = window.setTimeout(() => setCopied(false), 2500)
    } else {
      setCopied(false)
      setCopyError('复制失败，请手动选中上方转移码后复制')
    }
  }

  return (
    <div
      role="group"
      aria-label="一次性转移码"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 12,
        border: '1px solid var(--border-strong)',
        borderRadius: 'var(--radius-sm)',
        background: 'var(--bg)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <code
          aria-label="转移码"
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: '1.05rem',
            fontWeight: 700,
            letterSpacing: '0.08em',
            padding: '6px 10px',
            border: '1px solid var(--border)',
            borderRadius: 'var(--radius-sm)',
            background: 'var(--surface)',
            color: 'var(--text)',
            userSelect: 'all',
            overflowWrap: 'anywhere',
          }}
        >
          {displayCode}
        </code>
        <button type="button" className="btn-secondary" onClick={() => void handleCopy()}>
          {copied ? '已复制' : '复制转移码'}
        </button>
        <button type="button" className="btn-ghost" onClick={onClose}>
          关闭
        </button>
      </div>
      <p className="collect-muted" style={{ margin: 0 }}>
        有效期至 <strong>{formatExpiryTime(expiresAt)}</strong>（生成后约 {ttlMinutes} 分钟内有效，仅可使用一次）。
        关闭面板仅隐藏显示，未使用的转移码在有效期内仍有效。
      </p>
      {copyError && <p className="field-error" role="alert" style={{ margin: 0 }}>{copyError}</p>}
      <p
        role="note"
        style={{
          margin: 0,
          padding: '8px 10px',
          border: '1px solid #fde68a',
          borderRadius: 'var(--radius-sm)',
          background: '#fffbeb',
          color: '#92400e',
          fontSize: '0.75rem',
          lineHeight: 1.55,
        }}
      >
        警告：转移码仅可使用一次，{ttlMinutes} 分钟后自动失效；兑换成功后会立即更换管理凭证，旧设备保存的凭证随即失效。
        如果仍要在旧设备上管理，需要由新凭证持有者再生成一个转移码并在旧设备导入。
        请勿分享给不信任的人，也不要通过公开渠道发送。
      </p>
    </div>
  )
}

export interface OwnerTransferGeneratorProps {
  kind: OwnerTransferKind
  id: string
  ownerToken: string
  /** 紧凑条状布局（用于收集表工作区上方） */
  compact?: boolean
  buttonLabel?: string
  /** 401/403 时通知调用方当前凭证已失效（由调用方展示提示，本组件不再重复显示） */
  onAuthError?: (message: string) => void
}

/**
 * 由当前持有者生成一次性转移码的面板/按钮。
 * 需要当前有效的 ownerToken；生成后展示格式化转移码、过期时间、复制与安全警告。
 */
export function OwnerTransferGenerator({
  kind, id, ownerToken, compact = false, buttonLabel, onAuthError,
}: OwnerTransferGeneratorProps) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [created, setCreated] = useState<OwnerTransferCreateResponse | null>(null)
  const label = buttonLabel ?? (kind === 'enroll' ? '转移管理权限' : '生成转移码')

  const handleGenerate = async (): Promise<void> => {
    if (busy || !ownerToken) return
    setBusy(true)
    setError(null)
    try {
      const result = await createOwnerTransfer(kind, id, ownerToken)
      setCreated(result)
    } catch (err) {
      const message = ownerTransferErrorText(err)
      const status = statusOf(err)
      if ((status === 401 || status === 403) && onAuthError) onAuthError(message)
      else setError(message)
      setCreated(null)
    } finally {
      setBusy(false)
    }
  }

  const generateButton = !created ? (
    <button
      type="button"
      className="btn-secondary"
      onClick={() => void handleGenerate()}
      disabled={busy || !ownerToken}
    >
      {busy ? '正在生成…' : label}
    </button>
  ) : null

  return (
    <section
      className="lobby-card"
      aria-label="管理权限转移"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: compact ? '10px 14px' : '14px 16px',
      }}
    >
      {compact ? (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '0.8125rem', color: 'var(--text-muted)' }}>
            换设备管理：生成一次性转移码，在新设备入口使用“使用转移码导入”即可继续管理；兑换后旧凭证立即失效。
          </span>
          {generateButton}
        </div>
      ) : (
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0, flex: '1 1 260px' }}>
            <h2 style={{ margin: 0, fontSize: '1rem' }}>换设备管理？转移管理权限</h2>
            <p className="enroll-hint" style={{ marginTop: 4 }}>
              生成一次性转移码后，在新设备对应入口使用“使用转移码导入”即可继续管理。
              兑换成功后服务端会轮换管理凭证，旧设备保存的凭证随即失效。
            </p>
          </div>
          {generateButton}
        </div>
      )}
      {error && <p className="field-error" role="alert" style={{ margin: 0 }}>{error}</p>}
      {created && (
        <TransferCodeCard
          code={created.code}
          expiresAt={created.expiresAt}
          onClose={() => setCreated(null)}
        />
      )}
    </section>
  )
}
