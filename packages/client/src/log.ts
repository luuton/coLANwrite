/**
 * 浏览器端轻量日志。
 *
 * - 环形缓冲最近 200 条，供 /status 诊断页展示与复制
 * - 同时镜像到 console，方便开发者工具查看
 * - 只保存文本摘要；调用方不得传入口令、令牌或正文
 */
export type ClientLogLevel = "error" | "warn" | "info" | "debug"

export interface ClientLogEntry {
  ts: number
  level: ClientLogLevel
  scope: string
  message: string
  detail?: string
}

const MAX_ENTRIES = 200

export class ClientLogger {
  private readonly buffer: ClientLogEntry[]
  private readonly listeners: Set<() => void>
  private readonly scope: string
  private readonly mirror: boolean

  constructor(
    buffer: ClientLogEntry[] = [],
    listeners: Set<() => void> = new Set(),
    scope = "app",
    mirror = true
  ) {
    this.buffer = buffer
    this.listeners = listeners
    this.scope = scope
    this.mirror = mirror
  }

  child(scope: string): ClientLogger {
    return new ClientLogger(this.buffer, this.listeners, this.scope + "." + scope, this.mirror)
  }

  error(message: string, detail?: string): void { this.emit("error", message, detail) }
  warn(message: string, detail?: string): void { this.emit("warn", message, detail) }
  info(message: string, detail?: string): void { this.emit("info", message, detail) }
  debug(message: string, detail?: string): void { this.emit("debug", message, detail) }

  snapshot(): ClientLogEntry[] {
    return this.buffer.slice()
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  clear(): void {
    this.buffer.length = 0
    this.listeners.forEach((fn) => { try { fn() } catch { /* ignore */ } })
  }

  private emit(level: ClientLogLevel, message: string, detail?: string): void {
    const entry: ClientLogEntry = { ts: Date.now(), level, scope: this.scope, message }
    if (detail !== undefined) entry.detail = detail
    this.buffer.push(entry)
    if (this.buffer.length > MAX_ENTRIES) this.buffer.splice(0, this.buffer.length - MAX_ENTRIES)

    if (this.mirror) {
      const line = "[colanwrite][" + this.scope + "] " + message
      const method = level === "error" ? "error" : level === "warn" ? "warn" : level === "info" ? "info" : "debug"
      if (detail === undefined) console[method](line)
      else console[method](line, detail)
    }

    this.listeners.forEach((fn) => { try { fn() } catch { /* 监听器异常不影响日志 */ } })
  }
}

export const clientLog = new ClientLogger()

/** 页面级兜底：未捕获异常与未处理 Promise 至少进入日志缓冲 */
export function installGlobalErrorHandlers(): void {
  if (typeof window === "undefined") return
  const log = clientLog.child("window")
  window.addEventListener("error", (event) => {
    log.error(
      "uncaught",
      event.filename ? event.filename + ":" + event.lineno + ":" + event.colno : undefined
    )
  })
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason
    log.error("unhandled-rejection", reason instanceof Error ? reason.message : String(reason))
  })
}
