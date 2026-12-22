import { currentCredentialOrigin, normalizeCredentialOrigin } from '@colanwrite/shared'

/**
 * 解析 API 请求使用的后端 origin。
 * 传入显式 origin 时使用该 origin（调用方可在读取凭证时一并快照，避免请求
 * 与凭证作用域在异步期间漂移到不同后端）；否则取当前规范化后端 origin。
 */
export function resolveApiOrigin(origin?: string): string {
  const target = origin === undefined ? currentCredentialOrigin() : normalizeCredentialOrigin(origin)
  if (!target) throw new Error('无法确定请求的服务地址')
  return target
}

/** 与 HTTP API 同源的 WebSocket 基地址（origin 快照保持一致）。 */
export function resolveApiWsOrigin(origin?: string): string {
  return resolveApiOrigin(origin).replace(/^http/, 'ws')
}
