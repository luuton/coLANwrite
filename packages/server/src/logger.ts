/**
 * 轻量结构化日志。
 *
 * 目标：
 * - 统一格式与级别，便于 journald / 文件 / 日志平台收集
 * - 默认写 stdout（error 写 stderr），不引入依赖
 * - 对常见敏感字段做脱敏，避免口令、令牌进入日志
 *
 * 环境变量：
 *   LOG_LEVEL=error|warn|info|debug   默认 info
 *   LOG_FORMAT=text|json              默认 text
 */
export type LogLevel = "error" | "warn" | "info" | "debug"
export type LogFormat = "text" | "json"

export interface LogFields {
  [key: string]: unknown
}

export interface LoggerOptions {
  level?: LogLevel
  format?: LogFormat
  now?: () => Date
  write?: (line: string, level: LogLevel) => void
}

const LEVEL_WEIGHT: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 }
const LEVELS: ReadonlySet<string> = new Set(["error", "warn", "info", "debug"])

/** 字段名命中即脱敏；大小写不敏感，覆盖 ownerToken / owner_token 等写法 */
const SENSITIVE_KEY = /(password|passwd|pwd|token|secret|authorization|cookie)/i

function envLevel(): LogLevel {
  const raw = (process.env["LOG_LEVEL"] ?? "").toLowerCase()
  return LEVELS.has(raw) ? raw as LogLevel : "info"
}

function envFormat(): LogFormat {
  return process.env["LOG_FORMAT"] === "json" ? "json" : "text"
}

function errorFields(error: Error): LogFields {
  const out: LogFields = { name: error.name, message: error.message }
  const code = (error as NodeJS.ErrnoException).code
  if (code) out["code"] = code
  return out
}

/** 对字段值做归一化并脱敏；错误只保留 name/message/code，避免日志过大。 */
export function normalizeFields(fields?: LogFields): LogFields {
  const out: LogFields = {}
  if (!fields) return out
  for (const [key, value] of Object.entries(fields)) {
    // 布尔只可能是元信息（如 hasPassword），不会被当作密钥内容
    if (SENSITIVE_KEY.test(key) && typeof value !== "boolean") {
      out[key] = "[redacted]"
      continue
    }
    if (value === undefined) continue
    if (value instanceof Error) {
      out[key] = errorFields(value)
      continue
    }
    out[key] = value
  }
  return out
}

function formatValue(value: unknown): string {
  if (typeof value === "string") {
    return /[\s"=]/.test(value) ? JSON.stringify(value) : value
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (value === null) return "null"
  return JSON.stringify(value)
}

export class Logger {
  private readonly level: LogLevel
  private readonly format: LogFormat
  private readonly now: () => Date
  private readonly write: (line: string, level: LogLevel) => void
  private readonly scope: string

  constructor(options: LoggerOptions = {}, scope = "app") {
    this.level = options.level ?? envLevel()
    this.format = options.format ?? envFormat()
    this.now = options.now ?? (() => new Date())
    this.write = options.write ?? ((line, level) => {
      const stream = level === "error" ? process.stderr : process.stdout
      stream.write(line + "\n")
    })
    this.scope = scope
  }

  child(scope: string): Logger {
    return new Logger({
      level: this.level,
      format: this.format,
      now: this.now,
      write: this.write,
    }, this.scope + "." + scope)
  }

  isEnabled(level: LogLevel): boolean {
    return LEVEL_WEIGHT[level] <= LEVEL_WEIGHT[this.level]
  }

  error(event: string, fields?: LogFields): void { this.emit("error", event, fields) }
  warn(event: string, fields?: LogFields): void { this.emit("warn", event, fields) }
  info(event: string, fields?: LogFields): void { this.emit("info", event, fields) }
  debug(event: string, fields?: LogFields): void { this.emit("debug", event, fields) }

  private emit(level: LogLevel, event: string, fields?: LogFields): void {
    if (!this.isEnabled(level)) return
    const ts = this.now().toISOString()
    const payload = normalizeFields(fields)

    if (this.format === "json") {
      this.write(JSON.stringify({ ts, level, scope: this.scope, event, ...payload }), level)
      return
    }

    const parts = [ts, level.toUpperCase(), this.scope, event]
    for (const [key, value] of Object.entries(payload)) {
      parts.push(key + "=" + formatValue(value))
    }
    this.write(parts.join(" "), level)
  }
}

/** 进程级共享实例；模块内用 child(scope) 划分 api/auth/audit 等。 */
export const logger = new Logger()
