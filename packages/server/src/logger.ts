/**
 * 轻量结构化日志。
 *
 * 目标：
 * - 统一格式与级别，便于 journald / 文件 / 日志平台收集
 * - 默认写 stdout（error 写 stderr），不引入依赖
 * - 可选按大小写文件并轮转，避免长期运行占满磁盘
 * - 对常见敏感字段做脱敏，避免口令、令牌进入日志
 *
 * 环境变量：
 *   LOG_LEVEL=error|warn|info|debug   默认 info
 *   LOG_FORMAT=text|json              默认 text
 *   LOG_FILE=<path>                   设置后写入文件并轮转
 *   LOG_MAX_BYTES=<bytes>             单文件轮转阈值，默认 5242880（5 MiB）
 *   LOG_MAX_FILES=<count>             保留历史文件数，默认 3，最大 20
 */

import { appendFileSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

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
  /** 设置后覆盖 LOG_FILE，写入该文件并按大小轮转 */
  file?: string
  /** 单文件轮转字节阈值，默认 LOG_MAX_BYTES 或 5 MiB */
  maxFileBytes?: number
  /** 保留历史文件数（.1 .. .N），0 表示截断，默认 LOG_MAX_FILES 或 3 */
  maxFiles?: number
}

/** 传给审计订阅者的已脱敏日志事件（scope 为 app.audit 等）。 */
export interface AuditLogEvent {
  ts: string
  level: LogLevel
  scope: string
  event: string
  /** 已经过 normalizeFields 脱敏的字段副本 */
  fields: LogFields
}

export type AuditLogListener = (event: AuditLogEvent) => void

const auditLogListeners = new Set<AuditLogListener>()

function isAuditScope(scope: string): boolean {
  return scope === "audit" || scope.endsWith(".audit")
}

/**
 * 订阅审计日志事件（`logger.child("audit")` 发出的 info/warn/error）。
 * 订阅者抛错会被吞掉，并且不会改变原有日志输出；返回取消订阅函数。
 */
export function subscribeAuditLog(listener: AuditLogListener): () => void {
  auditLogListeners.add(listener)
  return () => { auditLogListeners.delete(listener) }
}

export interface RotatingFileWriterOptions {
  file: string
  maxBytes?: number
  maxFiles?: number
}

const DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024
const DEFAULT_MAX_FILES = 3
const HARD_MAX_FILES = 20

function positiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === "") return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value >= 0 ? Math.min(HARD_MAX_FILES, value) : fallback
}

/** 最小文件写入器：按行追加，超过阈值时轮转为 `<file>.1` .. `<file>.N`。 */
export function createRotatingFileWriter(options: RotatingFileWriterOptions): (line: string, level: LogLevel) => void {
  const file = options.file
  const maxBytes = options.maxBytes !== undefined && Number.isInteger(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_MAX_FILE_BYTES
  const maxFiles = options.maxFiles !== undefined && Number.isInteger(options.maxFiles) && options.maxFiles >= 0
    ? Math.min(HARD_MAX_FILES, options.maxFiles)
    : DEFAULT_MAX_FILES
  let dirReady = false
  let warned = false

  const warnOnce = (message: string): void => {
    if (warned) return
    warned = true
    try { process.stderr.write("[logger] " + message + "\n") } catch { /* 忽略 stderr 写入失败 */ }
  }

  const ensureDir = (): void => {
    if (dirReady) return
    mkdirSync(dirname(file), { recursive: true })
    dirReady = true
  }

  const exists = (path: string): boolean => {
    try {
      statSync(path)
      return true
    } catch {
      return false
    }
  }

  const rotate = (): void => {
    if (maxFiles <= 0) {
      writeFileSync(file, "", { encoding: "utf8" })
      return
    }
    rmSync(`${file}.${maxFiles}`, { force: true })
    for (let index = maxFiles - 1; index >= 1; index--) {
      const source = `${file}.${index}`
      if (!exists(source)) continue
      const target = `${file}.${index + 1}`
      rmSync(target, { force: true })
      renameSync(source, target)
    }
    renameSync(file, `${file}.1`)
  }

  return (line: string, _level: LogLevel): void => {
    const payload = line + "\n"
    try {
      ensureDir()
      let size = 0
      try { size = statSync(file).size } catch { /* 文件尚不存在 */ }
      if (size > 0 && size + Buffer.byteLength(payload, "utf8") > maxBytes) {
        try {
          rotate()
        } catch (error) {
          warnOnce("日志轮转失败，将继续追加当前文件: " + (error instanceof Error ? error.message : String(error)))
        }
      }
      appendFileSync(file, payload, { encoding: "utf8", mode: 0o600 })
    } catch (error) {
      try { process.stderr.write(payload) } catch { /* 忽略 */ }
      warnOnce("日志文件写入失败，已回退到标准错误: " + (error instanceof Error ? error.message : String(error)))
    }
  }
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
  const syscall = (error as NodeJS.ErrnoException).syscall
  if (syscall) out["syscall"] = syscall
  return out
}

/** 对字段值做归一化并脱敏；错误只保留 name/message/code/syscall，避免日志过大。 */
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
    const configuredFile = options.file ?? process.env["LOG_FILE"]
    if (options.write) {
      this.write = options.write
    } else if (configuredFile) {
      this.write = createRotatingFileWriter({
        file: configuredFile,
        maxBytes: options.maxFileBytes ?? positiveInt(process.env["LOG_MAX_BYTES"], DEFAULT_MAX_FILE_BYTES),
        maxFiles: options.maxFiles ?? nonNegativeInt(process.env["LOG_MAX_FILES"], DEFAULT_MAX_FILES),
      })
    } else {
      this.write = (line, level) => {
        const stream = level === "error" ? process.stderr : process.stdout
        stream.write(line + "\n")
      }
    }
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
    const output = this.isEnabled(level)
    const audit = auditLogListeners.size > 0 && level !== "debug" && isAuditScope(this.scope)
    if (!output && !audit) return
    const ts = this.now().toISOString()
    const payload = normalizeFields(fields)

    if (audit) {
      const record: AuditLogEvent = { ts, level, scope: this.scope, event, fields: { ...payload } }
      for (const listener of [...auditLogListeners]) {
        try {
          listener(record)
        } catch { /* 审计订阅失败不得影响业务日志或请求处理 */ }
      }
    }
    if (!output) return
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
