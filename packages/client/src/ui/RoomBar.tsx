import { AppIcon } from './LobbyIcons.tsx'
import { WorkspaceIcon } from './WorkspaceIcon.tsx'
import { useEffect, useState } from 'react'
import { normalizeShortCode, type CollabMode, type ResolvedBackend, type RoomKind } from '@colanwrite/shared'
import { useDialog } from './Dialog.tsx'
import { RoomInvitation } from './RoomInvitation.tsx'

interface RoomBarProps {
  room: string | null
  readOnly?: boolean
  mode: CollabMode
  requiresPassword: boolean
  backend: ResolvedBackend | null
  roomKind?: RoomKind
  onJoin: (code: string, password?: string, readOnly?: boolean) => void
  onLeave: () => void
}

export function RoomBar({ room, mode, backend, readOnly = false, requiresPassword, roomKind = 'doc', onJoin, onLeave }: RoomBarProps) {
  const dialog = useDialog()
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)

  // 房间变化时清空输入框，避免残留上一次的短码
  useEffect(() => { setInput(''); setError(null) }, [room])

  const submit = (e: React.FormEvent): void => {
    e.preventDefault()
    const code = normalizeShortCode(input)
    if (!code) {
      setError('请输入 6 位短码（不含 0/O/1/I/L）')
      return
    }
    setError(null)
    onJoin(code)
  }

  if (room) {
    return (
      <div className="room-bar is-joined">
        <span className="room-label">
          <AppIcon kind={roomKind} size={26} />
          <span>{roomKind === 'sheet' ? '电子表格' : '协作文档'}</span>
        </span>
        <code className="room-code">{room}</code>
        {readOnly && <span className="readonly-chip">观察者</span>}
        <button type="button" className="btn-primary room-invite-btn" disabled={!backend}
          onClick={() => backend && void dialog.custom({
            title: '邀请协作者',
            render: ({ close }) => (
              <RoomInvitation room={room} mode={mode} backend={backend.origin} readOnly={readOnly}
                requiresPassword={requiresPassword} roomKind={roomKind} onClose={close} />
            ),
          })}>
          <WorkspaceIcon name="invite" size={16} /> 邀请
        </button>
        <button type="button" className="btn-ghost" onClick={onLeave}>
          <WorkspaceIcon name="leave" size={16} /> 离开
        </button>
      </div>
    )
  }

  return (
    <form className="room-bar" onSubmit={submit}>
      <input
        className="room-input"
        value={input}
        onChange={(e) => { setInput(e.target.value); setError(null) }}
        placeholder="输入 6 位房间短码"
        maxLength={8}
        aria-label="房间短码"
        aria-invalid={error ? 'true' : 'false'}
      />
      <button type="submit" className="btn-primary">加入</button>
      {error && <span className="field-error" role="alert">{error}</span>}
    </form>
  )
}
