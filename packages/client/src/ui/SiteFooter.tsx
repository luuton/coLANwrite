import { BrandMark } from './BrandMark.tsx'
import { withBackendQuery } from './navigation.ts'

export const REPO_URL = 'https://github.com/luuton/coLANwrite'
const LICENSE_URL = REPO_URL + '/blob/master/LICENSE'

/** 首页与邀请页共用：开源地址、文档入口、版本与隐私说明。 */
export function SiteFooter() {
  return (
    <footer className="site-footer">
      <nav className="footer-links" aria-label="项目链接">
        <a href={REPO_URL} target="_blank" rel="noreferrer noopener" title="github.com/luuton/coLANwrite">
          <BrandMark size={14} className="footer-mark" />
          GitHub 开源
        </a>
        <span className="footer-sep" aria-hidden="true">·</span>
        <a href={withBackendQuery('/guide')}>使用指南</a>
        <span className="footer-sep" aria-hidden="true">·</span>
        <a href={withBackendQuery('/status')}>连接诊断</a>
        <span className="footer-sep" aria-hidden="true">·</span>
        <a href={LICENSE_URL} target="_blank" rel="noreferrer noopener">MIT 许可证</a>
      </nav>
      <p className="footer-meta">
        <span className="footer-version">v{__APP_VERSION__}</span>
        <span className="footer-sep" aria-hidden="true">·</span>
        <span>数据不经公网，只在你和协作者之间传输</span>
      </p>
    </footer>
  )
}
