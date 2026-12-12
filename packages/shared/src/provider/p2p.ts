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
    this.access = opts.readOnly ? 'readonly' : 'read-write'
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
      readOnly: this.access === 'readonly',
    })

    /**
     * 判断数据通道是否真的通了。
     *
     * 关键区分（踩过的坑）：
     *   - 「信令已连上」只代表能发现对端，不代表数据能送达
     *   - 「awareness 里有对端」只代表收到过对方的状态广播，
     *     跨设备 NAT 不通时同样可能出现（信令阶段就能转发 awareness）
     *
     * 因此真正的就绪判据只有两个，任一成立即可：
     *   1. 至少一条 WebRTC 数据通道建成且已同步（真实 P2P）
     *   2. 至少有一个 BroadcastChannel 对端（同浏览器多标签）
     *
     * 绝不能用"信令连上"冒充"已同步"——那会让用户在连不上时
     * 看到绿色的已同步状态，误以为协作正常。
     */
    const maybeMarkSynced = (): void => {
      if (this.isDestroyed()) return
      const room = provider.room
      if (!room) return

      const conns = [...room.webrtcConns.values()]
      const bcCount = room.bcConns.size

      // 任一通道可用即认为同步就绪：有已同步的 webrtc 对端，或有 bc 对端
      const webrtcReady = conns.some((c) => c.synced === true)
      const bcReady = bcCount > 0

      if (webrtcReady || bcReady) {
        this.setPhase('connected')
        this.markSynced()
      }
    }

    provider.on('synced', ({ synced }) => {
      if (this.isDestroyed() || !synced) return
      // y-webrtc 把空连接集合也视为全部已同步。清除内部标记，否则它会
      // 跳过下一条连接的 SyncStep2 回调，导致真正同步时没有事件。
      const room = provider.room
      if (room && room.webrtcConns.size === 0) room.synced = false
      maybeMarkSynced()
    })

    provider.on('peers', ({ added, removed }) => {
      if (this.isDestroyed()) return
      const room = provider.room
      const webrtcCount = room?.webrtcConns.size ?? 0
      const bcCount = room?.bcConns.size ?? 0

      if (added.length > 0 && !this.synced) this.setPhase('connecting')
      if (room && removed.length > 0 && webrtcCount === 0) room.synced = false
      if (removed.length > 0 && webrtcCount === 0 && bcCount === 0) {
        this.setPhase('reconnecting')
      }
      maybeMarkSynced()
      this.emitStatus()
    })

    /**
     * 信令连接状态。
     * 注意：信令连通 ≠ 协作就绪。这里只负责把"信令都断了"反映为离线，
     * 以及从离线恢复时回到 connecting，真正的就绪判定交给 maybeMarkSynced。
     */
    provider.on('status', ({ connected }) => {
      if (this.isDestroyed()) return
      if (!connected) {
        this.setPhase(this.synced ? 'reconnecting' : 'offline')
        return
      }
      if (this.phase === 'offline') this.setPhase('connecting')
      maybeMarkSynced()
    })

    provider.awareness.on('change', () => {
      // 仍以真实通道为准，避免仅凭在线列表误判。
      maybeMarkSynced()
      this.onAwarenessChanged()
    })

    // 首个对端建连可能需要数秒（ICE 协商），先标记为 connecting
    this.setPhase('connecting')
    return provider
  }

  protected selfClientId(): number {
    return this.doc.clientID
  }

  /**
   * p2p 的重连是自动的（信令与对端都会自行重试）。
   * 无对端时重新订阅信令，保留原 awareness 和编辑器的绑定。
   */
  reconnect(): void {
    if (this.isDestroyed()) return
    console.debug('[provider] 重新连接信令')
    const conns = this.provider.room?.webrtcConns.size ?? 0
    if (conns > 0 || this.provider.room?.bcConns.size) return
    const local = this.awareness.getLocalState()
    this.provider.disconnect()
    this.awareness.setLocalState(local)
    this.synced = false
    this.phase = 'connecting'
    this.provider.connect()
    this.emitStatus()
  }

  protected doDestroy(): void {
    this.detachNetworkListeners()
    this.provider.disconnect()
    try { this.provider.destroy() } catch (error) { console.debug('[provider] 关闭底层连接失败', error) }
  }

  /** 当前直连的对端数量（诊断与演示用） */
  get peerConnections(): number {
    return this.provider.room?.webrtcConns.size ?? 0
  }

  get raw(): WebrtcProvider {
    return this.provider
  }
}
