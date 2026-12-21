interface BrandMarkProps {
  size?: number
  className?: string
}

/** 页头、桌面图标与离线应用共用同一枚纸飞机。 */
export function BrandMark({ size = 32, className }: BrandMarkProps) {
  return (
    <img src="/icons/icon.svg" alt="" aria-hidden="true" width={size} height={size}
      className={className ? `brand-mark ${className}` : 'brand-mark'} />
  )
}
