import type { ReactNode } from 'react'
import { BrandMark } from './BrandMark.tsx'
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
}

export function ManagementPageHeader({ title, description, links }: ManagementPageHeaderProps) {
  return (
    <header className="management-page-header">
      <a className="management-page-brand" href={withBackendQuery('/')} aria-label="coLANwrite 首页">
        <BrandMark size={26} />
        <span>coLANwrite</span>
      </a>
      <div className="management-page-heading">
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      <nav className="management-page-nav" aria-label="页面导航">
        {links.map((link) => (
          <a
            key={`${link.href}:${link.label}`}
            href={withBackendQuery(link.href)}
            target={link.target}
            rel={link.target === '_blank' ? 'noreferrer' : undefined}
          >
            {link.label}
          </a>
        ))}
      </nav>
    </header>
  )
}
