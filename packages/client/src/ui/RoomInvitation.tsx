import { useEffect, useMemo, useRef, useState } from 'react'
import { renderSVG } from 'uqr'
import type { CollabMode, RoomKind } from '@colanwrite/shared'
import { invitationUrl, isShareableAddress, needsLanAddress } from './invitation.ts'
import { clientLog } from '../log.ts'
import { copyText } from './clipboard.ts'

interface InvitationProps {
  room: string
  mode: CollabMode
  requiresPassword: boolean
  readOnly: boolean
  backend: string
  roomKind?: RoomKind
  onClose: () => void
}

export function RoomInvitation({ room, mode, backend, requiresPassword, readOnly, roomKind = 'doc', onClose }: InvitationProps) {
  const localPage = needsLanAddress(location.origin)
  const needAddress = localPage || needsLanAddress(backend)
  const [hosts, setHosts] = useState<Array<{ address: string; name: string }>>([])
  const [missing, setMissing] = useState<string[]>([])
  const [address, setAddress] = useState('')
  const [loading, setLoading] = useState(needAddress)
  const [feedback, setFeedback] = useState('')
  const [observeOnly, setObserveOnly] = useState(readOnly)
  const link = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!needAddress) return
    let disposed = false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2500)
    let addressUrl = '/api/lan-addresses'
    try {
      addressUrl = new URL('/api/lan-addresses', backend).toString()
    } catch { /* 非法后端地址时保持同源路径，后续由 resolveBackend 报错 */ }
    fetch(addressUrl, { signal: controller.signal, cache: 'no-store' })
      .then(async res => {
        if (!res.ok) return
        const data = await res.json() as {
          addresses?: string[]
          entries?: Array<{ address: string; name: string }>
          missing?: string[]
        }
        if (disposed) return
        const rawEntries = Array.isArray(data.entries) && data.entries.length > 0
          ? data.entries
          : (data.addresses ?? []).map(address => ({ address, name: '' }))
        const nextHosts = rawEntries
          .filter(entry => isShareableAddress(entry.address))
          .map(entry => ({ address: entry.address, name: typeof entry.name === 'string' ? entry.name : '' }))
        setMissing(data.missing ?? [])
        setHosts(nextHosts)
        setAddress(nextHosts[0]?.address ?? '')
      })
      .catch((error) => {
        // 旧服务端或离线时由用户手填，不影响邀请流程
        clientLog.debug('lan-address-fetch-failed', error instanceof Error ? error.message : String(error))
      })
      .finally(() => { clearTimeout(timer); if (!disposed) setLoading(false) })
    return () => { disposed = true; controller.abort(); clearTimeout(timer) }
  }, [needAddress, backend])

  const url = invitationUrl(location.href, backend, room, mode, address.trim(), requiresPassword, observeOnly, roomKind)
  const qr = useMemo(() => {
    if (!url) return { src: "", error: false }
    try {
      return {
        src: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(renderSVG(url, { border: 4, ecc: "M" })),
        error: false,
      }
    } catch (error) {
      // 超长链接等情况下 uqr 可能抛错，不能让整个邀请弹层崩溃
      clientLog.warn('qr-render-failed', error instanceof Error ? error.message : String(error))
      return { src: "", error: true }
    }
  }, [url])

  const copyLink = async (): Promise<void> => {
    if (!url) return
    const ok = await copyText(url)
    if (ok) {
      setFeedback('邀请链接已复制')
      return
    }
    link.current?.focus()
    link.current?.select()
    setFeedback('复制失败，已选中链接，请手动复制')
  }

  return (
    <div className="room-invite">
      <div className="invite-summary">
        <code className="room-code">{room}</code>
        {roomKind === 'sheet' && <span className="chip">电子表格</span>}
        <span>{mode === 'p2p' ? 'P2P 直连' : '服务器模式'}</span>
        {readOnly && <span className="readonly-chip">观察者</span>}
      </div>
      {loading && <p className="dialog-desc">正在获取局域网地址…</p>}
      {qr.src && <img className="invite-qr" src={qr.src} alt="加入房间二维码" />}
      {qr.error && (
        <p className="field-error" role="alert">二维码生成失败，请复制下方链接发送给对方。</p>
      )}
      {needAddress && !loading && (
        <label className="invite-host">
          局域网地址
          {hosts.length > 0 ? (
            <select className="dialog-input" value={address}
              onChange={e => { setAddress(e.target.value); setFeedback('') }}>
              {hosts.map(host => (
                <option key={host.address} value={host.address}>
                  {host.name ? `[${host.name}] ${host.address}` : host.address}
                </option>
              ))}
            </select>
          ) : (
            <input className="dialog-input" placeholder="填写服务启动时显示的局域网地址"
              value={address} onChange={e => { setAddress(e.target.value); setFeedback('') }} />
          )}
        </label>
      )}
      {url ? (
        <>
          {!readOnly && (
            <label className="observe-toggle">
              <input type="checkbox" checked={observeOnly} onChange={e => {
                setObserveOnly(e.target.checked)
                setFeedback('')
              }} />
              <span>邀请对方以观察者身份加入</span>
            </label>
          )}
          {observeOnly && <p className="dialog-desc">链接默认以只读模式打开。对方仍可用短码自行选择身份。</p>}
          {missing.includes(address) && (
            <p className="field-error" role="alert">这个地址尚未配置安全证书，请换用其他局域网地址，或重启服务后再试。</p>
          )}
          <p className="dialog-desc">
            {needAddress ? '选择与对方同一网络的地址，再扫码加入。' : '扫码或打开链接加入。'}
            若房间设有口令，请单独告知对方。
          </p>
          <input ref={link} className="dialog-input" aria-label="邀请链接" value={url} readOnly
            onFocus={e => e.target.select()} />
        </>
      ) : !loading && <p className="dialog-desc">请填写可访问的局域网地址，也可在同一服务的大厅输入上方短码。</p>}
      <div className="dialog-actions">
        <span role="status">{feedback}</span>
        <button type="button" className="btn-ghost" onClick={onClose}>关闭</button>
        <button type="button" className="btn-primary" onClick={() => void copyLink()} disabled={!url}>
          复制链接
        </button>
      </div>
    </div>
  )
}
