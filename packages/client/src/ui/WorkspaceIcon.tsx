import type { CSSProperties } from 'react'

const paths = {
  B: 'M7 4h6a4 4 0 0 1 0 8H7zm0 8h7a4 4 0 0 1 0 8H7Z',
  I: 'M10 4h9M5 20h9M14.5 4l-5 16',
  S: 'M18 7c-.5-2-2.8-3-5.8-3C8.7 4 7 5.5 7 7.6c0 2.7 2.1 3.4 5 4.4m4.4 0A4.3 4.3 0 0 1 18 15.5C18 18 15.7 20 12 20c-3.3 0-5.4-1.6-6-3.7M3 12h18',
  U: 'M6.5 3v8a5.5 5.5 0 1 0 11 0V3M5 21h14',
  高亮: 'M5 15l4 4 3-1 9-9-6-6-9 9Zm1 1-3 3h6m-1-9 6 6',
  左: 'M3 5h18M3 10h12M3 15h18M3 20h12',
  中: 'M3 5h18M6 10h12M3 15h18M6 20h12',
  右: 'M3 5h18M9 10h12M3 15h18M9 20h12',
  '•': 'M4 5h.1M4 12h.1M4 19h.1M9 5h12M9 12h12M9 19h12',
  '1.': 'M3 5l2-1v5m-2 6c0-2.4 4-2.6 4 0 0 1.4-2 2.7-4 5h4m4-13h10M11 17h10',
  '☑': 'M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9M9 11l3 3 9-9',
  '❝': 'M10 5H8a5 5 0 0 0-5 5v7h7v-7H3m18-5h-2a5 5 0 0 0-5 5v7h7v-7h-7',
  '</>': 'M7 7l-5 5 5 5m10 0 5-5-5-5M14 4l-4 16',
  '—': 'M3 12h18',
  链接: 'M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2m-3-4a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2',
  图片: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM3 17l5-5 4 4 5-6 4 4M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0Z',
  表格: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM3 9h18M3 15h18M9 9v12m6-12v12',
  indent: 'M3 5h18M3 19h18M13 10h8M13 14h8M4 9l4 3-4 3',
  outdent: 'M3 5h18M3 19h18M13 10h8M13 14h8M8 9l-4 3 4 3',
  undo: 'M9 5 3 11l6 6M3 11h12a6 6 0 0 1 6 6v1',
  redo: 'M15 5l6 6-6 6m6-6H9a6 6 0 0 0-6 6v1',
  invite: 'M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1m3-13v6m-3-3h6',
  leave: 'M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m5-13 6 5-6 5m-6-5h12',
  sidebar: 'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM14 4v16',
  comment: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 3V6a2 2 0 0 1 2-2ZM8 9h8m-8 4h5',
  history: 'M3 5v5h5m-5 0a9 9 0 1 1 1 7m8-10v6l4 2',
  outline: 'M3 5h18M3 12h4M11 12h10M3 19h4M11 19h7',
  transfer: 'M7 20V4L2 9m5-5 5 5m5-5v16l5-5m-5 5-5-5',
  rowAdd: 'M3 3h18v7H3Zm4 14h10m-5-5v10',
  rowRemove: 'M3 3h18v7H3Zm4 14h10',
  colAdd: 'M3 3v18h7V3Zm14 4v10m-5-5h10',
  colRemove: 'M3 3v18h7V3Zm10 9h8',
  trash: 'M3 6h18M9 6V3h6v3m4 0-1 13a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6m5 4v7m4-7v7',
}

export function WorkspaceIcon({ name, size = 17 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth={name === 'B' ? 2.7 : 1.9} strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  )
}

/** 与斜杠菜单共用工具栏图标，H1 等标题级别直接显示文字。 */
export function ToolGlyph({ label, size }: { label: string; size?: number }) {
  const name = label === '▦' ? '表格' : label
  return Object.hasOwn(paths, name)
    ? <WorkspaceIcon name={name as keyof typeof paths} size={size} />
    : <>{label}</>
}

export function PeerAvatar({ name, color }: { name: string; color: string }) {
  return (
    <span className="peer-dot" style={{ '--peer-color': color } as CSSProperties} aria-hidden>
      {Array.from(name.trim())[0]?.toUpperCase() || '?'}
    </span>
  )
}
