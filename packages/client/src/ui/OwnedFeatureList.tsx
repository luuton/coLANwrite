import { AppIcon, Icon } from './LobbyIcons.tsx'
import type { ReactNode } from 'react'
import type { OwnedFeature } from '@colanwrite/shared/ownedFeatures'

interface OwnedFeatureListProps {
  items: OwnedFeature[]
  itemCount: number
  itemName: string
  selectedIds: Set<string>
  query: string
  busy: boolean
  actions?: ReactNode
  toolbarNotice?: ReactNode
  rowAction?: (item: OwnedFeature) => ReactNode
  onQueryChange: (query: string) => void
  onToggleAll: () => void
  onToggle: (id: string) => void
  onOpen: (item: OwnedFeature) => void
  emptyMessage: string
  noMatchesMessage: string
  metadataText: (item: OwnedFeature) => string
}

function formatCreatedAt(ts: number): string {
  const date = new Date(ts)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function OwnedFeatureList({
  items, itemCount, itemName, selectedIds, query, busy, actions, toolbarNotice, rowAction,
  onQueryChange, onToggleAll, onToggle, onOpen, emptyMessage, noMatchesMessage, metadataText,
}: OwnedFeatureListProps) {
  const allSelected = items.length > 0 && items.every((item) => selectedIds.has(item.id))
  const selectedCount = items.filter((item) => selectedIds.has(item.id)).length
  const hiddenSelectedCount = [...selectedIds].filter((id) => items.every((item) => item.id !== id)).length
  const normalizedQuery = query.trim()

  const kind = itemName === '收集表' ? 'collect' : 'enroll'
  if (itemCount === 0) {
    return (
      <div className="managed-empty">
        <div className="managed-empty-art" aria-hidden="true">
          <AppIcon kind={kind} size={74} />
        </div>
        <strong>还没有{itemName}</strong>
        <p className="collect-muted">{emptyMessage}</p>
      </div>
    )
  }

  return (
    <>
      <div className="collect-join-row enroll-owned-search">
        <Icon name="search" size={17} />
        <input
          className="input room-input"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder={`按短码或标题筛选${itemName}`}
          aria-label={`按短码或标题筛选${itemName}`}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
        />
        {normalizedQuery && (
          <button type="button" className="btn-ghost" onClick={() => onQueryChange('')} disabled={busy}>
            清除
          </button>
        )}
      </div>

      <div className="enroll-owned-toolbar">
        <label>
          <input
            type="checkbox"
            checked={allSelected}
            onChange={onToggleAll}
            disabled={busy || items.length === 0}
            aria-label={`全选当前列表中的${itemName}`}
          />
          全选
        </label>
        <span className="enroll-owned-count">
          已选 {selectedCount} / {items.length}
          {normalizedQuery
            ? `（共 ${itemCount} 个${hiddenSelectedCount > 0 ? `，另有 ${hiddenSelectedCount} 个已选被筛选隐藏` : ''}）`
            : ''}
        </span>
        {(busy || selectedCount > 0) && actions}
      </div>
      {(busy || selectedCount > 0) && toolbarNotice}
      {items.length === 0 ? (
        <p className="collect-muted">{noMatchesMessage}</p>
      ) : (
        <ul className="collect-form-list">
          {items.map((item) => (
            <li key={item.id} className="enroll-owned-row">
              <input
                type="checkbox"
                checked={selectedIds.has(item.id)}
                onChange={() => onToggle(item.id)}
                disabled={busy}
                aria-label={`选择${itemName}「${item.title}」`}
              />
              <button
                type="button"
                className="collect-form-item"
                onClick={() => onOpen(item)}
                disabled={busy}
              >
                <AppIcon kind={kind} size={35} />
                <span className="collect-form-item-title">{item.title}</span>
                <span className="collect-form-item-meta">
                  短码 {item.id} · 创建于 {formatCreatedAt(item.createdAt)} · {metadataText(item)}
                </span>
              </button>
              {rowAction?.(item)}
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
