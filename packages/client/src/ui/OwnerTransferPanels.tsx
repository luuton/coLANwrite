import { useEffect, useRef, useState, type FormEvent } from 'react'
import { canPersistOwnedFeatures, rememberOwnedFeature } from '@colanwrite/shared/ownedFeatures'
import { resolveCredentialOrigin } from '@colanwrite/shared'
import {
  OWNER_TRANSFER_CODE_LENGTH, OWNER_TRANSFER_TTL_MS,
  formatOwnerTransferCode, normalizeOwnerTransferCode, ownerTransferErrorText,
  type OwnerTransferCreateResponse, type OwnerTransferKind, type OwnerTransferRedeemResponse,
} from '@colanwrite/shared/ownerTransfer'
import {
  createOwnerTransfer, redeemOwnerTransfer,
} from '../api/ownerTransfer.ts'
import { copyText } from './clipboard.ts'
import { assignWithBackend } from './navigation.ts'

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

function rememberAndRedirect(result: OwnerTransferRedeemResponse, origin: string): boolean {
  const saved = rememberOwnedFeature(result.kind, {
    id: result.id,
    token: result.ownerToken,
    title: result.title,
    createdAt: result.createdAt,
  }, origin)
  if (!saved) return false
  if (result.kind === 'enroll') {
    assignWithBackend(`/enroll/admin?system=${encodeURIComponent(result.id)}`)
  } else {
    assignWithBackend(`/collect?form=${encodeURIComponent(result.id)}`)
  }
  return true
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
    if (!canPersistOwnedFeatures()) {
      setError('无法保存管理权限：浏览器本地存储不可用或空间不足。请先允许站点存储并清理空间，再兑换转移码。')
      return
    }
    const origin = resolveCredentialOrigin()
    if (!origin) {
      setError('无法确定当前服务地址，请检查服务设置后重试。')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const result = await redeemOwnerTransfer(normalized, undefined, origin)
      if (!rememberAndRedirect(result, origin)) {
        setError('管理权限已兑换但无法保存到本机存储，请恢复浏览器存储后重新兑换新的转移码。')
        setBusy(false)
      }
    } catch (err) {
      setError(ownerTransferErrorText(err))
      setBusy(false)
    }
  }

  const describedBy = error ? `${hintId} ${errorId}` : hintId

  return (
    <form onSubmit={(event) => void handleSubmit(event)} noValidate className="owner-transfer-form">
      <label htmlFor={inputId} className="owner-transfer-label">
        一次性转移码
      </label>
      <div className="collect-join-row">
        <input
          id={inputId}
          className="input room-input owner-transfer-code-input"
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
        />
        <button
          type="submit"
          className="btn-primary"
          disabled={busy || disabled || !codeInput.trim()}
        >
          {busy ? '正在导入…' : '使用转移码导入'}
        </button>
      </div>
      <p id={hintId} className="collect-muted owner-transfer-note">
        {note ?? '在原设备的管理后台生成 12 位一次性转移码，输入后即可在本浏览器继续管理原收集表或选课系统。'}
      </p>
      {error && (
        <p id={errorId} className="field-error owner-transfer-note" role="alert">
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
    const ok = await copyText(displayCode)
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
    <div role="group" aria-label="一次性转移码" className="owner-transfer-card">
      <div className="owner-transfer-card-row">
        <code aria-label="转移码" className="owner-transfer-code">
          {displayCode}
        </code>
        <button type="button" className="btn-secondary" onClick={() => void handleCopy()}>
          {copied ? '已复制' : '复制转移码'}
        </button>
        <button type="button" className="btn-ghost" onClick={onClose}>
          关闭
        </button>
      </div>
      <p className="collect-muted owner-transfer-note">
        有效期至 <strong>{formatExpiryTime(expiresAt)}</strong>（生成后约 {ttlMinutes} 分钟内有效，仅可使用一次）。
        关闭面板仅隐藏显示，未使用的转移码在有效期内仍有效。
      </p>
      {copyError && <p className="field-error owner-transfer-note" role="alert">{copyError}</p>}
      <p role="note" className="owner-transfer-warning">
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
  /** 当前凭证绑定的规范化后端 origin；缺省时取当前页面解析结果 */
  origin?: string | null
}

/**
 * 由当前持有者生成一次性转移码的面板/按钮。
 * 需要当前有效的 ownerToken；生成后展示格式化转移码、过期时间、复制与安全警告。
 */
export function OwnerTransferGenerator({
  kind, id, ownerToken, compact = false, buttonLabel, onAuthError, origin,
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
      const result = await createOwnerTransfer(kind, id, ownerToken, undefined, origin ?? undefined)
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
      className={`lobby-card owner-transfer-section${compact ? ' is-compact' : ''}`}
      aria-label="管理权限转移"
    >
      {compact ? (
        <div className="owner-transfer-compact-row">
          <span className="owner-transfer-compact-text">
            换设备管理：生成一次性转移码，在新设备入口使用“使用转移码导入”即可继续管理；兑换后旧凭证立即失效。
          </span>
          {generateButton}
        </div>
      ) : (
        <div className="owner-transfer-head">
          <div className="owner-transfer-heading">
            <h2>换设备管理？转移管理权限</h2>
            <p className="enroll-hint">
              生成一次性转移码后，在新设备对应入口使用“使用转移码导入”即可继续管理。
              兑换成功后服务端会轮换管理凭证，旧设备保存的凭证随即失效。
            </p>
          </div>
          {generateButton}
        </div>
      )}
      {error && <p className="field-error owner-transfer-note" role="alert">{error}</p>}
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
