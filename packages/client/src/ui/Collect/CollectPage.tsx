import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { normalizeShortCode } from '@colanwrite/shared'
import {
  COLLECT_MAX_TITLE_LENGTH, type CollectForm, type CollectPublicForm,
} from '@colanwrite/shared/collect'
import {
  forgetOwnedFeature, getOwnedFeatureToken, loadOwnedFeatures, rememberOwnedFeature,
} from '@colanwrite/shared/ownedFeatures'
import {
  createForm, FormApiError, getForm, getPublicForm, type CollectFormCreateInput,
} from '../../api/forms.ts'
import { useUserName } from '../../hooks/useUserName.ts'
import { clientLog } from '../../log.ts'
import { BrandMark } from '../BrandMark.tsx'
import { SiteFooter } from '../SiteFooter.tsx'
import { OwnerTransferGenerator, OwnerTransferRedeemForm } from '../OwnerTransferPanels.tsx'
import { CollectFillPage } from './CollectFillPage.tsx'
import { CollectWorkspace } from './CollectWorkspace.tsx'
import { FormBuilder } from './FormBuilder.tsx'

function readInitialFormCode(): string | null {
  try {
    const raw = new URLSearchParams(window.location.search).get('form')
    return raw ? normalizeShortCode(raw) : null
  } catch {
    return null
  }
}

function readInitialTitle(): string | undefined {
  try {
    const raw = new URLSearchParams(window.location.search).get('title')
    const trimmed = raw?.trim().slice(0, COLLECT_MAX_TITLE_LENGTH)
    return trimmed ? trimmed : undefined
  } catch {
    return undefined
  }
}

function formErrorMessage(err: unknown): string {
  if (err instanceof FormApiError) {
    if (err.status === 404) return '未找到该收集表，或该收集表已失效'
    if (err.status === 401 || err.status === 403) {
      return '当前浏览器保存的管理权限已失效，无法进入管理页面；可以改为填写者身份打开'
    }
    return err.message
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return '请求超时，请检查网络连接后重试'
  }
  return err instanceof Error ? err.message : String(err)
}

function isOwnerAuthError(err: unknown): boolean {
  return err instanceof FormApiError && (err.status === 401 || err.status === 403)
}

