import type { Awareness } from 'y-protocols/awareness'
import type {
  CollabMode,
  CollabPhase,
  CollabProvider,
  CollabStatus,
  StatusListener,
  SyncedListener,
  Unsubscribe,
} from '../types.ts'
import { readPeers } from '../awareness.ts'

/**
 * 两个适配器共用的状态机与事件分发。
 * 子类只需实现传输层相关逻辑：doConnect / doDestroy / selfClientId。
 */
export abstract class BaseProvider implements CollabProvider {
  abstract readonly mode: CollabMode
  abstract readonly awareness: Awareness

  protected phase: CollabPhase = 'connecting'
  protected synced = false

  private statusListeners = new Set<StatusListener>()
  private syncedListeners = new Set<SyncedListener>()
  private destroyed = false

  get status(): CollabStatus {
    return {
      phase: this.phase,
      synced: this.synced,
      peers: readPeers(this.awareness, this.selfClientId()),
    }
  }

  /** 自身 clientId，用于从 peers 中排除自己 */
  protected abstract selfClientId(): number

  on(event: 'status', cb: StatusListener): Unsubscribe
  on(event: 'synced', cb: SyncedListener): Unsubscribe
  on(event: 'status' | 'synced', cb: StatusListener | SyncedListener): Unsubscribe {
    if (event === 'status') {
      const fn = cb as StatusListener
      this.statusListeners.add(fn)
      return () => { this.statusListeners.delete(fn) }
    }
    const fn = cb as SyncedListener
    this.syncedListeners.add(fn)
    return () => { this.syncedListeners.delete(fn) }
  }

  protected setPhase(phase: CollabPhase): void {
    if (this.destroyed || this.phase === phase) return
    this.phase = phase
    this.emitStatus()
  }

  /**
   * 标记同步完成。幂等：重复调用不会重复触发。
   * `synced` 一旦为 true 不回退；断线由 phase 体现。
   */
  protected markSynced(): void {
    if (this.destroyed || this.synced) return
    this.synced = true
    this.emitStatus()
    this.syncedListeners.forEach((fn) => {
      try { fn() } catch (e) { console.error('[provider] synced listener error', e) }
    })
  }

  protected emitStatus(): void {
    if (this.destroyed) return
    const s = this.status
    this.statusListeners.forEach((fn) => {
      try { fn(s) } catch (e) { console.error('[provider] status listener error', e) }
    })
  }

  protected isDestroyed(): boolean {
    return this.destroyed
  }

  /** 子类在 awareness 变化时调用，让在线列表刷新 */
  protected onAwarenessChanged(): void {
    this.emitStatus()
  }

  abstract reconnect(): void

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.statusListeners.clear()
    this.syncedListeners.clear()
    this.doDestroy()
  }

  /** 释放底层资源，由子类实现 */
  protected abstract doDestroy(): void
}
