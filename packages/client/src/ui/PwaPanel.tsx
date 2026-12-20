import { useEffect, useState } from 'react'
import { onPwaStateChange, type PwaState } from '../pwa/register.ts'

const STATUS_TEXT: Record<PwaState['status'], { text: string; cls: string }> = {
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
  const [pwa, setPwa] = useState<PwaState | null>(null)

  useEffect(() => onPwaStateChange(setPwa), [])

  if (!pwa) return null
  const s = STATUS_TEXT[pwa.status]

  return (
    <section className="pwa-panel" aria-label="离线能力">
      <header className="panel-header">
        <h2>离线能力</h2>
      </header>
      <p className={`persistence-note ${s.cls}`}>{s.text}</p>
      {pwa.needRefresh && (
        <button type="button" className="btn-secondary btn-block" onClick={pwa.update}>
          有新版本，点击刷新
        </button>
      )}
    </section>
  )
}
