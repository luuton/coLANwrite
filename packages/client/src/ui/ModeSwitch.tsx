import type { CollabMode } from '@colanwrite/shared'
import { Icon } from './LobbyIcons.tsx'

interface ModeSwitchProps {
  mode: CollabMode
  peerCount: number
  onChange: (mode: CollabMode) => void
  /** 后端没有协同服务时，不允许切到服务器模式 */
  serverDisabled?: boolean
  serverDisabledReason?: string
}

/**
 * 协作模式切换。
 *
 * 切换会重建 provider（复用同一个房间名），本地内容不丢：
 * Yjs 文档在 IndexedDB 里，重连后会自动合并（文档 §5.3 实测）。
 */
export function ModeSwitch({ mode, peerCount, onChange, serverDisabled = false, serverDisabledReason }: ModeSwitchProps) {
  const p2pRisky = peerCount >= 13

  return (
    <div className="mode-switch" role="group" aria-label="协作模式">
      <button
        type="button"
        className={mode === 'ws' ? 'mode-btn is-active' : 'mode-btn'}
        aria-pressed={mode === 'ws'}
        onClick={() => { if (!serverDisabled) onChange('ws') }}
        disabled={serverDisabled}
        title={serverDisabled ? (serverDisabledReason ?? '当前服务不支持服务器模式') : '通过服务器协作，适合较大规模'}
      >
        <Icon name="server" size={16} />服务器模式
      </button>
      <button
        type="button"
        className={mode === 'p2p' ? 'mode-btn is-active' : 'mode-btn'}
        aria-pressed={mode === 'p2p'}
        onClick={() => onChange('p2p')}
        title="设备之间直接连接，服务可停止"
      >
        <Icon name="peers" size={16} />P2P 直连
        {p2pRisky && <span className="mode-warn" title="人数较多时延迟明显">!</span>}
      </button>
    </div>
  )
}
