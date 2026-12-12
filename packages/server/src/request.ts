import type { IncomingMessage } from "node:http"

/**
 * 取客户端 IP。
 *
 * 经 Nginx / Cloudflare 时优先使用 X-Forwarded-For 的第一段；
 * 直连时退回 socket 地址。该值仅用于日志与限流，不用于鉴权。
 */
export function requestIp(req: IncomingMessage): string {
  const raw = req.headers["x-forwarded-for"]
  const first = Array.isArray(raw) ? raw[0] : raw
  const forwarded = (first ?? "").split(",")[0]?.trim()
  return forwarded || req.socket.remoteAddress || "unknown"
}

/** Fetch API 的 Request 版本（Hocuspocus onAuthenticate） */
export function ipFromForwarded(raw?: string | null, fallback = "unknown"): string {
  return (raw ?? "").split(",")[0]?.trim() || fallback
}
