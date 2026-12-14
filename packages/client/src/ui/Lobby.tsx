import { useCallback, useEffect, useRef, useState } from 'react'
import type { CollabMode, RoomSummary } from '@colanwrite/shared'
import {
  listRooms, createRoom, checkServer, checkRoomAccess, closeRoom, renameRoom,
  rememberRoomProtection, wasRoomProtected,
} from '../api/rooms.ts'
import { rememberOwnedRoom, getOwnerToken, forgetOwnedRoom, loadOwnedRooms } from '@colanwrite/shared'
import { normalizeShortCode, randomShortCode } from '@colanwrite/shared'
import { PwaPanel } from './PwaPanel.tsx'
import { useDialog } from './Dialog.tsx'
import { BackendPanel } from './BackendPanel.tsx'
import { BrandMark } from './BrandMark.tsx'
import { SiteFooter } from './SiteFooter.tsx'
import { TemplatePicker } from './TemplatePicker.tsx'
import type { TemplateId } from './templates.ts'
import { resolveBackend } from '@colanwrite/shared'

interface LobbyProps {
  userName: string
  onNameChange: (name: string) => void
  onEnterRoom: (code: string, password?: string, readOnly?: boolean, template?: TemplateId) => void
  initialObserveOnly: boolean
  mode: CollabMode
  invite: { code: string; rejected?: boolean; requiresPassword?: boolean } | null
  onCancelInvite: () => void
}

