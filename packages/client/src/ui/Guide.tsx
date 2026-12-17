import { useEffect } from "react"
import { BrandMark } from "./BrandMark.tsx"
import { REPO_URL, SiteFooter } from "./SiteFooter.tsx"

const README_URL = REPO_URL + "/blob/master/README.md"
const CONTRIBUTING_URL = REPO_URL + "/blob/master/CONTRIBUTING.md"

const TOC = [
  ["intro", "这是什么"],
  ["modes", "两种协作模式"],
  ["start", "5 分钟上手"],
  ["rooms", "房间、口令与观察者"],
  ["editing", "一起编辑"],
  ["offline", "离线与恢复"],
  ["privacy", "数据与隐私"],
  ["faq", "常见问题"],
  ["more", "更多资料"],
] as const

/** 站内二级页：面向第一次使用的用户，不要求读完整技术文档。 */
export function Guide() {
  useEffect(() => {
    document.title = "使用指南 · coLANwrite"
  }, [])

  return (
    <div className="guide">
      <header className="guide-header">
        <a className="guide-home" href="/">
          <BrandMark size={22} />
          <span>coLANwrite</span>
        </a>
        <a className="header-repo" href={REPO_URL} target="_blank" rel="noreferrer noopener">
          GitHub <span aria-hidden="true">↗</span>
        </a>
      </header>

      <section className="guide-hero">
        <p className="guide-eyebrow">使用指南</p>
        <h1>在局域网里，一起把文档写完</h1>
        <p className="guide-lead">
          coLANwrite 不建云端账号，也不把正文上传到公网。它让同一局域网里的设备直接互相协作，数据留在你自己的电脑上。
        </p>
        <div className="guide-cta">
          <a className="btn-primary" href="/">进入大厅</a>
          <a className="btn-secondary" href="#start">5 分钟上手</a>
        </div>
      </section>

      <div className="guide-layout">
        <aside className="guide-toc">
          <nav aria-label="目录">
            <p className="guide-toc-title">目录</p>
            <ol>
              {TOC.map(([id, label]) => (
                <li key={id}><a href={"#" + id}>{label}</a></li>
              ))}
            </ol>
          </nav>
        </aside>

        <article className="guide-content">
          <section id="intro">
            <h2>这是什么</h2>
            <p>
              coLANwrite 是一个局域网内的多人协作文档编辑器。它基于 CRDT（无冲突复制数据类型），多个人同时打字、改表格、勾任务时，内容会自动合并，不需要有人先保存。
            </p>
            <div className="guide-grid">
              <div className="guide-feature">
                <strong>不依赖公网</strong>
                <span>断网也能继续写，恢复后自动合并。</span>
              </div>
              <div className="guide-feature">
                <strong>数据在你自己手里</strong>
                <span>不经过第三方云服务，没有账号体系。</span>
              </div>
              <div className="guide-feature">
                <strong>两种部署形态</strong>
                <span>小规模直连，大规模用一台电脑做服务端。</span>
              </div>
            </div>
          </section>

          <section id="modes">
            <h2>两种协作模式</h2>
            <p>在大厅或编辑页顶部可以随时切换。不确定选哪个时，先用服务器模式。</p>
            <div className="guide-table-wrap">
              <table className="guide-table">
                <thead>
                  <tr>
                    <th />
                    <th>P2P 直连</th>
                    <th>服务器模式</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th>数据路径</th>
                    <td>浏览器 ↔ 浏览器（WebRTC）</td>
                    <td>浏览器 ↔ 你的电脑（WebSocket）</td>
                  </tr>
                  <tr>
                    <th>服务器作用</th>
                    <td>只做信令介绍，可随时关闭</td>
                    <td>承载页面、协同、邀请与房间列表</td>
                  </tr>
                  <tr>
                    <th>适合人数</th>
                    <td>2–14 人</td>
                    <td>20–500 人</td>
                  </tr>
                  <tr>
                    <th>典型场景</th>
                    <td>临时讨论、课堂演示</td>
                    <td>课堂、社团、多人长期使用</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="guide-note">
              P2P 已建立的连接在信令服务器关闭后仍能继续协作，但新设备无法再加入。人数接近 13 人时，界面会提示切换到服务器模式。
            </p>
          </section>

          <section id="start">
            <h2>5 分钟上手</h2>
            <ol className="guide-steps">
              <li>
                <strong>让一台电脑当主机。</strong>
                Windows 双击 <code>start.cmd</code>；其他系统按
                <a href={README_URL} target="_blank" rel="noreferrer noopener"> README </a>
                的「快速开始」执行。首次运行会自动检查依赖并构建前端。
              </li>
              <li>
                <strong>打开主机打印的地址。</strong>
                终端会显示大厅地址和二维码。手机和电脑连同一个 Wi-Fi，扫码或直接打开地址。
              </li>
              <li>
                <strong>填写显示名。</strong>
                名字会出现在别人的光标和在线列表上，不能留空。
              </li>
              <li>
                <strong>新建或加入房间。</strong>
                点「新建房间」得到 6 位短码；已有房间直接输入短码加入。
              </li>
              <li>
                <strong>等状态显示「已同步」。</strong>
                首次同步完成前不要急着关闭服务端。
              </li>
            </ol>
            <p className="guide-note">
              首次访问会出现证书提示。开发证书是自签名的，需要先在设备上导入信任；正式部署请使用受信任的证书。详见<a href="#faq">常见问题</a>。
            </p>
          </section>

          <section id="rooms">
            <h2>房间、口令与观察者</h2>
            <h3>房间短码</h3>
            <p>
              每个房间有一个 6 位短码。创建者可以在大厅修改标题或关闭房间。关闭后旧链接会提示「该房间已关闭」，在线成员会立即断开。
            </p>
            <h3>房间口令</h3>
            <p>
              新建房间时填写口令即可启用保护，长度至少 8 位。加入的人必须输入正确口令。口令只在本次会话使用，不会写进分享链接，也不会明文保存在浏览器里。
            </p>
            <h3>邀请与二维码</h3>
            <p>
              进入房间后点顶部「邀请」，可以复制链接或让对方扫码。邀请会保留协作模式和服务器地址；口令需要单独告知对方。
            </p>
            <h3>观察者</h3>
            <p>
              加入时可以勾选「以观察者身份加入」，邀请时也可以勾选「邀请对方以观察者身份加入」。观察者能看到正文和远程光标，但不能编辑。身份由加入者自己选择，知道短码和口令的人仍可重新以编辑者身份加入。
            </p>
          </section>

          <section id="editing">
            <h2>一起编辑</h2>
            <ul>
              <li><strong>富文本：</strong>标题、加粗、斜体、删除线、列表、引用、代码块。</li>
              <li><strong>链接：</strong>选中文字后设置 HTTP、HTTPS 或 mailto 地址；危险协议会被拒绝。</li>
              <li><strong>表格：</strong>插入 3×3 表格后可增删行列、合并拆分单元格、切换表头。</li>
              <li><strong>任务列表：</strong>勾选状态会同步给其他人，Tab / Shift+Tab 调整层级。</li>
              <li><strong>远程光标：</strong>其他人的光标带名字和颜色，在线列表显示当前成员。</li>
              <li><strong>撤销与回放：</strong>撤销只影响本机操作；历史回放是只读预览，不会改回正文。</li>
            </ul>
          </section>

          <section id="offline">
            <h2>离线与恢复</h2>
            <p>
              页面壳首次加载后会被缓存，断网刷新仍能打开，本地内容从浏览器存储恢复。网络恢复后，新的修改会自动合并。
            </p>
            <p>
              服务器模式会把房间登记和正文保存在主机的数据目录，重启后可以恢复短码、标题、口令和正文；在线人数从零重新统计。备份时请先停服，再保留整个数据目录。
            </p>
            <p>
              编辑页侧栏的「云备份」可把当前文档上传到你自己配置的 WebDAV，也可以从云端拉回快照。备份与恢复都由浏览器直接访问该 WebDAV；地址、用户名和密码/令牌只保存在本机浏览器。恢复采用 CRDT 合并，不会删除本地已有内容。
            </p>
            <p className="guide-note">
              切换到 P2P 演示或停服前，请等双方都显示「已同步」。停服后已连接的 P2P 协作者仍可继续编辑，但新成员需要等信令服务恢复后才能加入。
            </p>
          </section>

          <section id="privacy">
            <h2>数据与隐私</h2>
            <ul>
              <li>没有账号、没有遥测，正文不会上传到项目方服务。</li>
              <li>服务器模式下，正文经过你指定的那台主机；P2P 模式下，正文不经过服务器。</li>
              <li>云备份只在你主动点击时由浏览器直传你填写的 WebDAV；地址与用户名、密码/令牌只保存在本机 localStorage，不进入 coLANwrite 服务端。</li>
              <li>房间口令以摘要形式用于进入校验，它保护的是「能不能进来」，不是正文加密。</li>
              <li>管理令牌只保存在本机浏览器；服务重启后，随机生成的管理令牌会变化。</li>
              <li>如果部署到公网，请使用受信任的证书、反向代理和访问控制，不要直接暴露开发证书。</li>
            </ul>
          </section>

          <section id="faq">
            <h2>常见问题</h2>
            <h3>浏览器提示证书不安全</h3>
            <p>
              局域网开发证书是自签名的。用 <code>npm run cert</code> 生成后导入系统信任库；生产环境请换成受信任的证书。不要在公网长期忽略证书警告。
              静态站页面连接另一台后端时，浏览器不会为后台请求弹出证书页；请先在「服务端」设置里打开一次后端地址并接受证书，或给后端配置受信任证书。
            </p>
            <h3>手机扫码打不开，或只有主机能访问</h3>
            <p>
              确认设备在同一个 Wi-Fi、地址端口正确、主机防火墙允许入站。部分公司或校园网络会隔离设备，此时需要换网络或使用服务器模式。
            </p>
            <h3>P2P 一直显示「同步中」</h3>
            <p>
              P2P 需要另一个真实的对端。同一浏览器的多个标签页走的是本地通道，不能代表真实直连；请用两台设备或两个独立浏览器进程测试。若两端都在线仍连不上，可能是浏览器隐藏了本地 IP，参考 README 的「跨设备 P2P 连不上」，或打开<a href="/status">连接诊断</a>。
            </p>
            <h3>显示已同步，但看不到对方的内容</h3>
            <p>
              先确认双方短码一致、模式一致、「服务端」指向同一台主机。首次进入时等「已同步」出现后再输入；服务器模式可在开发者工具里检查 <code>/collab</code> 的 WebSocket 是否连通。
            </p>
            <h3>页面更新后空白或仍是旧界面</h3>
            <p>
              重新执行前端构建并硬刷新。PWA 会自动更新缓存；若仍异常，先保留未同步内容，再清除站点缓存，不要直接清空浏览器数据。
            </p>
            <h3>云备份失败或提示 CORS</h3>
            <p>
              WebDAV 必须允许浏览器跨域（CORS），否则请求会在预检阶段被拦截。请让 WebDAV 允许当前页面来源，并放行 Methods <code>PUT, GET, OPTIONS</code> 与 Headers <code>Authorization, Content-Type</code>。浏览器无法区分网络不通与 CORS 被拦：若返回 401/403 请检查用户名和密码/令牌；404 表示恢复文件不存在或路径不对；409 表示父目录不存在。HTTPS 页面只能连接 https:// 的 WebDAV，HTTP 会明文传输凭据，建议仅在可信网络临时调试。
            </p>
            <h3>忘记房间口令怎么办</h3>
            <p>
              当前没有口令找回。创建者可以关闭该房间后重新创建；关闭前请先复制或备份正文。
            </p>
          </section>

          <section id="more">
            <h2>更多资料</h2>
            <ul className="guide-links">
              <li><a href={REPO_URL} target="_blank" rel="noreferrer noopener">GitHub 开源仓库</a></li>
              <li><a href={README_URL} target="_blank" rel="noreferrer noopener">README：部署、命令与已知边界</a></li>
              <li><a href={CONTRIBUTING_URL} target="_blank" rel="noreferrer noopener">参与协作：分支与合并流程</a></li>
            </ul>
          </section>
        </article>

        <aside className="guide-side" aria-label="快捷入口">
          <section className="guide-side-card">
            <h2>开始使用</h2>
            <a className="btn-primary btn-block" href="/">进入大厅</a>
            <a className="btn-secondary btn-block" href="/status">连接诊断</a>
          </section>
          <section className="guide-side-card">
            <h2>项目</h2>
            <ul className="guide-side-links">
              <li><a href={REPO_URL} target="_blank" rel="noreferrer noopener">GitHub 开源仓库</a></li>
              <li><a href={README_URL} target="_blank" rel="noreferrer noopener">README</a></li>
              <li><a href={CONTRIBUTING_URL} target="_blank" rel="noreferrer noopener">协作指南</a></li>
            </ul>
            <p className="guide-side-version">v{__APP_VERSION__} · MIT</p>
          </section>
          <p className="guide-side-note">
            数据只在你和协作者之间传输。连接诊断同样在本机进行，不会上传内容或口令。
          </p>
        </aside>
      </div>

      <SiteFooter />
    </div>
  )
}
