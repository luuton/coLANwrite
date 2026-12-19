import type { CollabStatus } from '@colanwrite/shared'

type ShardState = Pick<CollabStatus, 'phase' | 'synced'>

/** 只汇总当前会话已加载的分片。断线后 synced 仍可能保留上次同步的值。 */
export function collectConnection(shards: readonly ShardState[]) {
  const synced = shards.filter(shard => shard.phase === 'connected' && shard.synced).length
  if (shards.length && synced === shards.length) {
    return { tone: 'ok', label: '已连接 · 实时同步', disconnected: false }
  }

  const progress = shards.length > 1 ? ` · 已同步 ${synced}/${shards.length} 个分片` : ''
  if (shards.some(shard => shard.phase === 'auth-failed')) {
    return { tone: 'error', label: '无法连接收集表，请检查管理权限和链接' + progress, disconnected: false }
  }
  if (shards.some(shard => shard.phase === 'offline')) {
    return { tone: 'warn', label: '离线修改将在恢复连接后同步' + progress, disconnected: true }
  }
  if (shards.some(shard => shard.phase === 'reconnecting')) {
    return { tone: 'warn', label: '重连中…' + progress, disconnected: true }
  }
  const connecting = !shards.length || shards.some(shard => shard.phase === 'connecting')
  return { tone: 'warn', label: (connecting ? '连接中…' : '已连接 · 同步中…') + progress, disconnected: false }
}
