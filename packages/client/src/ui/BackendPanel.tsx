import { useState } from 'react'
import {
  rememberBackend, forgetBackend, normalizeBackendOrigin,
  type ResolvedBackend,
} from '@colanwrite/shared'
import { useDialog } from './Dialog.tsx'
import { Capacitor } from '@capacitor/core'
import { useBackendCapabilities, MODE_LABEL } from '../hooks/useBackendCapabilities.ts'
import { Icon } from './LobbyIcons.tsx'

interface BackendPanelProps {
  backend: ResolvedBackend | null
  compact?: { online: boolean | null; onOpen: () => void }
}

const SOURCE_TEXT: Record<ResolvedBackend['source'], string> = {
  query: '来自邀请链接',
  stored: '已保存',
  'same-origin': '与当前页面相同',
}

/** 顶层打开后端健康检查页，让浏览器有机会显示并接受证书 */
function openBackendForTrust(origin: string): void {
  window.open(origin.replace(/\/$/, '') + '/api/health', '_blank', 'noopener,noreferrer')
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
export function BackendPanel({ backend, compact }: BackendPanelProps) {
  const dialog = useDialog()
  const isSecurePage = typeof location !== 'undefined' && location.protocol === 'https:'
  // 工作台的侧栏和移动导航共享大厅状态，不重复查询服务能力。
  const capabilities = useBackendCapabilities(compact ? null : backend?.origin ?? null)

  const reloadWithServer = (origin: string | null): void => {
    const url = new URL(location.href)
    if (origin && origin !== location.origin) url.searchParams.set('server', origin)
    else url.searchParams.delete('server')
    location.replace(url.href)
  }

  const openSettings = async (): Promise<void> => {
    compact?.onOpen()
    let choice: { action: 'save'; origin: string } | { action: 'reset' } | null = null
    await dialog.custom({
      title: '服务地址',
      description: '如果页面与服务不在同一地址，请在这里填写服务地址。地址由管理员提供。',
      render: ({ close }) => (
        <BackendForm
          initial={backend?.origin ?? ''}
          isSecurePage={isSecurePage}
          onSave={(origin) => { choice = { action: 'save', origin }; close(true) }}
          onReset={() => { choice = { action: 'reset' }; close(true) }}
        />
      ),
    })
    if (!choice) return
    const selected = choice as { action: 'save'; origin: string } | { action: 'reset' }
    const inRoom = new URLSearchParams(location.search).has('room') || location.pathname.startsWith('/r/')
    const sameOriginSave = selected.action === 'save' && backend !== null
      && selected.origin === backend.origin && backend.source !== 'query'
    if (sameOriginSave) return
    if (inRoom) {
      const ok = await dialog.confirm({
        title: selected.action === 'reset' ? '恢复同源并重新加载？' : '保存服务地址并重新加载？',
        description: '重新加载会断开当前房间协作连接，并回到加入房间检查；受口令保护的房间可能需要重新输入口令。请确认重要编辑已同步。',
        confirmText: selected.action === 'reset' ? '恢复并重新加载' : '保存并重新加载',
        danger: true,
      })
      if (!ok) return
    }
    if (selected.action === 'reset') {
      forgetBackend()
      reloadWithServer(null)
      return
    }
    rememberBackend(selected.origin, undefined, isSecurePage)
    reloadWithServer(selected.origin)
  }

  if (compact) {
    const { online } = compact
    return (
      <section className="service-mini" aria-label="服务地址">
        <button type="button" onClick={() => void openSettings()} title={backend?.origin} aria-label="服务设置">
          <span className="service-summary">
            <span className="service-title"><i className={online === true ? 'is-up' : online === false ? 'is-down' : ''}/>
              {online === true ? '服务已连接' : online === false ? '服务未连接' : '服务设置'}</span>
            <span className="service-host">{backend ? new URL(backend.origin).host : '未设置地址'}</span>
          </span>
          <Icon name="settings" size={18}/>
        </button>
      </section>
    )
  }
  return (
    <section className="backend-panel" aria-label="服务地址">
      <header className="panel-header">
        <h2><Icon name="server" size={17} /> 服务</h2>
        <button
          type="button"
          className="btn-ghost"
          onClick={() => void openSettings()}
        >
          设置
        </button>
      </header>
      <p className="persistence-note" title={backend?.origin}>
        {backend ? backend.origin : '未找到服务地址'}
      </p>
      {backend && <p className="metric-note">{SOURCE_TEXT[backend.source]}</p>}
      {capabilities.info && (
        <p className="metric-note">
          服务：{MODE_LABEL[capabilities.info.mode] ?? capabilities.info.mode}
          {' · '}协同 {capabilities.info.capabilities.collab === false ? '未提供' : '已启用'}
        </p>
      )}
      {Capacitor.isNativePlatform() && (
        <p className="metric-note">Android App：请先在这里填写服务地址，保存后会自动重新加载。</p>
      )}
      <button
        type="button"
        className="backend-open-btn"
        onClick={() => { if (backend) openBackendForTrust(backend.origin) }}
        disabled={!backend || backend.origin === location.origin}
        title={!backend ? '尚未找到服务地址' : '在新窗口检查服务地址和证书'}
      >
        打开服务地址（检查证书）
      </button>
    </section>
  )
}

interface BackendFormProps {
  initial: string
  isSecurePage: boolean
  onSave: (origin: string) => void
  onReset: () => void
}

/** 弹窗内的地址表单：输入、校验；保存/恢复由外层确认后重新加载 */
function BackendForm({ initial, isSecurePage, onSave, onReset }: BackendFormProps) {
  const [input, setInput] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  // 未写协议时统一按 HTTPS 补全；显式填写的 http:// 仍按用户输入保留。
  const preview = normalizeBackendOrigin(input, true)

  const save = (): void => {
    const normalized = normalizeBackendOrigin(input, true)
    if (!normalized) {
      setError('地址格式不正确，示例：192.168.1.104:8443')
      return
    }
    // HTTPS 页面连 http 后端会被浏览器按混合内容拦截，
    // 提前告知，避免用户以为是「填错了」或「服务没起来」。
    if (isSecurePage && normalized.startsWith('http://')) {
      setError('当前页面使用 HTTPS，只能连接 https:// 的服务地址')
      return
    }
    setError(null)
    onSave(normalized)
  }

  return (
    <div>
      <input
        className="dialog-input"
        value={input}
        onChange={(e) => { setInput(e.target.value); setError(null) }}
        onBlur={() => {
          const normalized = normalizeBackendOrigin(input, true)
          if (normalized) setInput(normalized)
        }}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) save() }}
        placeholder="192.168.1.104:8443"
        aria-label="服务地址"
        aria-invalid={error ? 'true' : 'false'}
        autoFocus
      />

      {error && <p className="field-error" role="alert">{error}</p>}

      <p className="metric-note">
        填写主机与端口即可，会自动补齐 https://；如需使用 http:// 请显式填写。保存后会重新加载页面并更新链接中的服务地址。「恢复同源」会使用当前页面所在的地址。
      </p>

      <button
        type="button"
        className="btn-secondary backend-open-btn"
        onClick={() => { if (preview) openBackendForTrust(preview) }}
        disabled={!preview || preview === location.origin}
        title={preview ? '在新窗口检查服务地址和证书' : '请先填写合法的服务地址'}
      >
        打开服务地址（检查证书）
      </button>
      <p className="metric-note">
        若浏览器显示证书警告，请先与主机同学核对服务地址和证书，确认无误后再连接。
      </p>

      <div className="dialog-actions">
        <button type="button" className="btn-ghost" onClick={onReset}>
          恢复同源
        </button>
        <button type="button" className="btn-primary" onClick={save}>
          保存并重新加载
        </button>
      </div>
    </div>
  )
}
