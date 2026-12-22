import { useCallback, useEffect, useRef, useState } from 'react'
import type { CollabMode, RoomKind, RoomSummary } from '@colanwrite/shared'
import {
  listRooms, getRoom, createRoom, checkServer, resolveJoinCode, closeRoom, renameRoom,
  rememberRoomProtection, wasRoomProtected,
} from '../api/rooms.ts'
import { rememberOwnedRoom, getOwnerToken, forgetOwnedRoom, loadOwnedRooms } from '@colanwrite/shared'
import { normalizeShortCode, randomShortCode, resolveCredentialOrigin } from '@colanwrite/shared'
import { PwaPanel } from './PwaPanel.tsx'
import { useDialog } from './Dialog.tsx'
import { BrandMark } from './BrandMark.tsx'
import { ModeSwitch } from './ModeSwitch.tsx'
import { ThemeToggle } from './ThemeToggle.tsx'
import { Icon, AppIcon, type AppKind } from './LobbyIcons.tsx'
import { REPO_URL, SiteFooter } from './SiteFooter.tsx'
import { WorkbenchMenuButton, WorkbenchShell } from './WorkbenchShell.tsx'
import { isTemplateChoice, TemplatePicker, type NewRoomChoice } from './TemplatePicker.tsx'
import type { TemplateId } from './templates.ts'
import { canPersistOwnedFeatures, forgetOwnedFeature, getOwnedFeatureToken, loadOwnedFeatures, rememberOwnedFeature } from '@colanwrite/shared/ownedFeatures'
import { createEnrollSystem } from '../api/enroll.ts'
import { normalizeEnrollTitle } from '@colanwrite/shared/enroll'
import { deleteForm, FormApiError } from '../api/forms.ts'
import { assignWithBackend, withBackendQuery } from './navigation.ts'

const applications: { kind: AppKind; choice: NewRoomChoice; title: string; hint: string }[] = [
  { kind: 'doc', choice: 'blank', title: '协作文档', hint: '多人实时编写' },
  { kind: 'sheet', choice: 'tool:sheet', title: '电子表格', hint: '数据协同处理' },
  { kind: 'collect', choice: 'tool:collect', title: '收集表', hint: '信息收集与汇总' },
  { kind: 'enroll', choice: 'tool:enroll', title: '选课系统', hint: '课程报名与候补' },
]

interface OwnedAppRow {
  id: string
  title: string
  createdAt: number
}

