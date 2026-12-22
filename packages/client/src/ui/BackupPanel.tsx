import { Icon } from './LobbyIcons.tsx'
import { useEffect, useRef, useState } from 'react'
import type { Editor } from '@tiptap/react'
import type * as Y from 'yjs'
import {
  DEFAULT_WEBDAV_PATH, WEBDAV_CONFIG_KEY, WebDavError,
  backupDocument, clearWebDavConfig, loadWebDavConfig, normalizeWebDavConfig,
  resolveWebDavTarget, restoreDocument, saveWebDavConfig,
  type WebDavConfig, type WebDavTarget,
} from '../storage/webdav.ts'
import { useDialog } from './Dialog.tsx'

interface BackupPanelProps {
  doc: Y.Doc | null
  editor: Editor | null
  room: string
  /** 观察者只读：可以备份，但不能把远端快照合并进文档 */
  isReadOnly?: boolean
  /** 历史回放期间禁止恢复，避免在只读态下写入 */
  replaying?: boolean
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function endpointLabel(config: WebDavConfig): string {
  try {
    const url = new URL(config.url)
    return url.pathname === '/' ? url.host : `${url.host}${url.pathname}`
  } catch {
    return config.url
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

function isInsecureWebDavUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim())
    return url.protocol === 'http:' && !isLoopbackHost(url.hostname)
  } catch {
    return false
  }
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof WebDavError) return error.message
  if (error instanceof Error && error.message) return `${fallback}：${error.message}`
  return fallback
}

function resolveTarget(config: WebDavConfig, room: string): {
  target: WebDavTarget | null
  error: string | null
} {
  try {
    return { target: resolveWebDavTarget(config, room), error: null }
  } catch (error) {
    return { target: null, error: errorMessage(error, '目标路径无效，请重新设置云备份') }
  }
}

/**
 * 云备份面板：浏览器直传用户自己的 WebDAV。
 *
 * 凭据只保存在 localStorage（见 storage/webdav.ts），不会经过 coLANwrite 服务端。
 * 恢复是 CRDT 合并而非覆盖；观察者不能写文档，因此不能恢复。
 */
