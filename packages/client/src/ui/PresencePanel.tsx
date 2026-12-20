import { Icon } from './LobbyIcons.tsx'
import { PeerAvatar } from './WorkspaceIcon.tsx'
import type { CollabMode, PeerInfo } from '@colanwrite/shared'

interface PresencePanelProps {
  peers: PeerInfo[]
  selfName: string
  selfColor: string
  selfReadOnly?: boolean
  /** 当前协作模式：仅 P2P 模式人数较多时提示切换服务器模式 */
  mode?: CollabMode
  /** 当前正在跟随的协作者 clientId；null/未传表示未跟随 */
  followedClientId?: number | null
  /** 点击协作者切换跟随视角；未传时列表项不可点击（如电子表格房间） */
  onToggleFollow?: (peer: PeerInfo) => void
}

export function PresencePanel({
  peers,
  selfName,
  selfColor,
  selfReadOnly = false,
  mode,
  followedClientId = null,
  onToggleFollow,
}: PresencePanelProps) {
  const total = peers.length + 1

  return (
    <section className="presence-panel" aria-label="在线协作者">
      <header className="panel-header">
        <h2><Icon name="users" size={17} /> 在线 {total} 人</h2>
        {mode === 'p2p' && peers.length >= 13 && (
          <span className="warn-chip" title="人数较多时 P2P 延迟会明显上升">
            建议切换服务器模式
          </span>
        )}
      </header>

      <ul className="peer-list">
        <li className="peer-item is-self">
          <PeerAvatar name={selfName} color={selfColor} />
          <span className="peer-name">{selfName}（我）</span>
          {selfReadOnly && <span className="readonly-chip">观察者</span>}
        </li>
        {peers.map((p) => {
          const following = followedClientId === p.clientId && !!onToggleFollow
          const content = (
            <>
              <PeerAvatar name={p.name} color={p.color} />
              <span className="peer-name">{p.name}</span>
              {following && <span className="follow-chip">跟随中</span>}
              {p.readOnly && <span className="readonly-chip">观察者</span>}
            </>
          )
          return (
            <li className="peer-item" key={p.clientId}>
              {onToggleFollow ? (
                <button
                  type="button"
                  className={`peer-follow-btn${following ? ' is-following' : ''}`}
                  aria-pressed={following}
                  title={following ? `取消跟随 ${p.name}` : `跟随 ${p.name} 的视口`}
                  onClick={() => onToggleFollow(p)}
                >
                  {content}
                </button>
              ) : content}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
