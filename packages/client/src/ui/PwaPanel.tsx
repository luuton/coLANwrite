import { useEffect, useState } from 'react'
import { onPwaStateChange, type PwaState } from '../pwa/register.ts'
import { useDialog } from './Dialog.tsx'
import { Icon } from './LobbyIcons.tsx'

const STATUS_TEXT: Record<PwaState['status'], { text: string; cls: string }> = {
  registering: { text: '正在启用离线缓存…', cls: 'is-ready' },
  registered: { text: '页面已缓存，可离线打开', cls: 'is-ready' },
  insecure: { text: '需要安全连接（HTTPS）才能启用离线缓存', cls: 'is-error' },
  unsupported: { text: '此浏览器不支持离线缓存', cls: 'is-error' },
  failed: { text: '离线缓存启用失败', cls: 'is-error' },
}

/**
 * PWA 状态。
 *
 * 这一项直接关系到"关闭服务器后页面还能打开"的演示，
 * 所以必须让用户能看到当前是否真的可用，而不是默默失败。
 */
export function PwaPanel() {
  const dialog = useDialog()
  const [pwa, setPwa] = useState<PwaState | null>(null)

  useEffect(() => onPwaStateChange(setPwa), [])

  if (!pwa) return null
  const s = STATUS_TEXT[pwa.status]

  const handleUpdate = async (): Promise<void> => {
    const ok = await dialog.confirm({
      title: '应用新版本并刷新页面？',
      description: '刷新会重新加载页面并重新连接当前房间；未同步到其他成员的内容可能只保留在本机缓存。请确认重要编辑已同步后再刷新。',
      confirmText: '刷新页面',
      danger: true,
    })
    if (ok) pwa.update()
  }

  return (
    <section className="pwa-panel" aria-label="离线能力">
      <header className="panel-header">
        <h2><Icon name="refresh" size={17} /> 离线能力</h2>
      </header>
      <p className={`persistence-note ${s.cls}`}><Icon name="cloud" size={16}/>{s.text}</p>
      {pwa.needRefresh && (
        <button type="button" className="btn-secondary btn-block" onClick={() => void handleUpdate()}>
          有新版本，点击刷新
        </button>
      )}
    </section>
  )
}
