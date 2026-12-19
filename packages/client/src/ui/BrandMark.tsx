import { useId } from 'react'

interface BrandMarkProps {
  size?: number
  className?: string
}

/** 品牌图形：与 PWA 图标保持同一视觉语言（文档 + 协作对勾）。装饰性图标，文字标签由调用方提供。 */
export function BrandMark({ size = 32, className }: BrandMarkProps) {
  const gradientId = useId()
  return (
    <svg
      className={className ? `brand-mark ${className}` : 'brand-mark'}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#3b82f6" />
          <stop offset="1" stopColor="#1d4ed8" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15" fill={`url(#${gradientId})`} />
      <rect x="15" y="12" width="34" height="38" rx="4" fill="#ffffff" />
      <g fill="#2563eb">
        <rect x="21" y="19" width="22" height="3" rx="1.5" />
        <rect x="21" y="26" width="16" height="3" rx="1.5" />
        <rect x="21" y="33" width="22" height="3" rx="1.5" />
        <rect x="21" y="40" width="12" height="3" rx="1.5" />
      </g>
      <circle cx="45" cy="45" r="9" fill="#16a34a" stroke="#ffffff" strokeWidth="2.4" />
      <path
        d="M40.6 45.1 43.5 48l5.4-5.6"
        fill="none"
        stroke="#ffffff"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
