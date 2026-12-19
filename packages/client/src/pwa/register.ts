/**
 * Service Worker 注册。
 *
 * 作用：让页面壳（HTML/CSS/JS）被缓存，从而"服务器关闭后刷新页面仍能打开"。
 * 这是项目核心叙事的一部分，但有硬前提：必须在安全上下文（HTTPS）下，
 * 且证书被浏览器信任，否则注册会抛 SecurityError（文档 §5.1 实测）。
 */
import { registerSW } from 'virtual:pwa-register'
import { Capacitor } from '@capacitor/core'
import { clientLog } from '../log.ts'

export type PwaStatus = 'unsupported' | 'insecure' | 'registering' | 'registered' | 'failed'

export interface PwaState {
  status: PwaStatus
  /** 是否有新版本等待激活 */
  needRefresh: boolean
  /** 立即应用新版本并刷新 */
  update: () => void
}

let state: PwaState = {
  status: 'unsupported',
  needRefresh: false,
  update: () => {},
}

const listeners = new Set<(s: PwaState) => void>()

function emit(): void {
  for (const fn of listeners) fn(state)
}

export function onPwaStateChange(fn: (s: PwaState) => void): () => void {
  listeners.add(fn)
  fn(state)
  return () => { listeners.delete(fn) }
}

export function getPwaState(): PwaState {
  return state
}

/** 在应用启动时调用一次 */
export function initPwa(): void {
  // Capacitor 原生壳内没有可用的 PWA Service Worker，避免注册失败刷日志
  if (Capacitor.isNativePlatform()) {
    state = { ...state, status: 'unsupported' }
    emit()
    return
  }
  if (!window.isSecureContext) {
    state = { ...state, status: 'insecure' }
    emit()
    return
  }
  if (!('serviceWorker' in navigator)) {
    state = { ...state, status: 'unsupported' }
    emit()
    return
  }

  try {
    state = { ...state, status: 'registering' }
    emit()
    const update = registerSW({
      immediate: true,
      onNeedRefresh() {
        state = { ...state, needRefresh: true }
        emit()
      },
      onOfflineReady() {
        clientLog.info('offline-ready')
      },
      onRegisteredSW(_url: string, registration: ServiceWorkerRegistration | undefined) {
        state = { ...state, status: 'registered' }
        emit()
        if (registration) {
          setInterval(() => { void registration.update() }, 60 * 60 * 1000)
        }
      },
      onRegisterError(err: unknown) {
        clientLog.warn('register-failed', err instanceof Error ? err.message : String(err))
        state = { ...state, status: 'failed' }
        emit()
      },
    })

    state = {
      ...state,
      // 注册是异步的：状态只在 onRegisteredSW 回调后变为 registered，避免先显示成功再失败。
      update: () => { void update(true) },
    }
    emit()
  } catch (e) {
    clientLog.warn('init-failed', e instanceof Error ? e.message : String(e))
    state = { ...state, status: 'failed' }
    emit()
  }
}
