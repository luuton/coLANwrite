import * as Y from 'yjs'
import { WebrtcProvider } from 'y-webrtc'
import type { CollabMode, CreateProviderOptions } from '../types.ts'
import { BaseProvider } from './base.ts'

/**
 * p2p 模式适配器：浏览器间 WebRTC 直连（全连接网格）。
 *
 * 实测要点：
 * 1. simple-peer 默认 ICE 会访问公网 STUN（stun.l.google.com），
 *    与"不依赖公网"的目标冲突。局域网内清空 iceServers 仍可直连（文档 §5.7）。
 * 2. 信令服务挂掉后，已建立的数据通道继续工作；信令恢复后自动重连（实测）。
 * 3. 退场演示必须等到 synced=true 再关信令，否则会中断（文档 §5.3）。
 */
export class P2pProvider extends BaseProvider {
  readonly mode: CollabMode = 'p2p'
  readonly awareness: NonNullable<WebrtcProvider['awareness']>

  private provider: WebrtcProvider
  private readonly doc: Y.Doc
  private readonly opts: CreateProviderOptions

  constructor(doc: Y.Doc, opts: CreateProviderOptions) {
    super()
    if (!opts.signalingUrl) {
      throw new Error('[P2pProvider] 缺少 signalingUrl')
    }
    this.doc = doc
    this.opts = opts
    this.provider = this.build()
    // y-webrtc 总是创建 awareness，但类型上允许 undefined，这里做运行时兜底
    const aw = this.provider.awareness
    if (!aw) {
      throw new Error('[P2pProvider] awareness 不可用')
    }
    this.awareness = aw
    this.attachNetworkListeners()
  }

  private build(): WebrtcProvider {
    const provider = new WebrtcProvider(this.opts.room, this.doc, {
      signaling: [this.opts.signalingUrl!],
      password: this.opts.password || undefined,
      // 局域网场景不依赖公网 STUN：清空 ICE 服务器，仅用 host candidate
      peerOpts: { config: { iceServers: [] } },
      // 同浏览器多标签会走 BroadcastChannel，不能代表真实 P2P；
      // 保留默认行为，但测试必须用独立浏览器进程。
      filterBcConns: true,
    })

    provider.awareness.setLocalStateField('user', {
      name: this.opts.user.name,
      color: this.opts.user.color,
    })

    provider.on('synced', ({ synced }) => {
      if (this.isDestroyed()) return
      if (synced) {
        this.setPhase('connected')
        this.markSynced()
      }
    })

    provider.on('peers', ({ added, removed }) => {
      if (this.isDestroyed()) return
      // 有对端但尚未 synced，视为仍在连接
      if (added.length > 0 && !this.synced) this.setPhase('connecting')
      if (removed.length > 0 && provider.room?.webrtcConns.size === 0) {
        this.setPhase('reconnecting')
      }
      this.emitStatus()
    })

    provider.on('status', ({ connected }) => {
      if (this.isDestroyed()) return
      if (!connected) this.setPhase(this.synced ? 'reconnecting' : 'offline')
      else if (this.phase === 'offline') this.setPhase('connecting')
    })

    provider.awareness.on('change', () => this.onAwarenessChanged())

    // 首个对端建连可能需要数秒（ICE 协商），先标记为 connecting
    this.setPhase('connecting')
    return provider
  }

  protected selfClientId(): number {
    return this.doc.clientID
  }

  /**
   * p2p 的重连是自动的（信令与对端都会自行重试）。
   * 仅当底层已被断开且确实没有对端时才重建。
   */
  reconnect(): void {
    if (this.isDestroyed()) return
    const conns = this.provider.room?.webrtcConns.size ?? 0
    if (conns > 0) {
      this.setPhase('connected')
      return
    }
    try { this.provider.destroy() } catch { /* ignore */ }
    this.synced = false
    this.phase = 'connecting'
    this.provider = this.build()
    this.emitStatus()
  }

  protected doDestroy(): void {
    this.detachNetworkListeners()
    try { this.provider.destroy() } catch { /* ignore */ }
  }

  /** 当前直连的对端数量（诊断与演示用） */
  get peerConnections(): number {
    return this.provider.room?.webrtcConns.size ?? 0
  }

  get raw(): WebrtcProvider {
    return this.provider
  }
}
