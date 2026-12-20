import { useId } from 'react'

const paths = {
  home: 'M3 5a2 2 0 0 1 2-2h5v7H3z M14 3h5a2 2 0 0 1 2 2v5h-7z M3 14h7v7H5a2 2 0 0 1-2-2z M14 14h7v5a2 2 0 0 1-2 2h-5z',
  folder: 'M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 10h18',
  collect: 'M9 5H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-3 M9 3h6v4H9z M8 12h8 M8 16h5',
  enroll: 'm2 9 10-5 10 5-10 5z M6 11v6q6 4 12 0v-6 M22 9v7',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
  guide: 'M12 6q-4-3-10-1v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14',
  add: 'M5 12h14M12 5v14',
  server: 'M5 3h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M5 14h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2z M7 6.5h.8 M7 17.5h.8',
  peers: 'M9 5a3 3 0 1 0 6 0 3 3 0 0 0-6 0 M2 18a3 3 0 1 0 6 0 3 3 0 0 0-6 0 M16 18a3 3 0 1 0 6 0 3 3 0 0 0-6 0 M6.7 15.2l3.7-7.5m3.2 0 3.7 7.5M8 18h8',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  upRight: 'M6 18 18 6M7 6h11v11',
  edit: 'm15 5 4 4m-2-6a2 2 0 0 1 3 0l1 1a2 2 0 0 1 0 3L8 20l-5 1 1-5z',
  search: 'M3 10.5a7.5 7.5 0 1 0 15 0 7.5 7.5 0 1 0-15 0M16 16l5 5',
  refresh: 'M20 10A8 8 0 0 0 6 6L3 9m0-5v5h5m-4 5a8 8 0 0 0 14 4l3-3m0 5v-5h-5',
  lock: 'M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zm1 0V7a5 5 0 0 1 10 0v3m-5 4v3',
  hash: 'M10 3 6 21m12-18-4 18M4 8h17M3 16h17',
  settings: 'M9 4 10 2h4l1 2 2 1 2.5-.2 2 3.6L20 10v4l1.5 1.6-2 3.6L17 19l-2 1-1 2h-4l-1-2-2-1-2.5.2-2-3.6L4 14v-4L2.5 8.4l2-3.6L7 5z M8.5 12a3.5 3.5 0 1 0 7 0 3.5 3.5 0 1 0-7 0',
  down: 'm6 9 6 6 6-6',
  menu: 'M3 6h18M3 12h18M3 18h18',
  close: 'M6 6l12 12M6 18 18 6',
  users: 'M4 21v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2 M6 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0M17 4q5 3 0 6M18.5 14q3.5 1 3.5 6',
  cloud: 'M7 18H6a5 5 0 1 1 .4-10 6.2 6.2 0 0 1 12 1A4.5 4.5 0 0 1 18 18h-1 M9 15l2.5 2.5 4.5-5',
  check: 'm5 12 4.5 4.5L19 7',
  github: 'M9 21v-3.5c-3 .6-3.5-1.1-4.4-2.6M15 21v-3.5c0-1.2-.4-1.8-.9-2.2 3.4-.4 6.9-1.7 6.9-7 0-1.5-.6-2.6-1.5-3.6.1-.5.6-1.9-.2-3.5-1.5-.1-3.3.9-4.1 1.5a14 14 0 0 0-6.4 0C8 2.1 6.2 1.1 4.7 1.2c-.8 1.6-.3 3-.2 3.5C3.6 5.7 3 6.8 3 8.3c0 5.3 3.5 6.6 6.9 7-.5.4-.9 1-.9 2.2',
}

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg className="ui-icon" aria-hidden="true" focusable="false" width={size} height={size} viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>
}

const colors = {
  doc: ['#7bb5ff', '#3e78f4', '#2665e8'],
  sheet: ['#5be0b7', '#10b593', '#059679'],
  collect: ['#ffbf70', '#ff904b', '#f16b27'],
  enroll: ['#b49aff', '#8961f5', '#7344e6'],
}

export type AppKind = keyof typeof colors

/** 本地绘制，离线时也能区分不同应用。 */
export function AppIcon({ kind, size = 48 }: { kind: AppKind; size?: number }) {
  const id = useId()
  const [light, base, deep] = colors[kind]
  return (
    <svg width={size} height={size} viewBox="0 0 56 56" fill="none" aria-hidden="true" className="app-glyph">
      <defs>
        <linearGradient id={id} x1=".1" x2=".9" y1="0" y2="1">
          <stop stopColor={light}/><stop offset=".63" stopColor={base}/><stop offset="1" stopColor={deep}/>
        </linearGradient>
      </defs>
      {kind === 'enroll' ? <>
        <path d="M11 26v13q17 13 34 0V26" fill={deep}/>
        <path d="M11 25v10q18 12 34 0V25" fill={light}/>
        <path d="M50 24v14" stroke={base} strokeWidth="3"/><circle cx="50" cy="40" r="3" fill={base}/>
        <path d="M2 22q-1-2 2-3L25 8q3-2 6 0l22 11q3 2 0 4L31 34q-3 2-6 0z" fill={`url(#${id})`}/>
        <path d="M29 21 49 31" stroke="white" strokeOpacity=".85" strokeWidth="2.6" strokeLinecap="round"/>
      </> : <>
        <rect x="10" y="6" width="36" height="44" rx="7" fill={light} opacity=".45" transform="rotate(-12 28 28)"/>
        <path d="M17 5h16l13 13v26a6 6 0 0 1-6 6H17a6 6 0 0 1-6-6V11a6 6 0 0 1 6-6Z" fill={`url(#${id})`}/>
        <path d="M33 5v8a5 5 0 0 0 5 5h8z" fill="white" opacity=".77"/>
        <g stroke="white" strokeWidth="2.9" strokeLinecap="round" strokeLinejoin="round">
          {kind === 'doc' && <path d="M19 23h19M19 31h19M19 39h12"/>}
          {kind === 'sheet' && <path d="M19 23h19v16H19z M19 31h19M26 23v16"/>}
          {kind === 'collect' && <path d="m18 23 2.5 2.5L25 20m-7 11 2.5 2.5L25 28M30 24h8m-8 8h8M19 40h19"/>}
        </g>
      </>}
    </svg>
  )
}
