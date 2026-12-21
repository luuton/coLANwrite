import type { ReactNode } from 'react'
import { BrandMark } from './BrandMark.tsx'
import { AppIcon, Icon } from './LobbyIcons.tsx'
import { ThemeToggle } from './ThemeToggle.tsx'
import { withBackendQuery } from './navigation.ts'

export interface ManagementPageLink {
  href: string
  label: string
  target?: '_blank'
}

interface ManagementPageHeaderProps {
  title: string
  description?: ReactNode
  links: ManagementPageLink[]
  kind?: 'collect' | 'enroll'
  action?: ReactNode
}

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
            <Icon name={link.href === '/' ? 'home'
              : link.href.startsWith('/collect') ? 'collect'
              : link.href.startsWith('/enroll/admin') ? 'settings' : 'enroll'} size={16} />
            {link.label}
            {link.target === '_blank' && <Icon name="upRight" size={14} />}
          </a>
        ))}
        <ThemeToggle />
      </nav>
    </header>
  )
}

export function ManagementPageHeader({ title, description, links, kind = 'enroll', action }: ManagementPageHeaderProps) {
  return (
    <>
      <ManagementNav links={links} />
      <div className="management-page-heading">
        <AppIcon kind={kind} size={54} />
        <div>
          <h1>{title}</h1>
          {description && <p>{description}</p>}
        </div>
        {action}
      </div>
    </>
  )
}
