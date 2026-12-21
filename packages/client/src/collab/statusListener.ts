import type { CollabStatus, StatusListener } from '@colanwrite/shared'

function sameStatus(a: CollabStatus, b: CollabStatus): boolean {
  if (a.phase !== b.phase || a.synced !== b.synced || a.access !== b.access ||
      a.peers.length !== b.peers.length) return false
  // readPeers 已按 clientId 排序，每次都会生成新快照。
  for (let i = 0; i < a.peers.length; i++) {
    const left = a.peers[i]!
    const right = b.peers[i]!
    if (left.clientId !== right.clientId || left.name !== right.name ||
        left.color !== right.color || left.readOnly !== right.readOnly) return false
  }
  return true
}

/** 光标和跟随视角直接订阅 awareness，只有连接或成员变化才需刷新整个工作区。 */
export function createStatusListener(provider: { readonly awareness: object }, publish: StatusListener): StatusListener {
  let previous: CollabStatus | undefined
  let awareness: object | undefined
  return next => {
    // 手动重连可能只换了 awareness，此时编辑器仍需重新绑定。
    const current = provider.awareness
    if (previous && awareness === current && sameStatus(previous, next)) return
    previous = next
    awareness = current
    publish(next)
  }
}