/** 大厅本地列表额外保留不公开标记，便于本机创建者在「我创建的」里管理。 */
type RoomListItem = RoomSummary & { unlisted?: boolean }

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
  const [onlyMine, setOnlyMine] = useState(() => new URLSearchParams(location.search).get('view') === 'mine')
  const [keyword, setKeyword] = useState('')
  const [kind, setKind] = useState('all')
  const [ownedEnrolls, setOwnedEnrolls] = useState<OwnedAppRow[]>([])
  const listRef = useRef<HTMLElement>(null)
  const [rooms, setRooms] = useState<RoomListItem[]>([])
  const [serverOk, setServerOk] = useState<boolean | null>(null)
  const [loading, setLoading] = useState(true)
  const [code, setCode] = useState(invite?.code ?? '')
  const [error, setError] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [checking, setChecking] = useState(!!invite)
  const checkId = useRef(0)
  const autoCreateHandled = useRef(false)
  const [password, setPassword] = useState('')
  const [observeOnly, setObserveOnly] = useState(initialObserveOnly)
  const passwordRef = useRef<HTMLInputElement>(null)
  const [roomNeedsPassword, setRoomNeedsPassword] = useState(false)
  const dialog = useDialog()
  const modeRef = useRef(mode)
  modeRef.current = mode
  const [closing, setClosing] = useState<string | null>(null)
  /** 名字不能为空：作为协作身份会显示在光标与在线列表上 */
  const nameInvalid = userName.trim().length === 0
  /** 本机创建过的房间码，用于决定是否显示关闭按钮 */
  const [ownedCodes, setOwnedCodes] = useState(() => new Set<string>())
  /** 本机创建的收集表：也列在房间列表里，点开直接进管理页 */
  const [ownedCollects, setOwnedCollects] = useState<OwnedAppRow[]>([])
  const [deletingCollect, setDeletingCollect] = useState<string | null>(null)
  /** 房间列表自身的操作反馈：与上方加入/新建错误分开，避免显示在看不见的位置或互相覆盖 */
  const [listError, setListError] = useState<string | null>(null)

  const refreshOwned = useCallback(() => {
    setOwnedCodes(new Set(loadOwnedRooms().map((r) => r.code)))
  }, [])

  const refreshOwnedApps = useCallback(() => {
    setOwnedEnrolls(loadOwnedFeatures('enroll').map(({ id, title, createdAt }) => ({ id, title, createdAt })))
    setOwnedCollects(loadOwnedFeatures('collect').map((item) => ({
      id: item.id, title: item.title, createdAt: item.createdAt,
    })))
  }, [])

  useEffect(() => { refreshOwned(); refreshOwnedApps() }, [refreshOwned, refreshOwnedApps])

  // 浏览器前进/后退时同步「工作台 / 我创建的」视图
  useEffect(() => {
    const onPopState = (): void => {
      setOnlyMine(new URLSearchParams(location.search).get('view') === 'mine')
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  // 停留在本页时从其他标签页删了收集表，回到本页跟着更新
  useEffect(() => {
    const onFocus = (): void => { refreshOwnedApps() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshOwnedApps])

  const openOwnedCollect = useCallback((row: OwnedAppRow): void => {
    assignWithBackend(`/collect?form=${encodeURIComponent(row.id)}`)
  }, [])

  const handleDeleteCollect = useCallback(async (row: OwnedAppRow): Promise<void> => {
    const origin = resolveCredentialOrigin()
    const token = getOwnedFeatureToken('collect', row.id, origin ?? undefined)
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
      await deleteForm(row.id, token, origin ?? undefined)
      forgetOwnedFeature('collect', row.id, origin ?? undefined)
      refreshOwnedApps()
    } catch (e) {
      if (e instanceof FormApiError && e.status === 404) {
        // 其他设备/后台已删除：清理失效的本机记录，避免列表永久残留。
        forgetOwnedFeature('collect', row.id, origin ?? undefined)
        refreshOwnedApps()
        setListError('该收集表已不存在，已从本机列表移除。')
      } else {
        setListError('删除失败：' + (e instanceof Error ? e.message : String(e)))
      }
    } finally {
      setDeletingCollect(null)
    }
  }, [dialog, refreshOwnedApps])

  const refresh = useCallback(async () => {
    // P2P 模式不需要服务器房间列表，也不应因 API 不可用而阻塞入房
    if (mode === 'p2p') {
      setLoading(false)
      setServerOk(null)
      setRooms([])
      return
    }
    setLoading(true)
    const origin = resolveCredentialOrigin()
    const [ok, list] = await Promise.all([
      checkServer(origin ?? undefined),
      listRooms(origin ?? undefined),
    ])
    setServerOk(ok)
    // 不公开房间不出现在 /api/rooms：本机创建者查详情，仍可在「我创建的」里管理。
    const listed = new Set(list.map((room) => room.code))
    const missingOwned = loadOwnedRooms(origin ?? undefined)
      .map((room) => room.code)
      .filter((code) => !listed.has(code))
    const extras = await Promise.all(missingOwned.map(async (code): Promise<RoomListItem | null> => {
      try {
        const room = await getRoom(code, undefined, origin ?? undefined)
        if (!room.unlisted) return null
        return {
          code: room.code,
          title: room.title,
          kind: room.kind,
          users: room.users ?? 0,
          updatedAt: 0,
          hasPassword: room.hasPassword === true,
          unlisted: true,
        }
      } catch {
        return null
      }
    }))
    setRooms([...list, ...extras.filter((room): room is RoomListItem => room !== null)])
    setLoading(false)
  }, [mode])

  useEffect(() => { if (!invite) void refresh() }, [invite, refresh])

  const handleRename = useCallback(async (code: string, current: string) => {
    const origin = resolveCredentialOrigin()
    const token = getOwnerToken(code, origin ?? undefined)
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
      await renameRoom(code, t, token, origin ?? undefined)
      await refresh()
    } catch (e) {
      setListError('修改失败：' + (e instanceof Error ? e.message : String(e)))
    }
  }, [dialog, refresh])


  const handleClose = useCallback(async (code: string) => {
    const origin = resolveCredentialOrigin()
    const token = getOwnerToken(code, origin ?? undefined)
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
      await closeRoom(code, token, origin ?? undefined)
      forgetOwnedRoom(code, origin ?? undefined)
      refreshOwned()
      await refresh()
    } catch (e) {
      setListError(`关闭失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setClosing(null)
    }
  }, [dialog, refresh, refreshOwned])

  const createWithTemplate = useCallback(async (
    template: TemplateId, secretText: string, unlisted = false,
  ): Promise<void> => {
    const secret = secretText || undefined
    setCreating(true)
    setError(null)
    try {
      if (modeRef.current === 'p2p') {
        // P2P 房间不需要服务端分配短码；本地生成后由信令发现对端
        const code = randomShortCode()
        if (secret) rememberRoomProtection(code, true)
        // 新建房间始终以编辑者身份进入；观察者开关只作用于加入已有房间。
        onEnterRoom(code, secret, false, template)
        return
      }
      const origin = resolveCredentialOrigin()
      const room = await createRoom(`${userName} 的房间`, secret, 'doc', unlisted, origin ?? undefined)
      // 记住归属凭证，之后才能关闭这个房间
      if (room.ownerToken) rememberOwnedRoom(room.code, room.ownerToken, origin ?? undefined)
      onEnterRoom(room.code, secret, false, template)
    } catch (e) {
      setError(`创建房间失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setCreating(false)
    }
  }, [onEnterRoom, userName])

  const handleCreate = async (initial: NewRoomChoice = 'blank'): Promise<void> => {
    if (nameInvalid) {
      setError('名字不能为空，请先填写名字')
      return
    }
    // 仅确认后才从弹窗取回已校验的选择和口令；初始口令始终为空，由弹窗自己的输入决定。
    const defaultEnrollTitle = `${userName.trim().slice(0, 40) || '我的'} 的选课系统`
    const chosen = { id: initial, password: '', enrollTitle: '', unlisted: false }
    const ok = await dialog.custom({
      title: '新建房间或应用',
      render: ({ close }) => (
        <TemplatePicker
          initial={initial}
          password={chosen.password}
          defaultEnrollTitle={defaultEnrollTitle}
          allowServerApps={modeRef.current !== 'p2p'}
          allowUnlisted={modeRef.current !== 'p2p'}
          onCancel={() => close(false)}
          onConfirm={(choice, secret, meta) => {
            chosen.id = choice
            chosen.password = secret
            chosen.enrollTitle = meta?.title ?? ''
            chosen.unlisted = meta?.unlisted === true
            close(true)
          }}
        />
      ),
    })
    if (!ok) return
    if ((chosen.id === 'tool:collect' || chosen.id === 'tool:enroll') && modeRef.current === 'p2p') {
      setError('当前为 P2P 直连模式，收集表与选课系统需要服务器模式')
      return
    }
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
        const title = normalizeEnrollTitle(chosen.enrollTitle) ?? defaultEnrollTitle
        const origin = resolveCredentialOrigin()
        const created = await createEnrollSystem(title, origin ?? undefined)
        if (!rememberOwnedFeature('enroll', {
          id: created.system.id,
          token: created.ownerToken,
          title: created.system.title,
          createdAt: created.system.createdAt,
        }, origin ?? undefined)) {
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
      const secret = chosen.password || undefined
      setCreating(true)
      setError(null)
      try {
        const title = `${userName.trim().slice(0, 40) || '我的'} 的电子表格`
        if (modeRef.current === 'p2p') {
          const code = randomShortCode()
          if (secret) rememberRoomProtection(code, true)
          onEnterRoom(code, secret, false, undefined, 'sheet')
          return
        }
        const origin = resolveCredentialOrigin()
        const room = await createRoom(title, secret, 'sheet', chosen.unlisted, origin ?? undefined)
        if (room.ownerToken) rememberOwnedRoom(room.code, room.ownerToken, origin ?? undefined)
        onEnterRoom(room.code, secret, false, undefined, 'sheet')
      } catch (e) {
        setError(`创建电子表格失败：${e instanceof Error ? e.message : String(e)}`)
      } finally {
        setCreating(false)
      }
      return
    }
    if (isTemplateChoice(chosen.id)) await createWithTemplate(chosen.id, chosen.password, chosen.unlisted)
  }

  // 管理页的「新建」入口统一跳回工作台，并在这里复用同一套创建弹窗与流程。
  useEffect(() => {
    if (autoCreateHandled.current) return
    const requested = new URLSearchParams(location.search).get('new')
    if (!requested) return
    autoCreateHandled.current = true
    const url = new URL(location.href)
    url.searchParams.delete('new')
    history.replaceState(history.state, '', url.toString())
    const initial: NewRoomChoice = requested === 'enroll' || requested === 'tool:enroll'
      ? 'tool:enroll'
      : requested === 'collect' || requested === 'tool:collect'
        ? 'tool:collect'
        : requested === 'sheet' || requested === 'tool:sheet'
          ? 'tool:sheet'
          : 'blank'
    void handleCreate(initial)
    // 只在首次挂载处理一次；后续手动新建不依赖 URL 参数。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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
    const origin = resolveCredentialOrigin()
    const resolved = await resolveJoinCode(normalized, origin ?? undefined)
    if (id !== checkId.current) return
    setChecking(false)
    if (resolved.kind === 'collect' || resolved.kind === 'enroll') {
      setRoomNeedsPassword(false)
      const encoded = encodeURIComponent(resolved.code)
      if (resolved.kind === 'collect') {
        assignWithBackend(`/collect?form=${encoded}`)
      } else if (getOwnedFeatureToken('enroll', resolved.code, origin ?? undefined)) {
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
      placeholder={roomNeedsPassword ? '此房间需要口令' : '口令（可选）'}
      aria-label="房间口令"
      autoComplete="off"
      disabled={checking || creating}
    />
  )

  if (invite) {
    return (
      <div className="lobby invite-lobby">
        <header className="lobby-header">
          <a className="lobby-brand" href={withBackendQuery('/')} title="返回主页">
            <BrandMark size={30} />
            <h1>coLANwrite</h1>
          </a>
          <ThemeToggle className="lobby-theme-toggle" />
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

  const creatingDisabled = nameInvalid || checking || creating || (mode === 'ws' && serverOk === false)
  const switchList = (owned: boolean) => {
    if (owned !== onlyMine) {
      const url = new URL(location.href)
      if (owned) url.searchParams.set('view', 'mine')
      else url.searchParams.delete('view')
      history.pushState(null, '', url.toString())
    }
    setOnlyMine(owned)
    setKeyword('')
    setKind('all')
    if (owned) requestAnimationFrame(() => listRef.current?.scrollIntoView({ block: 'nearest' }))
    else window.scrollTo(0, 0)
  }
  const brand = <a className="desk-brand" href={withBackendQuery('/')} aria-label="coLANwrite 工作台">
    <BrandMark size={36}/><span className="desk-label">coLANwrite</span>
  </a>
  const createButton = <button type="button" className="btn-primary desk-create"
    onClick={() => { void handleCreate() }} disabled={creatingDisabled}
    aria-label={creating ? '正在创建…' : '新建房间'}>
    <Icon name="add" size={20} /><span className="desk-label">{creating ? '正在创建…' : '新建房间'}</span>
  </button>
  const filter = keyword.trim().toLowerCase()
  const matches = (title: string, id: string, type: AppKind) =>
    (kind === 'all' || kind === type) && (!filter || (id + ' ' + title).toLowerCase().includes(filter))
  const visibleRooms = mode === 'p2p' ? [] : rooms.filter(room =>
    (!onlyMine || ownedCodes.has(room.code)) && matches(room.title, room.code, room.kind ?? 'doc'))
  const visibleCollects = mode === 'p2p' ? [] : ownedCollects.filter(item => matches(item.title, item.id, 'collect'))
  const visibleEnrolls = mode === 'p2p' ? [] : ownedEnrolls.filter(item => matches(item.title, item.id, 'enroll'))
  const count = visibleCollects.length + visibleEnrolls.length + visibleRooms.length
  const empty = filter || kind !== 'all' ? '没有匹配的房间' : onlyMine ? '还没有创建房间'
    : mode === 'p2p' ? '当前为 P2P 直连模式' : serverOk === false ? '暂时无法获取房间列表' : '还没有房间'
  const emptyHint = filter || kind !== 'all' ? '试试其他名称、短码或类型' : mode === 'p2p' ? '通过房间短码加入，或切换到服务器模式查看列表'
    : serverOk === false ? '检查服务地址和网络连接后，点击刷新重新获取' : '新建房间，邀请伙伴一起协作'
  return (
    <WorkbenchShell
      className="lobby"
      active={onlyMine ? 'my' : 'workspace'}
      onSelectList={switchList}
      onCreate={() => { void handleCreate() }}
      creating={creating}
      createDisabled={creatingDisabled}
      serverOk={serverOk}
    >
      <header className="desk-top">
        <div className="desk-title">
          <WorkbenchMenuButton />
          <h1>{onlyMine ? '我创建的' : '工作台'}</h1>
          <div className="desk-mobile-brand">{brand}</div>
          <ThemeToggle className="desk-title-theme" />
        </div>
        <div className="desk-tools">
          <ModeSwitch mode={mode} peerCount={0} onChange={onModeChange}
            serverDisabled={serverDisabled} serverDisabledReason={serverDisabledReason} />
          <label className="desk-profile" title="点击修改显示名">
            <span className="desk-avatar" aria-hidden="true">{Array.from(userName.trim())[0] ?? '?'}</span>
            <input className="name-input" value={userName} maxLength={16}
              onChange={event => {
                onNameChange(event.target.value)
                if (event.target.value.trim() && error?.includes('名字')) setError(null)
              }}
              onFocus={event => event.target.select()}
              placeholder="你的名字" aria-label="我的显示名" aria-invalid={nameInvalid}/>
            <Icon name="edit" size={14}/>
          </label>
        </div>
        <div className="desk-create-mobile">{createButton}</div>
      </header>

      <section className="join-banner" aria-label="加入房间">
        <div className="join-copy">
          <h2>加入协作房间</h2>
          <p>{mode === 'ws' ? '输入房间短码，与局域网内的伙伴实时协作。' : '输入相同的房间短码，在设备之间直接协作。'}</p>
          <div className="join-controls">
            <label className="join-field">
              <Icon name="hash"/>
              <input className="room-input" value={code}
                onChange={event => { setCode(event.target.value); setError(null); setRoomNeedsPassword(false) }}
                onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) handleJoin(code) }}
                disabled={checking || creating} placeholder="6 位房间短码" maxLength={8} aria-label="房间短码"
                autoComplete="off" autoCapitalize="characters" spellCheck={false}/>
            </label>
            <label className="join-field"><Icon name="lock" size={17}/>{passwordInput}</label>
            <button type="button" className="btn-primary join-go" onClick={() => handleJoin(code)}
              disabled={nameInvalid || checking || creating}>
              {checking ? '检查中…' : '加入'} <Icon name="arrow" size={17}/>
            </button>
          </div>
          <label className="observe-toggle">
            <input type="checkbox" checked={observeOnly} disabled={checking || creating}
              onChange={event => setObserveOnly(event.target.checked)}/>
            <span>以观察者身份加入</span>
            {observeOnly && <small>仅查看</small>}
          </label>
          {(nameInvalid || error) && <p className="field-error" role="alert">
            {nameInvalid ? '请先在页面顶部填写你的显示名' : error}
          </p>}
        </div>
      </section>

      {mode === 'ws' && serverOk === false && <div className="desk-warning" role="status">
        当前服务不可用，请检查服务设置，或切换至 P2P 直连。
        <a href={withBackendQuery('/status')} className="inline-link">连接诊断</a>
      </div>}

      <section className="quick-section" aria-labelledby="quick-title">
        <h2 id="quick-title">快速新建</h2>
        <div className="quick-grid">
          {applications.map(app => {
            const unavailable = mode === 'p2p' && (app.kind === 'enroll' || app.kind === 'collect')
            return (
              <button key={app.kind} className="quick-action" type="button" disabled={creatingDisabled || unavailable}
                onClick={() => void handleCreate(app.choice)}>
                <AppIcon kind={app.kind} size={50} />
                <span><strong>{app.title}</strong><small>{unavailable ? '仅服务器模式可用' : app.hint}</small></span>
                <Icon name="upRight" size={16}/>
              </button>
            )
          })}
        </div>
      </section>

      <section className="desk-rooms" ref={listRef} aria-label="房间列表">
        <div className="rooms-heading">
          <h2>{onlyMine ? '我创建的' : '房间列表'}<span>{count}</span></h2>
          <div className="rooms-tools">
            <label className="rooms-query"><Icon name="search" size={16}/>
              <input type="search" value={keyword} onChange={e => setKeyword(e.target.value)}
                aria-label="搜索房间" placeholder="搜索名称或短码"/>
            </label>
            <label className="rooms-filter">
              <select value={kind} aria-label="筛选房间类型" onChange={e => setKind(e.target.value)}>
                <option value="all">全部类型</option>
                {applications.map(app => <option key={app.kind} value={app.kind}>{app.title}</option>)}
              </select>
              <Icon name="down" size={14}/>
            </label>
            <button type="button" className="rooms-refresh" title="刷新" aria-label="刷新"
              disabled={loading} onClick={() => { refreshOwned(); refreshOwnedApps(); void refresh() }}>
              <Icon name="refresh" size={16}/>
            </button>
          </div>
        </div>
        {listError && <p className="field-error" role="alert">{listError}</p>}
        {mode !== 'p2p' && loading ? <div className="desk-empty" role="status">正在获取房间…</div>
          : count === 0 ? (
            <div className="desk-empty" role="status">
              <img src="/icons/empty-folder.svg" alt="" width="132" height="83"/>
              <strong>{empty}</strong>
              <span>{emptyHint}</span>
            </div>
          ) : (
            <ul className="room-list">
              {visibleCollects.map(item => (
                <li key={`collect:${item.id}`} className="room-row">
                  <button type="button" className="room-item" onClick={() => openOwnedCollect(item)}
                    disabled={checking || creating} title="打开收集表管理页（创建者）">
                    <AppIcon kind="collect" size={32}/>
                    <span className="room-item-title">{item.title}</span>
                    <span className="room-item-code">{item.id}</span>
                    <span className="room-item-users">收集表 · 管理</span>
                  </button>
                  <button type="button" className="room-close" aria-label={`删除收集表「${item.title}」`}
                    disabled={deletingCollect === item.id} onClick={() => void handleDeleteCollect(item)}>
                    {deletingCollect === item.id ? '…' : '删除'}
                  </button>
                </li>
              ))}
              {visibleEnrolls.map(item => (
                <li key={`enroll:${item.id}`} className="room-row">
                  <button type="button" className="room-item" disabled={checking || creating}
                    onClick={() => assignWithBackend('/enroll/admin?system=' + encodeURIComponent(item.id))}>
                    <AppIcon kind="enroll" size={32}/>
                    <span className="room-item-title">{item.title}</span>
                    <span className="room-item-code">{item.id}</span>
                    <span className="room-item-users">选课系统 · 管理</span>
                  </button>
                </li>
              ))}
              {visibleRooms.map(r => (
                <li key={r.code} className="room-row">
                  <button type="button" className="room-item" onClick={() => handleJoin(r.code)} disabled={checking || creating}>
                    <AppIcon kind={r.kind ?? 'doc'} size={32}/>
                    <span className="room-item-title">
                      <span className="room-kind">{r.kind === 'sheet' ? '电子表格' : '协作文档'}</span>
                      {r.unlisted && <span className="room-badge">不公开</span>}{r.title}
                    </span>
                    <span className="room-item-code">{r.code}</span>
                    <span className="room-item-users">
                      {r.hasPassword && <span title="需要口令" aria-label="需要口令"><Icon name="lock" size={14}/></span>}
                      <Icon name="users" size={16}/>{r.users} 人在线
                    </span>
                  </button>
                  {ownedCodes.has(r.code) && <>
                    <button type="button" className="room-rename" onClick={() => void handleRename(r.code, r.title)}>改名</button>
                    <button type="button" className="room-close" disabled={closing === r.code}
                      onClick={() => void handleClose(r.code)}>{closing === r.code ? '…' : '关闭'}</button>
                  </>}
                </li>
              ))}
            </ul>
          )}
      </section>

      <footer className="desk-bottom">
        <PwaPanel />
        <a href={REPO_URL + '/blob/master/LICENSE'} target="_blank" rel="noreferrer">coLANwrite v{__APP_VERSION__} · MIT</a>
      </footer>
    </WorkbenchShell>
  )
}
