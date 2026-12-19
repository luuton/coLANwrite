import { Component, type ErrorInfo, type ReactNode } from "react"
import { clientLog } from "../log.ts"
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
      <div className="crash-page">
        <div className="crash-card">
          <h1>页面遇到问题</h1>
          <p>已保存的内容不会被清空。可以先重新加载；若仍失败，请复制下方信息反馈。</p>
          <pre className="crash-detail">{this.state.error.message}</pre>
          <div className="crash-actions">
            <button type="button" className="btn-primary" onClick={() => location.reload()}>
              重新加载
            </button>
            <a className="btn-secondary" href={withBackendQuery("/")}>返回首页</a>
          </div>
          <p className="crash-note">
            更多日志可在 <a href={withBackendQuery("/status")}>连接诊断</a> 页面查看。
          </p>
        </div>
      </div>
    )
  }
}
