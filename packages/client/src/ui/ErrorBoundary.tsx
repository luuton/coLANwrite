import { Component, type ErrorInfo, type ReactNode } from "react"
import { clientLog } from "../log.ts"
import { BrandMark } from "./BrandMark.tsx"
import { Icon } from "./LobbyIcons.tsx"
import { withBackendQuery } from "./navigation.ts"

interface Props { children: ReactNode }
interface State { error: Error | null }

/** 渲染崩溃兜底：至少让用户看到错误、复制反馈，而不是白屏。 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    clientLog.error("render-crash", error.message)
    if (info.componentStack) clientLog.debug("render-crash-stack", info.componentStack.slice(0, 600))
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children
    return (
      <main className="crash-page">
        <div className="crash-card">
          <div className="crash-brand"><BrandMark size={30} />coLANwrite</div>
          <h1>页面遇到问题</h1>
          <p>可以先重新加载页面。已保存的内容会保留。若问题仍在，请复制下方信息反馈给管理员。</p>
          <pre className="crash-detail">{this.state.error.message}</pre>
          <div className="crash-actions">
            <button type="button" className="btn-primary" onClick={() => location.reload()}>
              <Icon name="refresh" size={16} />重新加载
            </button>
            <a className="btn-secondary" href={withBackendQuery("/")}><Icon name="home" size={16} />返回工作台</a>
          </div>
          <p className="crash-note">
            更多日志可在 <a href={withBackendQuery("/status")}>连接诊断</a> 页面查看。
          </p>
        </div>
      </main>
    )
  }
}
