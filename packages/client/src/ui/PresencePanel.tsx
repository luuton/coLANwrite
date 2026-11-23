import type { PeerInfo } from '@colanwrite/shared'

interface PresencePanelProps {
  peers: PeerInfo[]
  selfName: string
  selfColor: string
}

export function PresencePanel({ peers, selfName, selfColor }: PresencePanelProps) {
  const total = peers.length + 1

  return (
    <section className="presence-panel" aria-label="在线协作者">
      <header className="panel-header">
        <h2>在线 {total} 人</h2>
        {peers.length >= 13 && (
          <span className="warn-chip" title="人数较多时 P2P 延迟会明显上升">
            建议切换服务器模式
          </span>
        )}
      </header>

      <ul className="peer-list">
        <li className="peer-item is-self">
          <span className="peer-dot" style={{ background: selfColor }} aria-hidden />
          <span className="peer-name">{selfName}（我）</span>
        </li>
        {peers.map((p) => (
          <li className="peer-item" key={p.clientId}>
            <span className="peer-dot" style={{ background: p.color }} aria-hidden />
            <span className="peer-name">{p.name}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}
