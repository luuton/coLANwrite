import * as Y from 'yjs'
import { HocuspocusProvider } from '@hocuspocus/provider'
import type { CollabMode, CreateProviderOptions } from '../types.ts'
import { BaseProvider } from './base.ts'
import { buildToken } from '../roomAuth.ts'

/**
 * ws 模式适配器：经 Hocuspocus 服务器中转（星型）。
 *
 * 实测要点（文档 §5.3）：
 * 服务端重启后，Hocuspocus 客户端的自动重试会卡在 close 状态，
 * provider.connect() 也救不回来；只有 destroy() 后新建实例才能恢复。
 * 因此 reconnect() 的实现是"销毁重建"，而不是简单地再 connect 一次。
 */
export class WsProvider extends BaseProvider {
  readonly mode: CollabMode = 'ws'
  get awareness(): NonNullable<HocuspocusProvider['awareness']> {
    return this.provider.awareness!
  }

  private provider: HocuspocusProvider
  private readonly doc: Y.Doc
  private readonly opts: CreateProviderOptions
  /** 服务端主动踢出后忽略后续状态事件，避免覆盖 auth-failed 提示 */
  private kicked = false

  constructor(doc: Y.Doc, opts: CreateProviderOptions) {
    super()
    if (!opts.serverUrl) {
      throw new Error('[WsProvider] 缺少 serverUrl')
    }
    this.doc = doc
    this.opts = opts
    this.access = opts.readOnly ? 'readonly' : 'read-write'
    this.provider = this.build()
    this.attachNetworkListeners()
  }

  private build(): HocuspocusProvider {
    const url = this.opts.serverUrl!
    const provider = new HocuspocusProvider({
      url,
      name: this.opts.room,
      document: this.doc,
      // 房间口令通过 token 传给服务端，格式见 shared/roomAuth.ts：
      // 观察者使用 ro: 前缀，编辑者口令中的保留前缀由 buildToken 转义。
      token: buildToken(this.opts.password ?? '', this.opts.readOnly === true),
      onAuthenticated: ({ scope }) => {
        if (this.isDestroyed()) return
        this.setAccess(scope === 'readonly' ? 'readonly' : 'read-write')
      },
      onStatus: ({ status }) => {
        if (this.isDestroyed() || this.kicked) return
        if (status === 'connected') {
          this.setPhase('connected')
        } else if (status === 'connecting') {
          // 已经同步过再回到 connecting，说明是断线重连
          this.setPhase(this.synced ? 'reconnecting' : 'connecting')
        } else {
          this.setPhase(this.synced ? 'reconnecting' : 'offline')
        }
      },
      onSynced: () => {
        if (this.isDestroyed()) return
        this.setPhase('connected')
        this.markSynced()
      },
      onAuthenticationFailed: () => {
        // 与离线区分：重连解决不了口令错误，界面应直接提示原因
        this.setPhase('auth-failed')
      },
      onClose: () => {
        if (this.isDestroyed()) return
        // 服务端主动踢出（管理员关闭房间等）只发送 CLOSE 协议消息，
        // 底层 WebSocket 不会断开，onStatus 不会触发，界面会一直停在"已连接/已同步"。
        // 用微任务等同步的 status 事件先处理：网络断线时 phase 已被改成重连/离线，
        // 只有仍处于 connected 才能判定为服务端踢出。
        queueMicrotask(() => {
          if (this.isDestroyed() || this.kicked || this.phase !== 'connected') return
          this.kicked = true
          this.synced = false
          this.phase = 'auth-failed'
          this.emitStatus()
          try { this.provider.configuration.websocketProvider.disconnect() } catch (error) { console.debug('[provider] 关闭底层连接失败', error) }
        })
      },
    })

    // 写入本地用户信息，供远程光标与在线列表使用
    const aw = provider.awareness
    if (!aw) throw new Error('[WsProvider] provider.awareness 为空，请检查 Hocuspocus 配置')
    // 手动重连保留了同一份 Y.Doc 和 clientID。新状态的时钟要接续旧值，
    // 否则其他用户会把重连后的身份和光标当作迟到消息忽略。
    const previous = this.provider?.awareness?.meta.get(aw.clientID)
    if (previous) aw.meta.set(aw.clientID, previous)
    aw.setLocalStateField('user', {
      name: this.opts.user.name,
      color: this.opts.user.color,
      readOnly: this.access === 'readonly',
    })
    aw.on('change', () => this.onAwarenessChanged())
    return provider
  }

  protected selfClientId(): number {
    return this.doc.clientID
  }

  /**
   * 强制重建底层 provider，保留同一个 Y.Doc。
   *
   * 实测结论（文档 §5.3）：
   * 浏览器环境下 wss 的自动重连通常可以自行恢复（原生 WebSocket 会重试），
   * 但 Node 侧的 ws 库在自签名证书被拒时会出现连接永久卡死的情况，
   * 且不同环境时序不稳定。因此这里提供一个可显式调用、行为确定的恢复路径：
   * 销毁重建，本地 Y.Doc 内容会完整回灌服务端，不会丢失。
   *
   * UI 上的"手动重连"按钮、以及检测到长时间 reconnecting 时的自动兜底，
   * 都应该调用这个方法，而不是依赖底层 provider 的隐式重试。
   */
  reconnect(): void {
    if (this.isDestroyed()) return
    console.debug('[provider] 重建 ws provider')
    try { this.provider.destroy() } catch (error) { console.debug('[provider] destroy 失败', error) }
    this.synced = false
    this.kicked = false
    this.phase = 'connecting'
    this.provider = this.build()
    this.emitStatus()
  }

  protected doDestroy(): void {
    this.detachNetworkListeners()
    try { this.provider.destroy() } catch (error) { console.debug('[provider] 关闭底层连接失败', error) }
  }

  /** 测试与诊断用：暴露底层实例只读引用 */
  get raw(): HocuspocusProvider {
    return this.provider
  }
}
