import { useEffect, useRef, useState } from 'react'
import type { EnrollPublicState, EnrollStatePush } from '@colanwrite/shared/enroll'
import { enrollEventsUrl } from '../../api/enroll.ts'
import { clientLog } from '../../log.ts'

const log = clientLog.child('enroll-live')

export type EnrollLiveStatus = 'disabled' | 'connecting' | 'open' | 'reconnecting'

/**
 * 订阅某个选课系统的名额变更推送。
 *
 * 服务端只广播脱敏公开快照（无名单/无他人学号，viewer 为 null）；
 * 这里只读不写。底层 WebSocket 断开后主动重建，重连成功服务端会立刻补发当前快照。
 */
export function useEnrollEvents(
  systemId: string | null,
  onState: (state: EnrollPublicState) => void,
  origin?: string | null,
): { status: EnrollLiveStatus } {
  const [status, setStatus] = useState<EnrollLiveStatus>(systemId ? 'connecting' : 'disabled')
  const callbackRef = useRef(onState)
  callbackRef.current = onState

  useEffect(() => {
    let disposed = false
    let socket: WebSocket | null = null
    let retryTimer: number | undefined
    let attempt = 0

    if (!systemId) {
      setStatus('disabled')
      return
    }
    setStatus('connecting')

    const schedule = () => {
      if (disposed || retryTimer !== undefined) return
      const delay = Math.min(5000, 800 * 2 ** Math.min(attempt, 3))
      attempt += 1
      retryTimer = window.setTimeout(() => {
        retryTimer = undefined
        connect()
      }, delay)
    }

    const connect = () => {
      if (disposed) return
      const url = enrollEventsUrl(systemId, origin ?? undefined)
      if (!url.startsWith('ws://') && !url.startsWith('wss://') && !url.startsWith('/')) {
        setStatus('reconnecting')
        schedule()
        return
      }
      try {
        socket = new WebSocket(url)
      } catch (error) {
        log.warn('connect-failed', error instanceof Error ? error.message : String(error))
        setStatus('reconnecting')
        schedule()
        return
      }
      setStatus((prev) => (prev === 'open' ? prev : attempt > 0 ? 'reconnecting' : 'connecting'))
      socket.onopen = () => {
        if (disposed) return
        attempt = 0
        setStatus('open')
      }
      socket.onmessage = (event) => {
        if (disposed) return
        try {
          const msg = JSON.parse(String(event.data)) as Partial<EnrollStatePush>
          if (msg.type === 'enroll-state' && msg.state && Array.isArray(msg.state.courses)) {
            callbackRef.current(msg.state)
          }
        } catch (error) {
          log.debug('bad-message', error instanceof Error ? error.message : String(error))
        }
      }
      socket.onerror = () => { /* onclose 会统一触发重连 */ }
      socket.onclose = () => {
        if (disposed) return
        socket = null
        setStatus('reconnecting')
        schedule()
      }
    }

    connect()
    return () => {
      disposed = true
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
      if (socket) {
        socket.onopen = null
        socket.onmessage = null
        socket.onerror = null
        socket.onclose = null
        try { socket.close(1000, '页面离开') } catch { /* 已断开 */ }
      }
    }
  }, [systemId, origin])

  return { status }
}
