import { useState } from 'react'
import {
  rememberBackend, forgetBackend, normalizeBackendOrigin,
  type ResolvedBackend,
} from '@colanwrite/shared'
import { useDialog } from './Dialog.tsx'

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
 * 交互：点击「设置」打开弹窗，而不是在原地展开——
 * 原地展开会把侧栏面板撑高、挤压后面的内容，界面会突然跳动。
 *
 * 安全约束：HTTPS 页面只能连 HTTPS 后端（浏览器强制），
 * 这里提前校验并提示，避免用户填了却连不上还找不到原因。
 */
export function BackendPanel({ backend }: BackendPanelProps) {
  const dialog = useDialog()
  const isSecurePage = typeof location !== 'undefined' && location.protocol === 'https:'

  const openSettings = async (): Promise<void> => {
    await dialog.custom({
      title: '服务端地址',
      description: '页面在静态站而协同服务在另一台机器时，在这里填写服务端地址。终端启动时会打印。',
      render: ({ close }) => (
        <BackendForm
          initial={backend?.origin ?? ''}
          isSecurePage={isSecurePage}
          onDone={() => close(true)}
        />
      ),
    })
  }

  return (
    <section className="backend-panel" aria-label="服务端地址">
      <header className="panel-header">
        <h2>服务端</h2>
        <button
          type="button"
          className="btn-ghost"
          onClick={() => void openSettings()}
        >
          设置
        </button>
      </header>
      <p className="persistence-note" title={backend?.origin}>
        {backend ? backend.origin : '未解析到服务端地址'}
      </p>
      {backend && <p className="metric-note">{SOURCE_TEXT[backend.source]}</p>}
    </section>
  )
}

interface BackendFormProps {
  initial: string
  isSecurePage: boolean
  onDone: () => void
}

/** 弹窗内的地址表单：输入、校验、保存并重载 */
function BackendForm({ initial, isSecurePage, onDone }: BackendFormProps) {
  const [input, setInput] = useState(initial)
  const [error, setError] = useState<string | null>(null)

  // 邀请中的 server 优先于已保存的设置。手动更改时也要同步修改该参数，
  // 否则刷新后仍会连接到旧地址。保留房间、协作模式和观察者身份。
  const reloadWithServer = (origin: string | null): void => {
    const url = new URL(location.href)
    if (origin) url.searchParams.set('server', origin)
    else url.searchParams.delete('server')
    location.replace(url.href)
  }

  const save = (): void => {
    const normalized = normalizeBackendOrigin(input, isSecurePage)
    if (!normalized) {
      setError('地址格式不正确，示例：192.168.1.104:8443')
      return
    }
    // HTTPS 页面连 http 后端会被浏览器按混合内容拦截，
    // 提前告知，避免用户以为是「填错了」或「服务没起来」。
    if (isSecurePage && normalized.startsWith('http://')) {
      setError('当前是 HTTPS 页面，只能连接 HTTPS 后端（浏览器会拦截 http 请求）')
      return
    }
    setError(null)
    rememberBackend(input, undefined, isSecurePage)
    onDone()
    // 地址变化影响 WebSocket 与 API，必须重载才生效
    reloadWithServer(normalized)
  }

  const reset = (): void => {
    forgetBackend()
    reloadWithServer(null)
  }

  return (
    <div className="backend-form">
      <input
        className="dialog-input"
        value={input}
        onChange={(e) => { setInput(e.target.value); setError(null) }}
        onKeyDown={(e) => { if (e.key === 'Enter') save() }}
        placeholder="192.168.1.104:8443"
        aria-label="服务端地址"
        aria-invalid={error ? 'true' : 'false'}
        autoFocus
      />

      {error && <p className="field-error" role="alert">{error}</p>}

      <p className="metric-note">
        填写主机与端口即可。保存后会更新链接中的服务端地址。「恢复同源」会使用当前页面所在的地址。
      </p>

      <div className="dialog-actions">
        <button type="button" className="btn-ghost" onClick={reset}>
          恢复同源
        </button>
        <button type="button" className="btn-primary" onClick={save}>
          保存并重连
        </button>
      </div>
    </div>
  )
}
