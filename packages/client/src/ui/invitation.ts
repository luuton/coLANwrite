import type { CollabMode, RoomKind } from '@colanwrite/shared'

export function needsLanAddress(origin: string): boolean {
  const host = new URL(origin).hostname
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' ||
    host === '0.0.0.0' || /^127\./.test(host)
}

export function isShareableAddress(value: string): boolean {
  const parts = value.split('.')
  return parts.length === 4 && parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255) &&
    Number(parts[0]) > 0 && Number(parts[0]) < 224 && parts[0] !== '127'
}

/** 从两个 origin 重新构造邀请。丢弃原链接的口令、哈希及无关参数。 */
export function invitationUrl(
  page: string, backend: string, room: string, mode: CollabMode, address: string,
  requiresPassword = false, observeOnly = false, roomKind: RoomKind = 'doc'
): string | null {
  const entry = new URL(new URL(page).origin)
  const server = new URL(new URL(backend).origin)
  for (const url of [entry, server]) {
    if (!needsLanAddress(url.origin)) continue
    if (!isShareableAddress(address)) return null
    url.hostname = address
  }
  entry.searchParams.set('room', room)
  entry.searchParams.set('mode', mode)
  if (roomKind === 'sheet') entry.searchParams.set('type', 'sheet')
  else entry.searchParams.delete('type')
  if (observeOnly) entry.searchParams.set('observe', '1')
  // 未注册的 P2P 房间没有可查询的口令状态，仅传递需要提示的标记。
  if (mode === 'p2p' && requiresPassword) entry.searchParams.set('protected', '1')
  // 显式指定目标，避免接收者浏览器中旧的后端设置把相同短码带往另一台服务器。
  entry.searchParams.set('server', server.origin)
  return entry.href
}
