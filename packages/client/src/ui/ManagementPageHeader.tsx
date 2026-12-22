import type { ReactNode } from 'react'
import { BrandMark } from './BrandMark.tsx'
import { AppIcon, Icon, type AppKind } from './LobbyIcons.tsx'
import { ThemeToggle } from './ThemeToggle.tsx'
import { WorkbenchMenuButton } from './WorkbenchShell.tsx'
import { withBackendQuery } from './navigation.ts'

export interface ManagementPageLink {
  href: string
  label: string
  target?: '_blank'
}

function linkIcon(href: string): 'home' | 'collect' | 'settings' | 'enroll' {
  if (href === '/') return 'home'
  if (href.startsWith('/collect')) return 'collect'
  if (href.startsWith('/enroll/admin')) return 'settings'
  return 'enroll'
}

/** 非工作台页面（填写页、学生选课页、/admin）沿用的独立页头。 */
export function ManagementNav({ links, children }: { links: ManagementPageLink[]; children?: ReactNode }) {
  return (
    <header className="management-page-header">
      <a className="management-page-brand" href={withBackendQuery('/')} aria-label="coLANwrite 首页">
        <BrandMark size={30} />
        <span>coLANwrite</span>
      </a>
      <nav className="management-page-nav" aria-label="页面导航">
        {children}
        {links.map((link) => (
          <a
            key={`${link.href}:${link.label}`}
            href={withBackendQuery(link.href)}
            target={link.target}
            rel={link.target === '_blank' ? 'noreferrer' : undefined}
          >
            <Icon name={linkIcon(link.href)} size={16} />
            {link.label}
            {link.target === '_blank' && <Icon name="upRight" size={14} />}
          </a>
        ))}
        <ThemeToggle />
      </nav>
    </header>
  )
}

interface ManagementPageHeaderProps {
  title: string
  description?: ReactNode
  /** 只放当前页相关的返回或跳转，不放全局导航（由共享侧栏承担）。 */
  links?: ManagementPageLink[]
  kind?: 'collect' | 'enroll'
  action?: ReactNode
}

/** 收集表/选课管理工作区的紧凑页内标题栏：标题、上下文字段和页内操作。 */
export function ManagementPageHeader({ title, description, links = [], kind = 'enroll', action }: ManagementPageHeaderProps) {
  return (
    <header className="management-page-titlebar">
      <div className="management-page-titlebar-main">
        <WorkbenchMenuButton />
        <div className="management-page-heading">
          <AppIcon kind={kind as AppKind} size={54} />
          <div>
            <h1>{title}</h1>
            {description && <p>{description}</p>}
          </div>
        </div>
      </div>
      <div className="management-page-titlebar-actions">
        {links.length > 0 && (
          <nav className="management-page-nav" aria-label="页面快捷入口">
            {links.map((link) => (
              <a
                key={`${link.href}:${link.label}`}
                href={withBackendQuery(link.href)}
                target={link.target}
                rel={link.target === '_blank' ? 'noreferrer' : undefined}
              >
                <Icon name={linkIcon(link.href)} size={16} />
                {link.label}
                {link.target === '_blank' && <Icon name="upRight" size={14} />}
              </a>
            ))}
          </nav>
        )}
        <ThemeToggle />
        {action}
      </div>
    </header>
  )
}
