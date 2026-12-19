import { useCallback, useEffect, useRef, useState } from 'react'
import type { CollabMode, RoomKind, RoomSummary } from '@colanwrite/shared'
import {
  listRooms, createRoom, checkServer, resolveJoinCode, closeRoom, renameRoom,
  rememberRoomProtection, wasRoomProtected,
} from '../api/rooms.ts'
import { rememberOwnedRoom, getOwnerToken, forgetOwnedRoom, loadOwnedRooms } from '@colanwrite/shared'
import { normalizeShortCode, randomShortCode, validatePassword } from '@colanwrite/shared'
import { PwaPanel } from './PwaPanel.tsx'
import { useDialog } from './Dialog.tsx'
import { BackendPanel } from './BackendPanel.tsx'
import { BrandMark } from './BrandMark.tsx'
import { ModeSwitch } from './ModeSwitch.tsx'
import { SiteFooter } from './SiteFooter.tsx'
import { isTemplateChoice, TemplatePicker, type NewRoomChoice } from './TemplatePicker.tsx'
import type { TemplateId } from './templates.ts'
import { resolveBackend } from '@colanwrite/shared'
import { canPersistOwnedFeatures, forgetOwnedFeature, getOwnedFeatureToken, loadOwnedFeatures, rememberOwnedFeature } from '@colanwrite/shared/ownedFeatures'
import { createEnrollSystem } from '../api/enroll.ts'
import { deleteForm, FormApiError } from '../api/forms.ts'
import { assignWithBackend, withBackendQuery } from './navigation.ts'

interface OwnedCollectRow {
  id: string
  title: string
  createdAt: number
}

interface LobbyProps {
  userName: string
  onNameChange: (name: string) => void
  onEnterRoom: (code: string, password?: string, readOnly?: boolean, template?: TemplateId, kind?: RoomKind) => void
  initialObserveOnly: boolean
  mode: CollabMode
  onModeChange: (mode: CollabMode) => void
  serverDisabled?: boolean
  serverDisabledReason?: string
  invite: { code: string; rejected?: boolean; requiresPassword?: boolean; kind?: RoomKind } | null
  onCancelInvite: () => void
}

