import { Icon } from './LobbyIcons.tsx'
import { useEffect, useState } from 'react'
import type { CollabMode, CollabStatus } from '@colanwrite/shared'
import { ServerCheck } from './ServerCheck.tsx'

interface StatusBadgeProps {
  status: CollabStatus
  mode: CollabMode
  serverOrigin?: string
  onReconnect: () => void
  /** 鉴权失败时返回房间列表；不提供则只显示文字提示 */
  onLeave?: () => void
  /** P2P 没有服务端鉴权反馈，等待同步时允许手动重填口令。 */
  onRetryPassword?: () => void
}

const PHASE_TEXT: Record<CollabStatus['phase'], string> = {
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
  offline: '已离线',
  'auth-failed': '无法加入',
}

/**
 * 连接状态指示。
 *
 * 刻意把"已连接"和"已同步"分开显示：
 * 退场演示必须等到"已同步"才能关服务器，只看到"已连接"就关会中断同步（文档 §5.3）。
 */
export function StatusBadge({ status, mode, serverOrigin, onReconnect, onLeave, onRetryPassword }: StatusBadgeProps) {
  const { phase, synced } = status
  const showSyncHint = phase === 'connected' && !synced
  const disconnected = mode === 'ws' && phase !== 'auth-failed' && !(phase === 'connected' && synced)
  const [slow, setSlow] = useState(false)
  const [p2pSlow, setP2pSlow] = useState(false)
  const p2pWaiting = mode === 'p2p' && !synced
  useEffect(() => {
    setSlow(false)
    if (!disconnected) return
    const timer = setTimeout(() => setSlow(true), 4000)
    return () => clearTimeout(timer)
  }, [disconnected, serverOrigin])
  useEffect(() => {
    setP2pSlow(false)
    if (!p2pWaiting) return
    // P2P 单机/尚未发现对端属于正常等待，不能刚进房就误报“口令错误”；等待数秒后才提供重填入口。
    const timer = setTimeout(() => setP2pSlow(true), 8000)
    return () => clearTimeout(timer)
  }, [p2pWaiting, serverOrigin])
  // ServerCheck 的检测结果属于用户操作，不能因 phase/slow 短暂抖动被卸载重置。
  // 在 disconnected 期间保持挂载，仅用 hidden 控制是否显示。
  const showServerCheck = slow || phase === 'offline' || phase === 'reconnecting'

  return (
    <div className={`status-badge phase-${phase}`}>
      <span className="status-dot" aria-hidden />
      <span className="status-text" role="status" aria-live="polite" aria-atomic="true">
        <strong>{PHASE_TEXT[phase]}</strong>
        <span className="status-mode">{mode === 'ws' ? '服务器模式' : 'P2P 直连'}</span>
      </span>

      {phase !== 'auth-failed' && (synced && phase === 'connected' ? (
        <span className="sync-chip is-synced" title="数据已完成同步"><Icon name="check" size={14} /> 已同步</span>
      ) : (
        <span className="sync-chip" title={synced ? '等待重新连接' : '尚未完成首次同步'}>{synced ? '等待重连' : '同步中'}</span>
      ))}

      {showSyncHint && !slow && (
        <span className="status-hint">
          {mode === 'p2p'
            ? (status.peers.length > 0
              ? '已发现协作者，但连接尚未建立，请检查网络'
              : '等待协作者加入，或正在建立连接')
            : '正在同步数据，请稍候'}
        </span>
      )}

      {phase === 'auth-failed' && (
        <>
          <span className="status-hint">口令错误或房间已关闭</span>
          {onLeave && (
            <button type="button" className="btn-reconnect" onClick={onLeave}>
              返回房间列表
            </button>
          )}
        </>
      )}

      {!synced && mode === 'p2p' && onRetryPassword && p2pSlow && (
        <>
          <span className="status-hint">若确认房间有口令且不一致，可重新输入</span>
          <button type="button" className="btn-reconnect" onClick={onRetryPassword}>
            重新输入口令
          </button>
        </>
      )}

      {(phase === 'offline' || phase === 'reconnecting' || (slow && disconnected)) && (
        <button type="button" className="btn-reconnect" onClick={onReconnect}>
          手动重连
        </button>
      )}
      {disconnected && serverOrigin && (
        <ServerCheck key={serverOrigin} origin={serverOrigin} hidden={!showServerCheck} />
      )}
    </div>
  )
}
