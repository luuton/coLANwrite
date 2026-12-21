import { BrandMark } from "./BrandMark.tsx"
import { Icon } from "./LobbyIcons.tsx"
import { withBackendQuery } from "./navigation.ts"
import { REPO_URL } from "./SiteFooter.tsx"
import { ThemeToggle } from "./ThemeToggle.tsx"

export function ReferenceHeader({ page }: { page: "guide" | "status" }) {
  return (
    <header className="guide-header">
      <a className="guide-home" href={withBackendQuery("/")} aria-label="coLANwrite 首页">
        <BrandMark size={32} />
        <span>coLANwrite</span>
      </a>
      <nav className="reference-nav" aria-label="页面导航">
        <a href={withBackendQuery("/")}><Icon name="home" size={16} />工作台</a>
        <a href={withBackendQuery("/guide")} aria-current={page === "guide" ? "page" : undefined}>
          <Icon name="guide" size={16} />使用指南
        </a>
        <a href={withBackendQuery("/status")} aria-current={page === "status" ? "page" : undefined}>
          <Icon name="pulse" size={16} />连接诊断
        </a>
      </nav>
      <ThemeToggle />
      <a className="reference-repo" href={REPO_URL} target="_blank" rel="noreferrer noopener">
        <Icon name="github" size={17} />GitHub<Icon name="upRight" size={14} />
      </a>
    </header>
  )
}
