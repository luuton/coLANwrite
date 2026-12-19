import { useEffect, useRef, useState } from 'react'
import { connectionAdvice, probeServer, type ServerProbe } from '../api/connectionProbe.ts'

/** 诊断独立于实际协作会话。不能把探测握手成功当作当前文档已同步。 */
export function ServerCheck({ origin, hidden = false }: { origin: string; hidden?: boolean }) {
  const [result, setResult] = useState<ServerProbe | 'checking' | null>(null)
  const active = useRef<AbortController | null>(null)
  useEffect(() => {
    setResult(null)
    return () => active.current?.abort()
  }, [origin])

  const check = async () => {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setResult('checking')
    const report = await probeServer(origin, false, controller.signal)
    if (!controller.signal.aborted) setResult(report)
  }

  const query = new URLSearchParams({ mode: 'ws' })
  if (origin !== location.origin) query.set('server', origin)
  return (
    <div className="server-check" hidden={hidden}>
      <span>当前修改尚未确认同步。服务 <strong>{origin}</strong></span>
      <button className="btn-reconnect" type="button" disabled={result === 'checking'} onClick={check}>
        {result === 'checking' ? '检测中…' : '检测连接'}
      </button>
      {result && result !== 'checking' && (
        <div role="status">
          <div className="server-check-results">
            <strong className={result.api.state === 'ok' ? 'is-ok' : ''}>
              服务接口 · {result.api.state === 'ok' ? '通过' : '失败'}
            </strong>
            <strong className={result.collab.state === 'ok' ? 'is-ok' : ''}>
              协作通道 · {result.collab.state === 'ok' ? '握手成功' : result.collab.state === 'info' ? '未启用' : '失败'}
            </strong>
          </div>
          <div>{connectionAdvice(result.api, result.collab)}</div>
          <div className="server-check-links">
            {result.api.state !== 'ok' && (
              <a href={origin + '/api/health'} target="_blank" rel="noreferrer">在新窗口检查服务</a>
            )}
            <a href={'/status?' + query.toString()} target="_blank" rel="noreferrer">查看完整诊断</a>
          </div>
        </div>
      )}
    </div>
  )
}
