import type { Awareness } from 'y-protocols/awareness'
import type { PeerInfo } from './types.ts'

/**
 * 从 awareness 中提取协作者列表。
 * Hocuspocus 的 awareness 可能是 null（sessionAwareness 关闭时），需要容错。
 */
export function readPeers(
  awareness: Awareness | null | undefined,
  selfClientId?: number
): PeerInfo[] {
  if (!awareness) return []
  const out: PeerInfo[] = []
  awareness.getStates().forEach((state, clientId) => {
    if (clientId === selfClientId) return
    const user = state?.['user'] as { name?: unknown; color?: unknown; readOnly?: unknown } | undefined
    out.push({
      clientId,
      name: typeof user?.name === 'string' ? user.name : '匿名',
      // TipTap v3 会校验颜色格式，非 #RRGGBB 会渲染为透明
      color: typeof user?.color === 'string' ? user.color : '#9ca3af',
      readOnly: user?.readOnly === true,
    })
  })
  return out.sort((a, b) => a.clientId - b.clientId)
}

/** 六位十六进制颜色，TipTap CollaborationCaret 要求该格式 */
export function isValidColor(color: string): boolean {
  return /^#[0-9a-fA-F]{6}$/.test(color)
}

/** 是否为观察者；仅认显式布尔 true，兼容旧客户端缺失字段 */
export function isReadOnlyPeer(peer: Pick<PeerInfo, 'readOnly'>): boolean {
  return peer.readOnly === true
}

/** 从字符串稳定地派生一个合法颜色，避免同名不同色 */
export function colorFromString(input: string): string {
  let hash = 0
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) | 0
  }
  const palette = [
    '#30bced', '#6eeb83', '#ffbc42', '#ee6352',
    '#8b5cf6', '#14b8a6', '#f472b6', '#f59e0b',
  ]
  return palette[Math.abs(hash) % palette.length]!
}