export function BackupPanel({ doc, editor, room, isReadOnly = false, replaying = false }: BackupPanelProps) {
  const dialog = useDialog()
  const [config, setConfig] = useState<WebDavConfig | null>(() => loadWebDavConfig())
  const [busy, setBusy] = useState<'backup' | 'restore' | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [warning, setWarning] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const opRef = useRef(0)

  // 其他标签页修改配置后同步显示（存储事件只在其他标签/窗口触发）。
  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key === WEBDAV_CONFIG_KEY || event.key === null) {
        setConfig(loadWebDavConfig())
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  // 换房间时清空上一间房的状态，避免把旧房间的备份结果显示在新房间。
  useEffect(() => {
    opRef.current += 1
    setBusy(null)
    setNote(null)
    setWarning(null)
    setError(null)
  }, [room])

  const ready = doc !== null && editor !== null && !editor.isDestroyed
  const { target, error: targetError } = config ? resolveTarget(config, room) : { target: null, error: null }
  // 配置可能是在 http 页面保存后带到 https 页面加载的；浏览器会拦截混合内容请求。
  const mixedContent = typeof location !== 'undefined' && location.protocol === 'https:' && config?.url.startsWith('http://')
  const blocked = busy !== null || !config || !ready || !target || mixedContent
  const restoreBlocked = isReadOnly || replaying

  const openSettings = async (): Promise<void> => {
    await dialog.custom({
      title: '云备份设置',
      description: '填写你自己的 WebDAV 目录。用户名和密码/令牌只保存在当前浏览器，不会发送给 coLANwrite 服务。',
      render: ({ close }) => (
        <WebDavForm
          initial={config}
          room={room}
          onCancel={() => close(false)}
          onSaved={(next) => {
            setConfig(next)
            setNote('云备份配置已保存')
            setWarning(null)
            setError(null)
            close(true)
          }}
          onCleared={() => {
            setConfig(null)
            setNote('云备份配置已清除')
            setWarning(null)
            setError(null)
            close(false)
          }}
        />
      ),
    })
  }

  const handleBackup = async (): Promise<void> => {
    if (!config || !doc || !editor || editor.isDestroyed || busy) return
    const op = ++opRef.current
    setBusy('backup')
    setNote(null)
    setWarning(null)
    setError(null)
    try {
      const result = await backupDocument({
        config,
        room,
        doc,
        jsonContent: editor.getJSON(),
        pageOrigin: location.origin,
      })
      if (op !== opRef.current) return
      const extra = result.jsonBytes !== null ? `，另含可读副本 ${formatBytes(result.jsonBytes)}` : ''
      setNote(`已备份到 ${result.relativePath}（${formatBytes(result.bytes)}${extra}）`)
      if (result.jsonError) setWarning(`主备份已上传，但可读副本保存失败：${result.jsonError}`)
    } catch (cause) {
      if (op === opRef.current) setError(errorMessage(cause, '备份失败'))
    } finally {
      if (op === opRef.current) setBusy(null)
    }
  }

  const handleRestore = async (): Promise<void> => {
    if (!config || !doc || busy || restoreBlocked) return
    const current = resolveTarget(config, room).target
    if (!current) return
    const ok = await dialog.confirm({
      title: '从云端恢复？',
      description: [
        `将读取 ${endpointLabel(config)} 的 ${current.relativePath}，并合并到当前文档。`,
        '恢复不会删除本地已有内容，合并结果会同步给所有在线成员。',
      ].join('\n'),
      confirmText: '恢复并合并',
    })
    if (!ok) return

    const op = ++opRef.current
    setBusy('restore')
    setNote(null)
    setWarning(null)
    setError(null)
    try {
      const result = await restoreDocument({
        config,
        room,
        doc,
        pageOrigin: location.origin,
      })
      if (op !== opRef.current) return
      setNote(`已从云端恢复并合并 ${result.relativePath}（${formatBytes(result.bytes)}）`)
    } catch (cause) {
      if (op === opRef.current) setError(errorMessage(cause, '恢复失败'))
    } finally {
      if (op === opRef.current) setBusy(null)
    }
  }

  return (
    <section className="backup-panel" aria-label="云备份">
      <header className="panel-header">
        <h2><Icon name="cloud" size={17} /> 云备份</h2>
        <button
          type="button"
          className="btn-ghost"
          onClick={() => void openSettings()}
          disabled={busy !== null}
        >
          设置
        </button>
      </header>

      {mixedContent && (
        <p className="backup-warning" role="alert">
          当前页面是 HTTPS，浏览器会拦截到 http:// WebDAV 的请求，请点「设置」改用 https:// 地址。
        </p>
      )}

      {config ? (
        <>
          <p className="persistence-note backup-endpoint" title={config.url}>{endpointLabel(config)}</p>
          <p className="metric-note backup-target">
            {target
              ? `目标：${target.relativePath}`
              : (targetError ?? '目标路径无效，请重新设置')}
          </p>
          <p className="metric-note">
            {config.username || config.password
              ? `已保存账号（${config.username || '空用户名'}）`
              : '未填写账号（匿名访问）'}
          </p>
        </>
      ) : (
        <p className="metric-note">未配置 WebDAV。点「设置」填写你自己的存储地址。</p>
      )}

      <div className="backup-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={blocked}
          onClick={() => void handleBackup()}
          title={!config ? '先设置 WebDAV' : !ready ? '文档尚未就绪' : '把当前文档上传到你自己的 WebDAV'}
        >
          {busy === 'backup' ? '备份中…' : '备份到云端'}
        </button>
        <button
          type="button"
          className="btn-secondary"
          disabled={blocked || restoreBlocked}
          onClick={() => void handleRestore()}
          title={isReadOnly
            ? '观察者不能恢复云端内容'
            : replaying
              ? '历史回放期间不能恢复，请先收起回放面板'
              : !config ? '先设置 WebDAV' : !ready ? '文档尚未就绪' : '读取云端备份并合并到当前文档'}
        >
          {busy === 'restore' ? '恢复中…' : '从云端恢复'}
        </button>
      </div>

      {note && <p className="export-note" role="status">{note}</p>}
      {warning && <p className="backup-warning" role="alert">{warning}</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
      <p className="export-hint">
        浏览器直接连接你的 WebDAV，账号只保存在当前浏览器。恢复会把云端内容合并到当前文档，不会删除已有内容。
        观察者可以备份，不能恢复。
      </p>
    </section>
  )
}

interface WebDavFormProps {
  initial: WebDavConfig | null
  room: string
  onCancel: () => void
  onSaved: (config: WebDavConfig) => void
  onCleared: () => void
}

/** 设置弹窗内的 WebDAV 表单：校验、写入 localStorage。 */
function WebDavForm({ initial, room, onCancel, onSaved, onCleared }: WebDavFormProps) {
  const [url, setUrl] = useState(initial?.url ?? '')
  const [username, setUsername] = useState(initial?.username ?? '')
  const [password, setPassword] = useState(initial?.password ?? '')
  const [path, setPath] = useState(initial?.path ?? DEFAULT_WEBDAV_PATH)
  const [alsoJson, setAlsoJson] = useState(initial?.alsoJson ?? false)
  const [imagePublicBase, setImagePublicBase] = useState(initial?.imagePublicBase ?? '')
  const [error, setError] = useState<string | null>(null)

  let preview: WebDavTarget | null = null
  if (url.trim()) {
    try {
      const normalized = normalizeWebDavConfig(
        { url, username, password, path, alsoJson, imagePublicBase },
        { room },
      )
      preview = resolveWebDavTarget(normalized, room)
    } catch {
      // 输入过程中不急着报错，保存时再统一校验。
    }
  }
  const insecure = isInsecureWebDavUrl(url)

  const save = (event: React.FormEvent): void => {
    event.preventDefault()
    setError(null)
    try {
      const isSecurePage = typeof location !== 'undefined' && location.protocol === 'https:'
      const next = normalizeWebDavConfig(
        { url, username, password, path, alsoJson, imagePublicBase },
        { room, isSecurePage },
      )
      const saved = saveWebDavConfig(next)
      onSaved(saved)
    } catch (cause) {
      setError(errorMessage(cause, '保存失败'))
    }
  }

  const clear = (): void => {
    setError(null)
    try {
      clearWebDavConfig()
      onCleared()
    } catch (cause) {
      setError(errorMessage(cause, '清除失败'))
    }
  }

  return (
    <form className="backup-form" onSubmit={save}>
      <label className="backup-form-field">
        <span>WebDAV 目录地址</span>
        <input
          className="dialog-input"
          value={url}
          onChange={(event) => { setUrl(event.target.value); setError(null) }}
          placeholder="https://dav.example.com/dav/"
          autoFocus
          spellCheck={false}
          autoComplete="off"
          aria-label="WebDAV 目录地址"
          aria-invalid={error ? 'true' : 'false'}
        />
      </label>

      <div className="backup-form-row">
        <label className="backup-form-field">
          <span>用户名</span>
          <input
            className="dialog-input"
            value={username}
            onChange={(event) => { setUsername(event.target.value); setError(null) }}
            placeholder="alice"
            spellCheck={false}
            autoComplete="off"
            aria-label="用户名"
          />
        </label>
        <label className="backup-form-field">
          <span>密码 / 令牌</span>
          <input
            className="dialog-input"
            type="password"
            value={password}
            onChange={(event) => { setPassword(event.target.value); setError(null) }}
            placeholder="应用密码或令牌"
            autoComplete="new-password"
            aria-label="密码 / 令牌"
          />
        </label>
      </div>

      <label className="backup-form-field">
        <span>目标路径（相对目录，支持 {'{room}'} 占位符）</span>
        <input
          className="dialog-input"
          value={path}
          onChange={(event) => { setPath(event.target.value); setError(null) }}
          placeholder={DEFAULT_WEBDAV_PATH}
          spellCheck={false}
          autoComplete="off"
          aria-label="目标路径"
        />
      </label>

      {preview && (
        <p className="metric-note backup-preview">
          将写入：<span className="backup-target-preview">{preview.yjsUrl}</span>
        </p>
      )}

      <label className="backup-form-field">
        <span>图片公共访问地址前缀（可选）</span>
        <input
          className="dialog-input"
          value={imagePublicBase}
          onChange={(event) => { setImagePublicBase(event.target.value); setError(null) }}
          placeholder="https://img.example.com/images"
          spellCheck={false}
          autoComplete="off"
          aria-label="图片公共访问地址前缀"
          aria-describedby="backup-image-base-hint"
        />
      </label>
      <p id="backup-image-base-hint" className="metric-note backup-image-base-hint">
        上传图片时用它生成文档里的图片链接（对应 WebDAV 目录的公开访问地址）。
        留空则直接使用 WebDAV 文件地址，需服务允许匿名读取。
      </p>

      <label className="backup-form-check">
        <input
          type="checkbox"
          checked={alsoJson}
          onChange={(event) => { setAlsoJson(event.target.checked); setError(null) }}
        />
        <span>同时保存一份可读副本（便于在网盘中直接查看）</span>
      </label>

      {insecure && (
        <p className="backup-security" role="status">
          注意：HTTP 连接会明文传输用户名和密码/令牌，建议改用 HTTPS。
        </p>
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
      <p className="metric-note backup-cors-note">
        需要 WebDAV 服务允许当前页面跨域访问（支持 PUT、GET、OPTIONS 请求及 Authorization、Content-Type 请求头）。
        当前页面为 HTTPS 时只能连接 https:// 地址。
      </p>

      <div className="dialog-actions backup-form-actions">
        {initial && (
          <button type="button" className="btn-ghost backup-clear" onClick={clear}>
            清除配置
          </button>
        )}
        <button type="button" className="btn-ghost" onClick={onCancel}>
          取消
        </button>
        <button type="submit" className="btn-primary">
          保存
        </button>
      </div>
    </form>
  )
}