/** 首页：选择或创建房间。对应文档 §5.4 的方案 A（房间列表 + 手动短码）。 */
export function Lobby({ userName, onNameChange, onEnterRoom, initialObserveOnly, mode, invite, onCancelInvite }: LobbyProps) {
  const [rooms, setRooms] = useState<RoomSummary[]>([])
  const [serverOk, setServerOk] = useState<boolean | null>(null)
  const [loading, setLoading] = useState(true)
  const [code, setCode] = useState(invite?.code ?? '')
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [checking, setChecking] = useState(!!invite)
  const checkId = useRef(0)
  const [password, setPassword] = useState('')
  const [observeOnly, setObserveOnly] = useState(initialObserveOnly)
  const passwordRef = useRef<HTMLInputElement>(null)
  const [roomNeedsPassword, setRoomNeedsPassword] = useState(false)
  const dialog = useDialog()
  const [closing, setClosing] = useState<string | null>(null)
  /** 名字不能为空：作为协作身份会显示在光标与在线列表上 */
  const nameInvalid = userName.trim().length === 0
  /** 本机创建过的房间码，用于决定是否显示关闭按钮 */
  const [ownedCodes, setOwnedCodes] = useState<string[]>([])

  const refreshOwned = useCallback(() => {
    setOwnedCodes(loadOwnedRooms().map((r) => r.code))
  }, [])

  useEffect(() => { refreshOwned() }, [refreshOwned])

  const refresh = useCallback(async () => {
    // P2P 模式不需要服务器房间列表，也不应因 API 不可用而阻塞入房
    if (mode === 'p2p') {
      setLoading(false)
      setServerOk(null)
      setRooms([])
      return
    }
    setLoading(true)
    const [ok, list] = await Promise.all([checkServer(), listRooms()])
    setServerOk(ok)
    setRooms(list)
    setLoading(false)
  }, [mode])

  useEffect(() => { if (!invite) void refresh() }, [invite, refresh])

  const handleRename = useCallback(async (code: string, current: string) => {
    const token = getOwnerToken(code)
    if (!token) { setError('本机没有该房间的创建凭证，无法修改'); return }
    const next = await dialog.prompt({
      title: '修改房间标题',
      defaultValue: current,
      requireNonEmpty: true,
      maxLength: 80,
    })
    if (next === null) return
    const t = next.trim()
    if (!t) { setError('标题不能为空'); return }
    try {
      await renameRoom(code, t, token)
      await refresh()
    } catch (e) {
      setError('修改失败：' + (e instanceof Error ? e.message : String(e)))
    }
  }, [refresh])


  const handleClose = useCallback(async (code: string) => {
    const token = getOwnerToken(code)
    if (!token) {
      setError('本机没有该房间的创建凭证，无法关闭')
      return
    }
    const ok = await dialog.confirm({
      title: '关闭房间 ' + code + '？',
      description: '关闭后其他人将无法加入，已在线成员会被断开。',
      confirmText: '关闭房间',
      danger: true,
    })
    if (!ok) return

    setClosing(code)
    setError(null)
    try {
      await closeRoom(code, token)
      forgetOwnedRoom(code)
      refreshOwned()
      await refresh()
    } catch (e) {
      setError(`关闭失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setClosing(null)
    }
  }, [refresh, refreshOwned])

  const createWithTemplate = useCallback(async (template: TemplateId): Promise<void> => {
    setCreating(true)
    setError(null)
    try {
      if (mode === 'p2p') {
        // P2P 房间不需要服务端分配短码；本地生成后由信令发现对端
        const code = randomShortCode()
        if (password.trim()) rememberRoomProtection(code, true)
        onEnterRoom(code, password.trim() || undefined, observeOnly, template)
        return
      }
      const room = await createRoom(`${userName} 的房间`, password.trim() || undefined)
      // 记住归属凭证，之后才能关闭这个房间
      if (room.ownerToken) rememberOwnedRoom(room.code, room.ownerToken)
      onEnterRoom(room.code, password.trim() || undefined, observeOnly, template)
    } catch (e) {
      setError(`创建房间失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setCreating(false)
    }
  }, [mode, observeOnly, onEnterRoom, password, userName])

  const handleCreate = async (): Promise<void> => {
    if (nameInvalid) {
      setError('名字不能为空，请先填写名字')
      return
    }
    // 观察者身份创建的房间里写不进内容，直接跳过模板选择
    if (observeOnly) {
      await createWithTemplate('blank')
      return
    }
    // dialog.custom 只能回传「是否确认」，选中的模板先记在闭包里
    const chosen = { id: 'blank' as TemplateId }
    const ok = await dialog.custom({
      title: '选择模板',
      render: ({ close }) => (
        <TemplatePicker
          initial={chosen.id}
          onChange={(id) => { chosen.id = id }}
          onCancel={() => close(false)}
          onConfirm={() => close(true)}
        />
      ),
    })
    if (!ok) return
    await createWithTemplate(chosen.id)
  }

  // 邀请、刷新、短码和列表共用入房检查。只有服务端能最终判定口令是否正确。
  const enterWithCheck = useCallback(async (rawCode: string, secret: string, rejected = false): Promise<void> => {
    const normalized = normalizeShortCode(rawCode)
    if (!normalized) {
      setError('短码格式不正确')
      return
    }
    if (mode === 'p2p') {
      // P2P 没有服务端房间记录：口令是否已设置只能依赖邀请参数或本机记忆
      const protectedP2p = invite?.requiresPassword || wasRoomProtected(normalized)
      if (rejected) {
        setCode(normalized)
        setRoomNeedsPassword(true)
        setError('无法加入，请检查口令')
        return
      }
      if (protectedP2p && !secret.trim()) {
        setCode(normalized)
        setRoomNeedsPassword(true)
        if (!invite) setError('该房间需要口令，请输入后点「加入」')
        return
      }
      onEnterRoom(normalized, secret.trim() || undefined, observeOnly)
      return
    }

    const id = ++checkId.current
    setChecking(true)
    setError(null)
    const access = await checkRoomAccess(normalized)
    if (id !== checkId.current) return
    setChecking(false)
    // 纯 P2P 房间可以没有注册记录。断网时也要允许先加载本地文档。
    if (access === 'closed' || (access === 'missing' && mode === 'ws')) {
      setRoomNeedsPassword(false)
      setError(access === 'closed' ? '该房间已关闭' : '该房间不存在，请确认短码')
      return
    }
    if (rejected || (access === 'protected' && !secret.trim())) {
      setCode(normalized)
      setRoomNeedsPassword(true)
      if (rejected) setError('无法加入，请检查口令或稍后重试')
      else if (!invite) setError('该房间需要口令，请输入后点「加入」')
      return
    }
    if (mode === 'ws' && access === 'public') {
      rememberRoomProtection(normalized, false)
      onEnterRoom(normalized, undefined, observeOnly)
      return
    }
    onEnterRoom(normalized, secret.trim() || undefined, observeOnly)
  }, [invite, mode, onEnterRoom, observeOnly])

  useEffect(() => {
    if (invite) void enterWithCheck(invite.code, '', invite.rejected)
    // 用户在检查期间退出，或 StrictMode 重挂载时，丢弃旧请求的结果。
    return () => { checkId.current++ }
  }, [invite, enterWithCheck])

  useEffect(() => {
    if (roomNeedsPassword && !checking) passwordRef.current?.focus()
  }, [roomNeedsPassword, checking])

  const handleJoin = (rawCode: string): void => {
    if (nameInvalid && !invite) {
      setError('名字不能为空，请先填写名字')
      return
    }
    if (!checking && !creating) void enterWithCheck(rawCode, password)
  }

  const passwordInput = (
    <input
      ref={passwordRef}
      className="room-input password-input"
      type="password"
      value={password}
      onChange={(e) => { setPassword(e.target.value); setError(null) }}
      onKeyDown={(e) => { if (e.key === 'Enter') handleJoin(code) }}
      placeholder={roomNeedsPassword ? '此房间需要口令' : '房间口令（可留空）'}
      aria-label="房间口令"
      autoComplete="off"
      disabled={checking || creating}
    />
  )

  if (invite) {
    return (
      <div className="lobby">
        <header className="lobby-header">
          <div className="lobby-brand">
            <BrandMark size={30} />
            <h1>coLANwrite</h1>
          </div>
        </header>
        <section className="lobby-card">
          <h2>加入房间 <code className="room-code">{code}</code>
            {observeOnly && <span className="readonly-chip">观察者</span>}
          </h2>
          <p className="lobby-hint">{mode === 'p2p' ? 'P2P 直连' : '服务器模式'} · {resolveBackend()?.origin}</p>
          {checking && <p className="lobby-hint" role="status">正在检查房间…</p>}
          {roomNeedsPassword && passwordInput}
          {error && <p className="field-error" role="alert">{error}</p>}
          <div className="dialog-actions">
            <button type="button" className="btn-ghost" onClick={onCancelInvite}>返回房间列表</button>
            {roomNeedsPassword && (
              <button type="button" className="btn-primary" onClick={() => handleJoin(code)}
                disabled={checking || !password.trim()}>加入</button>
            )}
          </div>
        </section>
        <SiteFooter />
      </div>
    )
  }

  return (
    <div className="lobby">
      <header className="lobby-header">
        <div className="lobby-brand">
          <BrandMark size={38} />
          <h1>coLANwrite</h1>
        </div>
        <p className="lobby-tagline">
          局域网内实时协作，不依赖公网，数据留在你自己的设备上
        </p>
        <ul className="lobby-badges" aria-label="核心特性">
          <li>无需公网</li>
          <li>CRDT 实时合并</li>
          <li>离线可用</li>
          <li>开源</li>
        </ul>
        <p className="lobby-guide">
          <a href="/guide">第一次使用？查看使用指南 →</a>
        </p>
      </header>

      <section className="lobby-card">
        <h2>你的名字</h2>
        <input
          className="name-input name-input-lg"
          value={userName}
          onChange={(e) => {
            onNameChange(e.target.value)
            // 名字填写后，清掉「名字不能为空」这类提示，避免残留
            if (e.target.value.trim() && error?.includes('名字')) setError(null)
          }}
          aria-label="我的显示名"
          aria-invalid={nameInvalid ? 'true' : 'false'}
          placeholder="显示给其他协作者的名字"
          maxLength={16}
        />
        {nameInvalid ? (
          <p className="field-error" role="alert">名字不能为空，填写后才能创建或加入房间</p>
        ) : (
          <p className="lobby-hint">会显示在你的光标上，随时可改。</p>
        )}
      </section>

      <BackendPanel backend={resolveBackend()} />

      <section className="lobby-card">
        <h2>加入房间</h2>
        <div className="lobby-row">
          <input
            className="room-input"
            value={code}
            onChange={(e) => { setCode(e.target.value); setError(null); setRoomNeedsPassword(false) }}
            onKeyDown={(e) => { if (e.key === 'Enter') handleJoin(code) }}
            disabled={checking || creating}
            placeholder="6 位短码"
            maxLength={8}
            aria-label="房间短码"
          />
          <button
            type="button"
            className="btn-primary"
            onClick={() => handleJoin(code)}
            disabled={nameInvalid || checking || creating}
            title={nameInvalid ? '请先填写名字' : undefined}
          >
            加入
          </button>
        </div>
        {passwordInput}
        {error && <p className="field-error" role="alert">{error}</p>}
        <label className="observe-toggle">
          <input type="checkbox" checked={observeOnly} disabled={checking || creating}
            onChange={e => setObserveOnly(e.target.checked)} />
          <span>以观察者身份加入</span>
        </label>
        {observeOnly && <p className="lobby-hint">观察者可查看内容与他人光标，但不能编辑。</p>}

        <div className="lobby-divider"><span>或</span></div>

        <button
          type="button"
          className="btn-secondary btn-block"
          onClick={() => void handleCreate()}
          disabled={checking || creating || (mode !== 'p2p' && serverOk === false) || nameInvalid}
        >
          {creating ? '正在创建…' : '新建房间'}
        </button>
        <p className="lobby-hint">
          {mode === 'p2p'
            ? 'P2P 模式会在本机生成房间短码，不需要服务器分配。'
            : '上方口令框同时用于加入与新建：留空则创建公开房间。'}
        </p>
        {serverOk === false && (
          <p className="lobby-hint">
            未连接到协同服务。方案 A（P2P）下请直接输入短码加入，
            或使用 <code>npm run dev:full</code> 启动完整服务。
          </p>
        )}
      </section>

      <PwaPanel />

      <section className="lobby-card">
        <header className="panel-header">
          <h2>活跃房间</h2>
          {mode !== 'p2p' && (
            <button type="button" className="btn-ghost" onClick={() => void refresh()}>
              刷新
            </button>
          )}
        </header>
        {mode === 'p2p' ? (
          <p className="lobby-hint">P2P 模式不使用服务器房间列表，直接新建或输入短码。</p>
        ) : loading ? (
          <p className="lobby-hint">正在加载…</p>
        ) : rooms.length === 0 ? (
          <p className="lobby-hint">
            {serverOk === false ? '服务端未就绪，无法列出房间。' : '暂无活跃房间，创建一个吧。'}
          </p>
        ) : (
          <ul className="room-list">
            {rooms.map((r) => (
              <li key={r.code} className="room-row">
                <button type="button" className="room-item" onClick={() => handleJoin(r.code)}
                  disabled={checking || creating}>
                  <span className="room-item-code">{r.code}</span>
                  <span className="room-item-title">{r.title}</span>
                  <span className="room-item-users">
                    {r.hasPassword && <span title="需要口令">🔒 </span>}
                    {r.users} 人在线
                  </span>
                </button>
                {/* 只有本机创建的房间才显示关闭按钮 */}
                {ownedCodes.includes(r.code) && (
                  <>
                    <button
                      type="button"
                      className="room-rename"
                      title="修改标题（仅创建者可用）"
                      onClick={() => void handleRename(r.code, r.title)}
                    >
                      改名
                    </button>
                    <button
                      type="button"
                      className="room-close"
                      title="关闭房间（仅创建者可用）"
                      disabled={closing === r.code}
                      onClick={() => void handleClose(r.code)}
                    >
                      {closing === r.code ? '…' : '关闭'}
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <SiteFooter />
    </div>
  )
}
