/**
 * 本机凭证的作用域：规范化后的后端 origin。
 *
 * 静态站可能通过 ?server= 或本地存储切换多个后端；浏览器的 localStorage /
 * sessionStorage 仍属于同一个页面 origin。若凭证不绑定实际后端 origin，
 * 切换后端后相同短码的凭证就可能被读取并发送给另一个后端。
 *
 * 约定：
 * - 只有能解析为规范 HTTP(S) origin 的值才可作为作用域；
 * - 无法确定当前 origin 时按 fail-closed 处理（读取为空，不写入）；
 * - 旧的无 origin 记录不参与读取，但由各存储模块在写入时原样保留。
 */
import { normalizeBackendOrigin, resolveBackend } from './backend.ts'

function pagePreferSecure(): boolean {
  try {
    if (typeof location === 'undefined') return false
    if (typeof location.protocol === 'string') return location.protocol === 'https:'
    if (typeof location.href === 'string') return new URL(location.href).protocol === 'https:'
  } catch { /* 页面地址不可用时按非安全上下文处理 */ }
  return false
}

/** 规范化显式传入的凭证作用域 origin；非法输入返回 null。 */
export function normalizeCredentialOrigin(input: string | null | undefined): string | null {
  if (typeof input !== 'string') return null
  const trimmed = input.trim()
  if (!trimmed) return null
  try {
    return normalizeBackendOrigin(trimmed, pagePreferSecure())
  } catch {
    return null
  }
}

/** 返回当前解析到的规范化后端 origin；无法确定时返回 null。 */
export function currentCredentialOrigin(): string | null {
  try {
    const resolved = resolveBackend()
    if (resolved?.origin) {
      const normalized = normalizeCredentialOrigin(resolved.origin)
      if (normalized) return normalized
    }
  } catch { /* 回退到 location.origin */ }

  try {
    if (typeof location !== 'undefined') {
      if (typeof location.origin === 'string' && location.origin) {
        const normalized = normalizeCredentialOrigin(location.origin)
        if (normalized) return normalized
      }
      if (typeof location.href === 'string' && location.href) {
        const normalized = normalizeCredentialOrigin(new URL(location.href).origin)
        if (normalized) return normalized
      }
    }
  } catch { /* 无可用页面地址 */ }
  return null
}

/** 解析凭证作用域：显式参数优先，否则取当前后端 origin。 */
export function resolveCredentialOrigin(origin?: string): string | null {
  if (origin !== undefined) return normalizeCredentialOrigin(origin)
  return currentCredentialOrigin()
}