function formatCreatedAt(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 更新地址栏但不触发路由重载；保留服务地址等查询参数，清掉新建预填参数 */
function writeFormToUrl(code: string | null): void {
  const url = new URL(window.location.href)
  url.searchParams.delete('new')
  url.searchParams.delete('title')
  if (code) url.searchParams.set('form', code)
  else url.searchParams.delete('form')
  const search = url.searchParams.toString()
  window.history.replaceState(null, '', search ? `/collect?${search}` : '/collect')
}

interface CollectLandingProps {
  initialTitle?: string
  onOpen: (code: string) => void
}

function CollectLanding({ initialTitle, onOpen }: CollectLandingProps) {
  const [joinCode, setJoinCode] = useState('')
  const [joinError, setJoinError] = useState<string | null>(null)
  const [owned, setOwned] = useState(() => loadOwnedFeatures('collect'))
  const [ownedQuery, setOwnedQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)
  const trimmedOwnedQuery = ownedQuery.trim().toLowerCase()
  const visibleOwned = trimmedOwnedQuery
    ? owned.filter((item) => item.id.toLowerCase().includes(trimmedOwnedQuery) || item.title.toLowerCase().includes(trimmedOwnedQuery))
    : owned

  const handleJoin = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const code = normalizeShortCode(joinCode)
    if (!code) {
      setJoinError('请输入有效的 6 位收集表短码')
      return
    }
    setJoinError(null)
    onOpen(code)
  }

  const handleCreate = async (input: CollectFormCreateInput): Promise<void> => {
    if (creating) return
    setCreating(true)
    setCreateError(null)
    try {
      const created = await createForm(input)
      rememberOwnedFeature('collect', {
        id: created.form.id,
        token: created.ownerToken,
        title: created.form.title,
        createdAt: created.form.createdAt,
      })
      onOpen(created.form.id)
    } catch (err) {
      clientLog.warn('collect-form-create-failed', err instanceof Error ? err.message : String(err))
      setCreateError(formErrorMessage(err))
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="collect-page collect-landing">
      <header className="collect-page-head">
        <a className="collect-back-link" href="/">← 返回大厅</a>
        <div className="collect-page-title">
          <BrandMark size={30} />
          <h1>收集表</h1>
        </div>
        <p className="collect-page-lead">
          默认只有创建者可见全部填写内容与汇总；填写者只填写并提交表单。
        </p>
      </header>

      <p className="collect-mode-note is-private">
        管理权限只保存在当前浏览器，没有账号体系或后门找回；换浏览器或清除浏览器数据前，
        请在原设备的收集表工作区生成一次性转移码，并在下方使用转移码导入。填写链接仍可正常使用。
      </p>

      <div className="collect-landing-grid">
        <section className="lobby-card collect-join-card">
          <h2>打开收集表</h2>
          <form className="collect-join-row" onSubmit={handleJoin}>
            <input
              className="input room-input"
              value={joinCode}
              onChange={(event) => { setJoinCode(event.target.value); setJoinError(null) }}
              placeholder="6 位收集表短码"
              maxLength={8}
              aria-label="收集表短码"
              autoComplete="off"
            />
            <button type="submit" className="btn btn-primary" disabled={!joinCode.trim()}>打开</button>
          </form>
          {joinError && <p className="field-error" role="alert">{joinError}</p>}
          <p className="collect-muted">
            在当前浏览器创建过该表时进入管理页面；否则显示填写表单。
          </p>

          <div className="lobby-divider"><span>使用转移码导入管理权限</span></div>
          <OwnerTransferRedeemForm
            idPrefix="collect-landing"
            note="在原设备的收集表工作区生成 12 位一次性转移码，输入后即可在本浏览器继续管理该收集表。"
          />

          <div className="lobby-divider"><span>我创建的收集表</span></div>
          <div className="collect-list-head">
            <span>创建记录</span>
            <button type="button" className="btn-ghost" onClick={() => setOwned(loadOwnedFeatures('collect'))}>
              刷新
            </button>
          </div>
          {owned.length > 0 && (
            <div className="collect-join-row enroll-owned-search">
              <input
                className="input room-input"
                value={ownedQuery}
                onChange={(event) => setOwnedQuery(event.target.value)}
                placeholder="按短码或标题筛选我创建的收集表"
                aria-label="按短码或标题筛选我创建的收集表"
                autoComplete="off"
                spellCheck={false}
              />
              {ownedQuery.trim() && (
                <button type="button" className="btn-ghost" onClick={() => setOwnedQuery('')}>清除</button>
              )}
            </div>
          )}
          {owned.length === 0 ? (
            <p className="collect-muted">当前浏览器还没有你创建的收集表；在右侧创建一个即可开始收集。</p>
          ) : visibleOwned.length === 0 ? (
            <p className="collect-muted">没有匹配的收集表。</p>
          ) : (
            <ul className="collect-form-list">
              {visibleOwned.map((item) => (
                <li key={item.id}>
                  <button type="button" className="collect-form-item" onClick={() => onOpen(item.id)}>
                    <span className="collect-form-item-title">{item.title}</span>
                    <span className="collect-form-item-meta">
                      短码 {item.id} · 创建于 {formatCreatedAt(item.createdAt)} · 创建者
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="lobby-card collect-create-card">
          <FormBuilder busy={creating} error={createError} initialTitle={initialTitle} onCreate={handleCreate} />
        </section>
      </div>

      <SiteFooter />
    </div>
  )
}

export function CollectPage() {
  const { name: userName, displayName, color: userColor, setName } = useUserName()
  const [activeCode, setActiveCode] = useState<string | null>(readInitialFormCode)
  const [initialTitle] = useState<string | undefined>(readInitialTitle)
  const [ownerToken, setOwnerToken] = useState<string | null>(null)
  const [ownerForm, setOwnerForm] = useState<CollectForm | null>(null)
  const [publicForm, setPublicForm] = useState<CollectPublicForm | null>(null)
  const [loadError, setLoadError] = useState<{ text: string; auth: boolean } | null>(null)
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    if (!activeCode) {
      setOwnerToken(null)
      setOwnerForm(null)
      setPublicForm(null)
      setLoadError(null)
      return
    }
    const controller = new AbortController()
    let alive = true
    const token = getOwnedFeatureToken('collect', activeCode)
    setOwnerToken(token)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    if (token) {
      getForm(activeCode, token, controller.signal)
        .then((form) => { if (alive) setOwnerForm(form) })
        .catch((err) => {
          if (!alive || controller.signal.aborted) return
          const message = formErrorMessage(err)
          clientLog.warn('collect-form-load-failed', activeCode + ': ' + message)
          setLoadError({ text: message, auth: isOwnerAuthError(err) })
        })
    } else {
      getPublicForm(activeCode, controller.signal)
        .then((form) => { if (alive) setPublicForm(form) })
        .catch((err) => {
          if (!alive || controller.signal.aborted) return
          const message = formErrorMessage(err)
          clientLog.warn('collect-form-load-failed', activeCode + ': ' + message)
          setLoadError({ text: message, auth: false })
        })
    }
    return () => { alive = false; controller.abort() }
  }, [activeCode, reloadToken])

  const openForm = useCallback((raw: string): void => {
    const code = normalizeShortCode(raw)
    if (!code) return
    writeFormToUrl(code)
    setActiveCode(code)
    setOwnerToken(null)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    setReloadToken((value) => value + 1)
    window.scrollTo(0, 0)
  }, [])

  const backToList = useCallback((): void => {
    writeFormToUrl(null)
    setActiveCode(null)
    setOwnerToken(null)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    window.scrollTo(0, 0)
  }, [])

  const retryLoad = useCallback((): void => {
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    setReloadToken((value) => value + 1)
  }, [])

  const openAsFiller = useCallback((): void => {
    if (!activeCode) return
    forgetOwnedFeature('collect', activeCode)
    setOwnerForm(null)
    setPublicForm(null)
    setLoadError(null)
    setReloadToken((value) => value + 1)
  }, [activeCode])

  if (activeCode && loadError) {
    return (
      <div className="collect-page collect-state-page">
        <section className="collect-state-card">
          <h1>无法打开收集表</h1>
          <p className="field-error" role="alert">{loadError.text}</p>
          <p className="collect-muted">收集表短码：{activeCode}</p>
          <div className="collect-state-actions">
            <button type="button" className="btn btn-primary" onClick={retryLoad}>重试</button>
            {loadError.auth && (
              <button type="button" className="btn btn-secondary" onClick={openAsFiller}>
                改为填写者身份打开
              </button>
            )}
            <button type="button" className="btn btn-ghost" onClick={backToList}>返回收集表入口</button>
          </div>
        </section>
      </div>
    )
  }

  if (ownerForm && ownerToken) {
    return (
      <div className="collect-page collect-page-workspace">
        <OwnerTransferGenerator
          kind="collect"
          id={ownerForm.id}
          ownerToken={ownerToken}
          compact
          buttonLabel="生成转移码"
        />
        <CollectWorkspace
          key={ownerForm.id}
          form={ownerForm}
          userName={userName}
          displayName={displayName}
          userColor={userColor}
          onNameChange={setName}
          mode="ws"
          ownerToken={ownerToken}
          onExit={backToList}
        />
      </div>
    )
  }

  if (publicForm) {
    return (
      <CollectFillPage
        key={publicForm.id}
        form={publicForm}
        defaultAuthor={displayName}
        onExit={backToList}
      />
    )
  }

  if (activeCode) {
    return (
      <div className="collect-page collect-state-page">
        <section className="collect-state-card">
          <h1>收集表</h1>
          <p className="collect-muted" role="status">正在加载收集表 {activeCode}…</p>
        </section>
      </div>
    )
  }

  return <CollectLanding initialTitle={initialTitle} onOpen={openForm} />
}
