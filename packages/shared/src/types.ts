import type { Awareness } from 'y-protocols/awareness'

/**
 * 协作模式。
 * - `ws`  ：经服务器中转（星型），适合大规模、需要权限与配额裁决
 * - `p2p` ：浏览器间直连（全连接网格），适合少数人临时协作，服务器可退场
 */
export type CollabMode = 'ws' | 'p2p'

/** 在线协作者信息，来自 awareness 的 `user` 字段 */
export interface PeerInfo {
  clientId: number
  name: string
  color: string
  /** 是否为观察者；旧客户端未发送该字段时默认为 false */
  readOnly: boolean
}

/**
 * 归一化后的连接状态。
 * 两套 provider 的原始事件语义不同，必须在这里抹平：
 *   Hocuspocus: status ∈ {connecting, connected, disconnected}
 *   y-webrtc  : status = {connected: boolean}
 */
export type CollabPhase =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'offline'
  /**
   * 鉴权失败：口令错误、房间已关闭、或被服务端拒绝。
   * 与 offline 分开，因为重试没有意义——用户需要改口令或换房间，
   * 而不是点「手动重连」。
   */
  | 'auth-failed'

export interface CollabStatus {
  phase: CollabPhase
  /** 数据是否已完成一次同步。退场演示必须等到它为 true，见文档 §5.3 */
  synced: boolean
  /** 其他在线协作者，不含自己 */
  peers: PeerInfo[]
  /** 当前连接权限。ws 模式以服务端认证结果为准；p2p 模式为请求的权限 */
  access: 'read-write' | 'readonly'
}

export type StatusListener = (status: CollabStatus) => void
export type SyncedListener = () => void

export type Unsubscribe = () => void

/** 全项目唯一的协作入口。UI 层只依赖这个接口，不直接碰底层 provider */
export interface CollabProvider {
  readonly mode: CollabMode
  readonly access: 'read-write' | 'readonly'
  readonly awareness: Awareness
  readonly status: CollabStatus

  on(event: 'status', cb: StatusListener): Unsubscribe
  on(event: 'synced', cb: SyncedListener): Unsubscribe

  /**
   * 重建底层连接，保留同一个 Y.Doc。
   * 必需而非可选：Hocuspocus 客户端在服务端重启后不会自动重连，
   * 只能销毁重建；详见文档 §5.3。
   */
  reconnect(): void

  destroy(): void
}

/** 构造参数 */
export interface CreateProviderOptions {
  /** 房间标识（CRDT 文档名）。短码应在此之前映射好 */
  room: string
  /** 本机的用户信息，会写入 awareness */
  user: { name: string; color: string }
  /** ws 模式的协同服务地址，如 wss://192.168.1.10:8443/collab */
  serverUrl?: string
  /** p2p 模式的信令地址，如 wss://192.168.1.10:8443/signaling */
  signalingUrl?: string
  /**
   * 房间口令。
   * - ws 模式：作为 token 发给服务端校验，公开房间留空
   * - p2p 模式：用作端到端加密密钥，需 HTTPS
   */
  password?: string
  /**
   * 是否以观察者加入。ws 模式最终权限以服务端认证 scope 为准；
   * p2p 没有中心服务端，只能通过客户端只读与 awareness 标记约束，
   * 不能提供密码学上的强制只读。
   */
  readOnly?: boolean
}
