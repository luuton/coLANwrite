import { Icon } from './LobbyIcons.tsx'
interface TrafficPanelProps {
  lastUpdateBytes: number
  totalUpdateBytes: number
  persistence: 'idle' | 'loading' | 'ready' | 'error'
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
}

const PERSISTENCE_TEXT = {
  idle: '本地存储未启用',
  loading: '读取本地缓存…',
  ready: '已加载本地缓存',
  error: '本地存储不可用（可能是隐私模式）',
} as const

/**
 * 流量与本地存储状态。
 *
 * 口径说明写在界面上：这里统计的是 CRDT update 的字节数，
 * 不含 WebSocket 帧头与 TLS 开销，所以是"下限值"，真实链路开销略高。
 */
export function TrafficPanel({ lastUpdateBytes, totalUpdateBytes, persistence }: TrafficPanelProps) {
  return (
    <section className="traffic-panel" aria-label="流量统计">
      <header className="panel-header">
        <h2><Icon name="pulse" size={17} /> 流量</h2>
      </header>

      <dl className="metric-grid">
        <div className="metric">
          <dt>最近一次编辑</dt>
          <dd className="metric-value">{formatBytes(lastUpdateBytes)}</dd>
        </div>
        <div className="metric">
          <dt>本次会话累计</dt>
          <dd className="metric-value">{formatBytes(totalUpdateBytes)}</dd>
        </div>
      </dl>

      <p className="metric-note">
        仅统计文档编辑产生的数据量，不含连接与加密开销。
      </p>
      <p className={`persistence-note is-${persistence}`}>
        {PERSISTENCE_TEXT[persistence]}
      </p>
    </section>
  )
}
