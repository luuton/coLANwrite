import type { CollabMode, CollabStatus } from '@colanwrite/shared'

interface StatusBadgeProps {
  status: CollabStatus
  mode: CollabMode
  onReconnect: () => void
}

const PHASE_TEXT: Record<CollabStatus['phase'], string> = {
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  offline: '已离线',
}

/**
 * 连接状态指示。
 *
 * 刻意把"已连接"和"已同步"分开显示：
 * 退场演示必须等到"已同步"才能关服务器，只看到"已连接"就关会中断同步（文档 §5.3）。
 */
export function StatusBadge({ status, mode, onReconnect }: StatusBadgeProps) {
  const { phase, synced } = status
  const showSyncHint = phase === 'connected' && !synced

  return (
    <div className={`status-badge phase-${phase}`}>
      <span className="status-dot" aria-hidden />
      <span className="status-text">
        <strong>{PHASE_TEXT[phase]}</strong>
        <span className="status-mode">{mode === 'ws' ? '服务器模式' : 'P2P 直连'}</span>
      </span>

      {synced ? (
        <span className="sync-chip is-synced" title="数据已完成同步">已同步</span>
      ) : (
        <span className="sync-chip" title="尚未完成首次同步">同步中</span>
      )}

      {showSyncHint && (
        <span className="status-hint">
          {mode === 'p2p'
            ? '已发现对端但数据通道未建立，若长时间如此请检查网络'
            : 'P2P 演示请等"已同步"再关服务器'}
        </span>
      )}

      {(phase === 'offline' || phase === 'reconnecting') && (
        <button type="button" className="btn-reconnect" onClick={onReconnect}>
          手动重连
        </button>
      )}
    </div>
  )
}
