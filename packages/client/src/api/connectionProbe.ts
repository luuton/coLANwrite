import { toWsOrigin } from '@colanwrite/shared'
import { collabEnabled, isServiceInfo, signalingEnabled, type ServiceInfo } from '../hooks/useBackendCapabilities.ts'

export type ProbeState = 'idle' | 'running' | 'ok' | 'warn' | 'fail' | 'info'
export interface ProbeResult {
  state: ProbeState
  detail: string
  ms?: number
  /** 只记录固定错误码，避免服务返回的原始内容进入诊断报告。 */
  error?: string
}

function elapsed(start: number) {
  return Math.round(performance.now() - start)
}

async function probeJson(url: string, signal?: AbortSignal): Promise<{ result: ProbeResult; body?: unknown }> {
  const start = performance.now()
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal?.aborted) abort()
  else signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, 3000)
  try {
    const res = await fetch(url, {
      cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal,
    })
    if (!res.ok) {
      return { result: { state: 'fail', detail: `服务返回 HTTP ${res.status}`, error: 'http', ms: elapsed(start) } }
    }
    const body: unknown = await res.json().catch(() => null)
    if (controller.signal.aborted) throw new Error('aborted')
    return { body, result: { state: 'ok', detail: '服务可以访问', ms: elapsed(start) } }
  } catch {
    const timeout = controller.signal.aborted
    return { result: {
      state: 'fail', detail: timeout ? '请求超时或已取消' : '当前页面无法访问服务',
      error: timeout ? 'timeout' : 'network', ms: elapsed(start),
    } }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export async function probeApi(origin: string, signal?: AbortSignal): Promise<ProbeResult> {
  const { body, result } = await probeJson(origin + '/api/health', signal)
  if (result.state !== 'ok') return result
  if (body && typeof body === 'object' && 'ok' in body && body.ok === true) return result
  return { ...result, state: 'fail', detail: '服务没有返回健康检查数据', error: 'unexpected-body' }
}

/** 仅测试 /collab 升级握手。不要发送房间、口令或 Yjs 数据。信令通道另需校验 pong。 */
export function probeWebSocket(url: string, expectPong: boolean, signal?: AbortSignal): Promise<ProbeResult> {
  return new Promise(resolve => {
    const start = performance.now()
    let socket: WebSocket | undefined
    let settled = false
    const abort = () => finish('fail', '已取消', 'cancelled')
    function finish(state: ProbeState, detail: string, error?: string) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null
        try { socket.close() } catch { /* 已断开 */ }
      }
      resolve({ state, detail, ms: elapsed(start), ...(error ? { error } : {}) })
    }
    const timer = setTimeout(() => finish('fail', '连接超时', 'timeout'), 5000)
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      socket = new WebSocket(url)
      socket.onopen = () => {
        if (!expectPong) return finish('ok', '协作通道握手成功')
        try { socket?.send(JSON.stringify({ type: 'ping' })) }
        catch { finish('fail', '发送检测消息失败', 'send') }
      }
      socket.onmessage = event => {
        if (!expectPong) return
        try {
          if (JSON.parse(String(event.data))?.type === 'pong') finish('ok', '连接服务正常')
        } catch { /* 继续等待合法响应 */ }
      }
      socket.onerror = () => finish('fail', '连接失败', 'websocket-error')
      socket.onclose = event => finish('fail', '连接被关闭', 'close ' + event.code)
    } catch {
      finish('fail', '无法建立连接', 'websocket-unavailable')
    }
  })
}

export interface ServerProbe {
  info: ServiceInfo | null
  api: ProbeResult
  collab: ProbeResult
  signaling: ProbeResult
}

export async function probeServer(origin: string, includeSignaling: boolean, signal?: AbortSignal): Promise<ServerProbe> {
  // 手动复查须获取最新能力。旧后端没有 /api/info 时仍检测实际通道。
  const [api, metadata] = await Promise.all([probeApi(origin, signal), probeJson(origin + '/api/info', signal)])
  const info = isServiceInfo(metadata.body) ? metadata.body : null
  const ws = toWsOrigin(origin)
  const skip = (detail: string): ProbeResult => ({ state: 'info', detail })
  const [collab, signaling] = await Promise.all([
    collabEnabled(info) ? probeWebSocket(ws + '/collab', false, signal) : skip('未提供服务器协作'),
    !includeSignaling ? skip('未检测') : signalingEnabled(info)
      ? probeWebSocket(ws + '/signaling', true, signal) : skip('未提供 P2P 连接服务'),
  ])
  return { info, api, collab, signaling }
}

export function connectionAdvice(api: ProbeResult, collab: ProbeResult): string {
  if (collab.state === 'info') return '主机未开启服务器协作。请让主机启动完整服务，再核对邀请中的服务地址。'
  if (api.state !== 'ok') {
    if (api.error === 'unexpected-body') return '健康检查返回了其他内容。请核对服务地址是否指向后端，检查 /api/health 是否被转到首页。'
    if (api.error === 'http') return api.detail + '。请检查主机上的 /api/health 路由及代理设置。'
    if (collab.state === 'ok') return '协作通道握手成功，但服务接口不可用。请检查 /api/ 路由和跨域设置。'
    return '当前页面无法访问服务。请核对主机地址、端口和网络权限。在新窗口检查服务，遇到证书警告请先向主机确认。'
  }
  if (collab.state !== 'ok') return '服务接口可访问，但协作通道连接失败。请检查主机是否开启协作，反向代理是否允许 /collab 的 WebSocket 升级。'
  return '服务接口和协作通道握手均已通过。检测不校验房间或口令，请核对邀请信息并重连。'
}