/** 首页：选择或创建房间。对应文档 §5.4 的方案 A（房间列表 + 手动短码）。 */
export function Lobby({
  userName, onNameChange, onEnterRoom, initialObserveOnly, mode, onModeChange,
  serverDisabled = false, serverDisabledReason, invite, onCancelInvite,
}: LobbyProps) {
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
  /** 本机创建的收集表：也列在房间列表里，点开直接进管理页 */
  const [ownedCollects, setOwnedCollects] = useState<OwnedCollectRow[]>([])
  const [deletingCollect, setDeletingCollect] = useState<string | null>(null)
  /** 房间列表自身的操作反馈：与上方加入/新建错误分开，避免显示在看不见的位置或互相覆盖 */
  const [listError, setListError] = useState<string | null>(null)

  const refreshOwned = useCallback(() => {
    setOwnedCodes(loadOwnedRooms().map((r) => r.code))
  }, [])

  const refreshOwnedCollects = useCallback(() => {
    setOwnedCollects(loadOwnedFeatures('collect').map((item) => ({
      id: item.id, title: item.title, createdAt: item.createdAt,
    })))
  }, [])

  useEffect(() => { refreshOwned(); refreshOwnedCollects() }, [refreshOwned, refreshOwnedCollects])

  // 停留在本页时从其他标签页删了收集表，回到本页跟着更新
  useEffect(() => {
    const onFocus = (): void => { refreshOwnedCollects() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshOwnedCollects])

  const openOwnedCollect = useCallback((row: OwnedCollectRow): void => {
    assignWithBackend(`/collect?form=${encodeURIComponent(row.id)}`)
  }, [])

  const handleDeleteCollect = useCallback(async (row: OwnedCollectRow): Promise<void> => {
    const token = getOwnedFeatureToken('collect', row.id)
    if (!token) {
      setListError('当前浏览器没有该收集表的管理权限，无法删除')
      return
    }
    const ok = await dialog.confirm({
      title: `删除收集表「${row.title}」？`,
      description: '删除后全部填写记录、分片与填写链接都会失效，且不可恢复。',
      confirmText: '删除收集表',
      danger: true,
    })
    if (!ok) return
    setDeletingCollect(row.id)
    setListError(null)
    try {
      await deleteForm(row.id, token)
      forgetOwnedFeature('collect', row.id)
      refreshOwnedCollects()
    } catch (e) {
      if (e instanceof FormApiError && e.status === 404) {
        // 其他设备/后台已删除：清理失效的本机记录，避免列表永久残留。
        forgetOwnedFeature('collect', row.id)
        refreshOwnedCollects()
        setListError('该收集表已不存在，已从本机列表移除。')
      } else {
        setListError('删除失败：' + (e instanceof Error ? e.message : String(e)))
      }
    } finally {
      setDeletingCollect(null)
    }
  }, [dialog, refreshOwnedCollects])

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
    if (!token) { setListError('当前浏览器没有该房间的管理权限，无法修改'); return }
    const next = await dialog.prompt({
      title: '修改房间标题',
      defaultValue: current,
      requireNonEmpty: true,
      maxLength: 80,
    })
    if (next === null) return
    const t = next.trim()
    if (!t) { setListError('标题不能为空'); return }
    setListError(null)
    try {
      await renameRoom(code, t, token)
      await refresh()
    } catch (e) {
      setListError('修改失败：' + (e instanceof Error ? e.message : String(e)))
    }
  }, [dialog, refresh])


  const handleClose = useCallback(async (code: string) => {
    const token = getOwnerToken(code)
    if (!token) {
      setListError('当前浏览器没有该房间的管理权限，无法关闭')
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
    setListError(null)
    try {
      await closeRoom(code, token)
      forgetOwnedRoom(code)
      refreshOwned()
      await refresh()
    } catch (e) {
      setListError(`关闭失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setClosing(null)
    }
  }, [dialog, refresh, refreshOwned])

  const createWithTemplate = useCallback(async (template: TemplateId): Promise<void> => {
    const secretText = password.trim()
    if (secretText) {
      const invalid = validatePassword(secretText)
      if (invalid) { setError(`新建房间口令无效：${invalid}`); return }
    }
    const secret = secretText || undefined
    setCreating(true)
    setError(null)
    try {
      if (mode === 'p2p') {
        // P2P 房间不需要服务端分配短码；本地生成后由信令发现对端
        const code = randomShortCode()
        if (secret) rememberRoomProtection(code, true)
        // 新建房间始终以编辑者身份进入；观察者开关只作用于加入已有房间。
        onEnterRoom(code, secret, false, template)
        return
      }
      const room = await createRoom(`${userName} 的房间`, secret)
      // 记住归属凭证，之后才能关闭这个房间
      if (room.ownerToken) rememberOwnedRoom(room.code, room.ownerToken)
      onEnterRoom(room.code, secret, false, template)
    } catch (e) {
      setError(`创建房间失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setCreating(false)
    }
  }, [mode, onEnterRoom, password, userName])

  const handleCreate = async (): Promise<void> => {
    if (nameInvalid) {
      setError('名字不能为空，请先填写名字')
      return
    }
    // dialog.custom 只能回传「是否确认」，选中的模板/应用先记在闭包里
    const chosen = { id: 'blank' as NewRoomChoice }
    const ok = await dialog.custom({
      title: '新建房间或应用',
      render: ({ close }) => (
        <TemplatePicker
          initial={chosen.id}
          allowServerApps={mode !== 'p2p'}
          onChange={(choice) => { chosen.id = choice }}
          onCancel={() => close(false)}
          onConfirm={() => close(true)}
        />
      ),
    })
    if (!ok) return
    if (chosen.id === 'tool:collect') {
      const title = `${userName.trim().slice(0, 40) || '我的'} 的收集表`
      assignWithBackend(`/collect/new?title=${encodeURIComponent(title)}`)
      return
    }
    if (chosen.id === 'tool:enroll') {
      if (!canPersistOwnedFeatures()) {
        setError('无法保存管理权限：浏览器本地存储不可用或空间不足，请先允许站点存储并清理空间。')
        return
      }
      setCreating(true)
      setError(null)
      try {
        const title = `${userName.trim().slice(0, 40) || '我的'} 的选课系统`
        const created = await createEnrollSystem(title)
        if (!rememberOwnedFeature('enroll', {
          id: created.system.id,
          token: created.ownerToken,
          title: created.system.title,
          createdAt: created.system.createdAt,
        })) {
          setError('选课系统已创建但无法保存管理权限到本机存储，请恢复浏览器存储后重试。')
          return
        }
        assignWithBackend(`/enroll/admin?system=${encodeURIComponent(created.system.id)}`)
      } catch (e) {
        setError(`创建选课系统失败：${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setCreating(false)
      }
      return
    }
    if (chosen.id === 'tool:sheet') {
      const secretText = password.trim()
      if (secretText) {
        const invalid = validatePassword(secretText)
        if (invalid) { setError(`新建房间口令无效：${invalid}`); return }
      }
      const secret = secretText || undefined
      setCreating(true)
      setError(null)
      try {
        const title = `${userName.trim().slice(0, 40) || '我的'} 的电子表格`
        if (mode === 'p2p') {
          const code = randomShortCode()
          if (secret) rememberRoomProtection(code, true)
          onEnterRoom(code, secret, false, undefined, 'sheet')
          return
        }
        const room = await createRoom(title, secret, 'sheet')
        if (room.ownerToken) rememberOwnedRoom(room.code, room.ownerToken)
        onEnterRoom(room.code, secret, false, undefined, 'sheet')
      } catch (e) {
        setError(`创建电子表格失败：${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setCreating(false)
      }
      return
    }
    if (isTemplateChoice(chosen.id)) await createWithTemplate(chosen.id)
  }

  // 邀请、刷新、短码和列表共用入房检查。只有服务端能最终判定口令是否正确。
  const enterWithCheck = useCallback(async (rawCode: string, secret: string, rejected = false): Promise<void> => {
    const normalized = normalizeShortCode(rawCode)
    if (!normalized) {
      setError('短码格式不正确')
      return
    }
    if (mode === 'p2p') {
      // P2P 分支不做异步房间检查，必须在所有提前 return 前结束 checking；
      // 否则从「重新输入口令」以 invite 进入时 checking 初值为 true，口令输入框会一直禁用。
      setChecking(false)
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
      // 公开 P2P 房间不能携带残留口令，否则 y-webrtc 会用不同密钥发现房间，表现成一直连接中。
      onEnterRoom(normalized, protectedP2p ? (secret.trim() || undefined) : undefined, observeOnly, undefined, invite?.kind ?? 'doc')
      return
    }

    const id = ++checkId.current
    setChecking(true)
    setError(null)
    const resolved = await resolveJoinCode(normalized)
    if (id !== checkId.current) return
    setChecking(false)
    if (resolved.kind === 'collect' || resolved.kind === 'enroll') {
      setRoomNeedsPassword(false)
      const encoded = encodeURIComponent(resolved.code)
      if (resolved.kind === 'collect') {
        assignWithBackend(`/collect?form=${encoded}`)
      } else if (getOwnedFeatureToken('enroll', resolved.code)) {
        assignWithBackend(`/enroll/admin?system=${encoded}`)
      } else {
        assignWithBackend(`/enroll?system=${encoded}`)
      }
      return
    }
    if (resolved.kind === 'unavailable') {
      // 断网时也允许先加载本地文档（与原入房预检一致）。
      onEnterRoom(normalized, secret.trim() || undefined, observeOnly, undefined, invite?.kind ?? 'doc')
      return
    }
    if (resolved.kind === 'missing' || resolved.closed) {
      setRoomNeedsPassword(false)
      setError(resolved.kind === 'missing' ? '该房间不存在，请确认短码' : '该房间已关闭')
      return
    }
    if (rejected || (resolved.hasPassword && !secret.trim())) {
      setCode(normalized)
      setRoomNeedsPassword(true)
      if (rejected) setError('无法加入，请检查口令或稍后重试')
      else if (!invite) setError('该房间需要口令，请输入后点「加入」')
      return
    }
    if (!resolved.hasPassword) {
      rememberRoomProtection(normalized, false)
      onEnterRoom(normalized, undefined, observeOnly, undefined, resolved.roomKind)
      return
    }
    onEnterRoom(normalized, secret.trim() || undefined, observeOnly, undefined, resolved.roomKind)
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
      onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleJoin(code) }}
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
          <a className="lobby-brand" href={withBackendQuery('/')} title="返回主页">
            <BrandMark size={30} />
            <h1>coLANwrite</h1>
          </a>
        </header>
        <section className="lobby-card">
          <h2>加入房间 <code className="room-code">{code}</code>
            {invite.kind === 'sheet' && <span className="chip">电子表格</span>}
            {observeOnly && <span className="readonly-chip">观察者</span>}
          </h2>
          <p className="lobby-hint">{mode === 'p2p' ? 'P2P 直连' : '服务器模式'}</p>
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
        <a className="lobby-brand" href={withBackendQuery('/')} title="返回主页">
          <BrandMark size={38} />
          <h1>coLANwrite</h1>
        </a>
        <p className="lobby-tagline">
          局域网内实时协作，不依赖公网，数据留在你自己的设备上
        </p>
        <ul className="lobby-badges" aria-label="核心特性">
          <li>无需公网</li>
          <li>多人实时协作</li>
          <li>离线可用</li>
          <li>开源</li>
        </ul>
        <p className="lobby-guide">
          <a href={withBackendQuery('/guide')}>第一次使用？查看使用指南 →</a>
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

      <section className="lobby-card">
        <h2>协作模式</h2>
        <ModeSwitch
          mode={mode}
          peerCount={0}
          onChange={onModeChange}
          serverDisabled={serverDisabled}
          serverDisabledReason={serverDisabledReason}
        />
        <p className="lobby-hint">
          {mode === 'p2p'
            ? 'P2P 直连：设备之间直接连接，只依赖信令；适合小规模房间。'
            : '服务器模式：由服务端中转与持久化，适合较大规模；需要服务端在线。'}
        </p>
      </section>

      <BackendPanel backend={resolveBackend()} />

      <section className="lobby-card">
        <h2>加入房间</h2>
        <div className="lobby-row">
          <input
            className="room-input"
            value={code}
            onChange={(e) => { setCode(e.target.value); setError(null); setRoomNeedsPassword(false) }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) handleJoin(code) }}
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
            ? 'P2P 直连会直接生成房间短码，无需服务分配。'
            : '上方口令框同时用于加入与新建：留空则创建公开房间。'}
        </p>
        {serverOk === false && (
          <p className="lobby-hint">
            未连接到服务。可改用 P2P 直连直接输入短码加入，或联系管理员启动服务。
          </p>
        )}
      </section>

      <PwaPanel />

      <section className="lobby-card">
        <header className="panel-header">
          <h2>房间列表</h2>
          {mode !== 'p2p' && (
            <button type="button" className="btn-ghost" onClick={() => { refreshOwnedCollects(); void refresh() }}>
              刷新
            </button>
          )}
        </header>
        {mode === 'p2p' && (
          <p className="lobby-hint">P2P 直连不显示服务器房间列表；本机创建的收集表仍可在下方打开。</p>
        )}
        {listError && <p className="field-error" role="alert">{listError}</p>}
        {mode !== 'p2p' && loading ? (
          <p className="lobby-hint">正在加载…</p>
        ) : ownedCollects.length === 0 && rooms.length === 0 ? (
          <p className="lobby-hint">
            {mode === 'p2p'
              ? '暂无本机创建的收集表；可切换到服务器模式后创建。'
              : serverOk === false ? '服务尚未就绪，暂时无法列出房间。' : '暂无房间，创建一个吧。'}
          </p>
        ) : (
          <ul className="room-list">
            {/* 本机创建的收集表：与房间同一列表，点一下直接进管理页 */}
            {ownedCollects.map((item) => (
              <li key={`collect:${item.id}`} className="room-row">
                <button
                  type="button"
                  className="room-item"
                  onClick={() => openOwnedCollect(item)}
                  disabled={checking || creating}
                  title="打开收集表管理页（创建者）"
                >
                  <span className="room-item-code">{item.id}</span>
                  <span className="chip">收集表</span>
                  <span className="room-item-title">{item.title}</span>
                  <span className="room-item-users">本机创建 · 管理</span>
                </button>
                <button
                  type="button"
                  className="room-close"
                  title="删除收集表（仅创建者可用，不可恢复）"
                  aria-label={`删除收集表「${item.title}」`}
                  disabled={deletingCollect === item.id}
                  onClick={() => void handleDeleteCollect(item)}
                >
                  {deletingCollect === item.id ? '…' : '删除'}
                </button>
              </li>
            ))}
            {mode !== 'p2p' && rooms.map((r) => (
              <li key={r.code} className="room-row">
                <button type="button" className="room-item" onClick={() => handleJoin(r.code)}
                  disabled={checking || creating}>
                  <span className="room-item-code">{r.code}</span>
                  {r.kind === 'sheet' && <span className="chip">表格</span>}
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
