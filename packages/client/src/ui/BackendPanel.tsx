import { useEffect, useState } from 'react'
import { rememberBackend, forgetBackend, normalizeBackendOrigin, type ResolvedBackend } from '@colanwrite/shared'

interface BackendPanelProps {
  backend: ResolvedBackend | null
}

const SOURCE_TEXT: Record<ResolvedBackend['source'], string> = {
  query: '来自链接参数',
  stored: '已保存',
  'same-origin': '与本页同源',
}

/**
 * 后端地址设置。
 *
 * 使用场景：页面托管在静态站（Cloudflare 等），协同服务跑在另一台机器上。
 * 此时页面无法从 location 推导出服务端地址，必须由用户提供。
 *
 * 安全约束：HTTPS 页面只能连 HTTPS 后端（浏览器强制），
 * 这里会提前校验并提示，避免用户填了却连不上还找不到原因。
 */
export function BackendPanel({ backend }: BackendPanelProps) {
  const [open, setOpen] = useState(false)
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    setInput(backend?.origin ?? '')
  }, [backend])

  const isSecurePage = typeof location !== 'undefined' && location.protocol === 'https:'

  const save = (): void => {
    const normalized = normalizeBackendOrigin(input, isSecurePage)
    if (!normalized) {
      setError('地址格式不正确，示例：192.168.1.104:8443')
      return
    }
    if (isSecurePage && normalized.startsWith('http://')) {
      setError('当前是 HTTPS 页面，只能连接 HTTPS 后端（浏览器会拦截 http 请求）')
      return
    }
    setError(null)
    rememberBackend(input, undefined, isSecurePage)
    setSaved(true)
    // 地址变化会影响 WebSocket 与 API，需要重新加载才会生效
    setTimeout(() => location.reload(), 600)
  }

  const reset = (): void => {
    forgetBackend()
    location.reload()
  }

  if (!open) {
    return (
      <section className="backend-panel" aria-label="服务端地址">
        <header className="panel-header">
          <h2>服务端</h2>
          <button type="button" className="btn-ghost" onClick={() => setOpen(true)}>
            设置
          </button>
        </header>
        <p className="persistence-note" title={backend?.origin}>
          {backend ? backend.origin : '未解析到服务端地址'}
        </p>
        {backend && (
          <p className="metric-note">{SOURCE_TEXT[backend.source]}</p>
        )}
      </section>
    )
  }

  return (
    <section className="backend-panel" aria-label="服务端地址">
      <header className="panel-header">
        <h2>服务端地址</h2>
        <button type="button" className="btn-ghost" onClick={() => setOpen(false)}>
          收起
        </button>
      </header>

      <input
        className="room-input backend-input"
        value={input}
        onChange={(e) => { setInput(e.target.value); setError(null); setSaved(false) }}
        placeholder="192.168.1.104:8443"
        aria-label="服务端地址"
        aria-invalid={error ? 'true' : 'false'}
      />

      {error && <p className="field-error" role="alert">{error}</p>}
      {saved && <p className="persistence-note is-ready">已保存，正在重新加载…</p>}

      <div className="history-actions">
        <button type="button" className="btn-secondary" onClick={save}>
          保存并重连
        </button>
        <button type="button" className="btn-ghost" onClick={reset}>
          恢复同源
        </button>
      </div>

      <p className="metric-note">
        页面在静态站而服务在另一台机器时，在这里填服务端地址
        （终端启动时会打印）。HTTPS 页面必须填 https 地址。
      </p>
    </section>
  )
}
