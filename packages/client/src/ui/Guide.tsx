import { useEffect, useState } from "react"
import { Icon } from "./LobbyIcons.tsx"
import { ReferenceHeader } from "./ReferenceHeader.tsx"
import { REPO_URL, SiteFooter } from "./SiteFooter.tsx"
import { withBackendQuery } from "./navigation.ts"

const TOC = [
  ["intro", "这是什么"],
  ["modes", "两种协作模式"],
  ["start", "5 分钟上手"],
  ["rooms", "房间、口令与观察者"],
  ["editing", "一起编辑"],
  ["apps", "收集表与选课"],
  ["offline", "离线与恢复"],
  ["privacy", "数据与隐私"],
  ["faq", "常见问题"],
  ["more", "更多资料"],
] as const

/** 书页与书签均为本地矢量图形，随页面缓存。 */
function GuideArt() {
  return (
    <svg className="guide-art" viewBox="0 0 400 210" aria-hidden="true">
      <defs>
        <linearGradient id="cover" x2=".45" y2="1">
          <stop stopColor="#9488ff" /><stop offset="1" stopColor="#5345d6" />
        </linearGradient>
        <linearGradient id="paper" x2="1" y2=".35">
          <stop stopColor="#f8faff" /><stop offset=".55" stopColor="white" /><stop offset="1" stopColor="#daddff" />
        </linearGradient>
        <linearGradient id="turn" x2="1" y2=".4">
          <stop stopColor="#cac8ff" /><stop offset=".16" stopColor="#f3f3ff" /><stop offset="1" stopColor="white" />
        </linearGradient>
        <filter id="guide-shadow" x="-30%" y="-50%" width="160%" height="200%">
          <feGaussianBlur stdDeviation="10" />
        </filter>
      </defs>
      <ellipse cx="210" cy="177" rx="94" ry="9" fill="#7b77dc" fillOpacity=".45" filter="url(#guide-shadow)" />
      <g transform="rotate(-8 210 110)">
        <ellipse cx="210" cy="105" rx="175" ry="58" fill="none" stroke="white" strokeWidth="1.5" opacity=".74" />
        <ellipse cx="210" cy="105" rx="155" ry="75" fill="none" stroke="#a9a7ff" strokeDasharray="3 6" />
        <circle cx="48" cy="127" r="5" fill="#aba4fb" />
        <circle cx="348" cy="69" r="6" fill="#fff" />
        <path d="M207 76 Q163 46 108 57 Q101 59 102 67 L116 147 Q117 155 125 154 Q171 150 210 174 Q249 150 295 154 Q303 155 304 147 L318 67 Q319 59 312 57 Q257 46 213 76Z" fill="#5146bd"/>
        <path d="M207 70 Q163 40 108 51 Q101 53 102 61 L116 141 Q117 149 125 148 Q171 144 210 168 Q249 144 295 148 Q303 149 304 141 L318 61 Q319 53 312 51 Q257 40 213 70Z" fill="url(#cover)"/>
        <path d="M112 59 Q176 39 210 72 Q244 39 308 59 L295 141 Q248 138 210 161 Q172 138 125 141Z" fill="#c4c5ff" />
        <path d="M115 55 Q174 27 210 72 Q246 27 305 55 L293 135 Q248 126 210 158 Q172 126 127 135Z" fill="#efefff" />
        <path d="M210 154 Q182 119 131 128 L118 46 Q171 28 210 72Z" fill="url(#paper)" stroke="#fff" />
        <path d="M210 154 Q238 119 289 128 L302 46 Q249 28 210 72Z" fill="url(#turn)" stroke="#fff" />
        <g fill="none" stroke="#bcc1ec" strokeLinecap="round" strokeWidth="4">
          <path d="M142 68 Q168 66 190 82M144 82 Q170 80 191 96M146 96 Q162 95 177 101" />
          <path d="M230 82 Q250 66 278 68M229 96 Q250 80 276 82M228 110 Q240 100 257 97" />
        </g>
        <path d="M262 114 Q268 112 278 112 L274 153 L266 145 L256 151Z" fill="#f8a97c" />
      </g>
      <g fill="white">
        <path d="M86 42 Q87 54 100 56 Q87 57 86 70 Q84 57 72 56 Q84 54 86 42Z" />
        <path d="M330 120 Q331 137 348 138 Q331 139 330 156 Q328 139 312 138 Q328 137 330 120Z" />
      </g>
      <path d="M323 21 Q324 30 333 31 Q324 32 323 41 Q322 32 313 31 Q322 30 323 21Z" fill="#fdad7c" />
    </svg>
  )
}

type GuideId = (typeof TOC)[number][0]

function GuideContents() {
  const [active, setActive] = useState<GuideId>("intro")

  useEffect(() => {
    const sections = TOC.map(([id]) => ({ id, section: document.getElementById(id) }))
    let frame = 0
    const update = () => {
      frame = 0
      // 页尾的短章节通常无法滚到视口顶部，仍需标记为当前章节。
      if (window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2) {
        const target = sections.find(({ id }) => "#" + id === location.hash)
        if (target?.section) {
          setActive(target.id)
          return
        }
        let last: GuideId | null = null
        for (const { id, section } of sections) {
          if (section && section.getBoundingClientRect().top <= 104) last = id
        }
        setActive(last ?? "more")
        return
      }
      let current: GuideId = "intro"
      for (const { id, section } of sections) {
        if (section && section.getBoundingClientRect().top <= 104) current = id
      }
      setActive(current)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update) }
    update()
    window.addEventListener("scroll", schedule, { passive: true })
    window.addEventListener("resize", schedule)
    window.addEventListener("hashchange", schedule)
    return () => {
      window.removeEventListener("scroll", schedule)
      window.removeEventListener("resize", schedule)
      window.removeEventListener("hashchange", schedule)
      cancelAnimationFrame(frame)
    }
  }, [])

  return (
    <aside className="guide-toc">
      <nav aria-label="目录">
        <p className="guide-toc-title"><Icon name="menu" size={16} />章节目录</p>
        <ol>
          {TOC.map(([id, label]) => (
            <li key={id}>
              <a href={"#" + id} aria-current={id === active ? "location" : undefined}>{label}</a>
            </li>
          ))}
        </ol>
        <select aria-label="跳转到章节" value={active} onChange={e => { location.hash = e.target.value }}>
          {TOC.map(([id, label], index) => (
            <option value={id} key={id}>{String(index + 1).padStart(2, "0")}　{label}</option>
          ))}
        </select>
      </nav>
    </aside>
  )
}

/** 站内二级页：面向第一次使用的用户，不要求读完整技术文档。 */
export function Guide() {
  useEffect(() => {
    document.title = "使用指南 · coLANwrite"
  }, [])

  return (
    <>
    <ReferenceHeader page="guide" />
    <main className="guide">
      <section className="guide-hero">
        <GuideArt />
        <h1>使用指南</h1>
        <p className="guide-lead">从创建第一个房间开始，了解如何邀请伙伴、一起编辑和离线协作。</p>
        <div className="guide-cta">
          <a className="btn-primary" href="#start">5 分钟上手<Icon name="arrow" size={16} /></a>
          <a className="btn-secondary" href="#faq">常见问题</a>
        </div>
      </section>

      <div className="guide-layout">
        <GuideContents />
        <article className="guide-content">
          <section id="intro">
            <h2>这是什么</h2>
            <p>
              coLANwrite 是一个局域网内的多人协作文档与电子表格工具。多人可以同时编辑文档、填写电子表格和勾选任务，内容会自动合并并同步，不需要有人先保存。
            </p>
            <div className="guide-grid">
              <div className="guide-feature">
                <Icon name="cloud" size={23} />
                <strong>不依赖公网</strong>
                <span>断网也能继续写，恢复后自动合并。</span>
              </div>
              <div className="guide-feature">
                <Icon name="lock" size={23} />
                <strong>数据在你自己手里</strong>
                <span>不经过第三方云服务，没有账号体系。</span>
              </div>
              <div className="guide-feature">
                <Icon name="peers" size={23} />
                <strong>两种协作方式</strong>
                <span>小组可以直连，整班协作用主机中转。</span>
              </div>
            </div>
          </section>

          <section id="modes">
            <h2>两种协作模式</h2>
            <p>在工作台或编辑页顶部可以随时切换。不确定选哪个时，先用服务器模式。</p>
            <div className="guide-table-wrap">
              <table className="guide-table" aria-label="两种协作模式对比">
                <thead>
                  <tr>
                    <th scope="col" />
                    <th scope="col">P2P 直连</th>
                    <th scope="col">服务器模式</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <th scope="row">连接方式</th>
                    <td>设备与设备之间直接连接</td>
                    <td>通过一台主机连接</td>
                  </tr>
                  <tr>
                    <th scope="row">主机作用</th>
                    <td>仅帮助设备发现对方，连接后可停止服务</td>
                    <td>提供页面、房间、协作与邀请</td>
                  </tr>
                  <tr>
                    <th scope="row">适合人数</th>
                    <td>2–14 人</td>
                    <td>20–500 人</td>
                  </tr>
                  <tr>
                    <th scope="row">典型场景</th>
                    <td>临时讨论、小组协作</td>
                    <td>课堂、社团、长期使用</td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="guide-note">
              P2P 直连建立后，停止服务仍可继续协作，但新成员将无法加入。人数接近 13 人时，界面会提示切换到服务器模式。
            </p>
          </section>

          <section id="start">
            <h2>5 分钟上手</h2>
            <ol className="guide-steps">
              <li>
                <strong>启动服务。</strong>
                在主机上启动 coLANwrite 服务（由管理员或主机操作者完成）。
              </li>
              <li>
                <strong>打开主机显示的地址。</strong>
                启动后会显示工作台地址和二维码。手机和电脑连同一个 Wi-Fi，扫码或直接打开地址。
              </li>
              <li>
                <strong>填写显示名。</strong>
                名字会出现在别人的光标和在线列表上，不能留空。
              </li>
              <li>
                <strong>新建或加入房间。</strong>
                在工作台顶部选择协作模式，点「新建房间」选模板，或在「快速新建」选择应用。已有房间可用邀请链接加入，服务器模式下也可以输入短码。
              </li>
              <li>
                <strong>等状态显示「已同步」。</strong>
                首次同步完成前不要急着停止服务。
              </li>
            </ol>
            <p className="guide-note">
              首次访问若提示证书不受信任，请按管理员指引信任证书；正式部署请使用受信任的证书。详见<a href="#faq">常见问题</a>。
            </p>
          </section>

          <section id="rooms">
            <h2>房间、口令与观察者</h2>
            <h3>房间短码</h3>
            <p>
              每个房间有一个 6 位短码。创建者可以在工作台修改标题或关闭房间。关闭后旧链接会提示「该房间已关闭」，在线成员会立即断开。
            </p>
            <h3>不公开房间</h3>
            <p>
              新建文档或电子表格时，可勾选「不在房间列表中公开」。房间不会显示在公开房间列表与局域网通告中，但创建者仍能在「我创建的」里管理，其他成员可凭短码或邀请链接加入。
            </p>
            <h3>房间类型</h3>
            <p>
              P2P 直连时，输入短码会打开文档。加入已有电子表格或首次加入有口令的 P2P 房间，请使用创建者发来的邀请链接。工作台「快速新建」里的「电子表格」会创建一张新表。
            </p>
            <h3>房间口令</h3>
            <p>
              选好文档模板或电子表格后，在「新房间口令」输入至少 8 个字符即可启用保护。加入的人必须输入正确口令。口令只在本次会话使用，不会写进分享链接，也不会明文保存在浏览器里。
            </p>
            <h3>邀请与二维码</h3>
            <p>
              进入房间后点顶部「邀请」，可以复制链接或让对方扫码。邀请会保留协作模式和服务地址；口令需要单独告知对方。
            </p>
            <h3>观察者</h3>
            <p>
              加入时可以勾选「以观察者身份加入」，邀请时也可以勾选「邀请对方以观察者身份加入」。观察者能看到正文和远程光标，但不能编辑。
            </p>
          </section>

          <section id="editing">
            <h2>一起编辑</h2>
            <ul>
              <li><strong>富文本：</strong>标题、加粗、斜体、删除线、列表、引用、代码块。</li>
              <li><strong>链接：</strong>选中文字后设置网页或邮件地址。</li>
              <li><strong>文档内表格：</strong>插入 3×3 排版表格后可增删行列、合并拆分单元格、切换表头；它与独立的电子表格房间不同。</li>
              <li><strong>任务列表：</strong>勾选状态会同步给其他人，Tab / Shift+Tab 调整层级。</li>
              <li><strong>远程光标：</strong>其他人的光标带名字和颜色，在线列表显示当前成员。</li>
              <li><strong>行内评论</strong>　选中正文后点击「评论」，可以发表意见、回复、解决或重新打开讨论。删除正文后仍会保留评论和最多 100 字的原文摘录。</li>
              <li><strong>撤销与回放：</strong>撤销只影响本机操作；历史回放是只读预览，不会改回正文。</li>
            </ul>
            <h3>电子表格房间</h3>
            <p>
              在工作台点「新建房间」，在「新建房间或应用」里选择「电子表格」，创建后进入可多人协作的单元格网格。默认带一个 Sheet1（200 行 × 26 列）。表格与文档一样，右侧提供「导入 / 导出」面板，用于导入和导出 Excel。
            </p>
            <ul>
              <li><strong>编辑：</strong>点击单元格选中，双击或按 Enter / F2 输入；方向键移动选区，Enter 下一行，Tab 下一格。工具栏可添加或删除当前行列，也可切换、新建、重命名、删除工作表（至少保留一个，最多 20 个）。</li>
              <li><strong>规模上限：</strong>单表最多 2000 行 × 100 列，整个工作簿非空单元格最多 2 万个，单格最多 32767 个字符。超出上限时会提示且不会写入。</li>
              <li><strong>公式</strong>　在公式栏输入 <code>=SUM(A1:A5)</code> 后按 Enter。支持同表引用、四则运算、SUM、AVERAGE、MIN、MAX 和 COUNT。想保留等号开头的文字时，请在最前面加英文单引号。</li>
              <li><strong>下拉列表</strong>　选中单元格，点击「数据验证」，指定本列的起止行并逐行填写选项。列表和选择结果会同步给其他人。</li>
              <li><strong>导入 Excel：</strong>在右侧「导入 / 导出」面板中选择 .xlsx 文件，只支持 .xlsx，文件不超过 5 MB；不支持旧版 .xls 和带宏的 .xlsm，请先在 Excel/WPS 中另存为 .xlsx。工作簿为空时导入会替换默认空表，已有内容时会追加工作表。只读取文本、数字、布尔和日期值，不执行公式或宏；导入的公式仅保留文件内的结果值。</li>
              <li><strong>导出 Excel：</strong>在右侧「导入 / 导出」面板中选择「Excel (.xlsx)」把当前工作簿导出为真正的 .xlsx，数字和布尔保持原类型，文本按文本写入。导出包含当前公式的计算结果和本房间设置的下拉规则。只读观察者也可以导出，但不能编辑或导入。</li>
              <li><strong>本地处理：</strong>Excel 导入和导出都在当前浏览器完成，文件不会上传到主机。</li>
            </ul>
            <h3>导入与导出 Word（.docx）</h3>
            <p>
              在文档编辑页右侧的「导入 / 导出」面板可以导出或导入 Word 文档；只读观察者可以导出，但不能导入。
            </p>
            <ul>
              <li><strong>导出 Word：</strong>生成真正的 .docx，包含标题、段落、加粗/斜体/下划线/删除线、行内代码、链接、有序/无序列表、任务项（☐/☑）、引用、代码块、表格和分隔线。外链图片不会下载，会变成文字或链接提示；导出不会修改文档。</li>
              <li><strong>导入 Word：</strong>内容会插入到当前光标处（有选区时替换选区），导入后可以一次撤销。支持标题 1–6、段落、常见文字格式、行内代码、链接（仅网页或邮件地址）、有序/无序及嵌套列表、引用、代码块、表格和分隔线；合并单元格会按普通单元格处理。文件最大 5 MB。</li>
              <li><strong>图片与旧格式：</strong>导入时内嵌图片不保留，只保留替代文字并提示数量。不支持旧版 .doc，请在 Word/WPS 中另存为 .docx 后再导入；损坏或加密的文档也可能无法导入。</li>
              <li><strong>其他格式：</strong>仍可导出 Markdown、HTML、PDF，以及导入 Markdown。</li>
            </ul>
          </section>

          <section id="apps">
            <h2>收集表与选课</h2>
            <p>
              收集表和选课系统仅支持服务器模式。创建者凭证只在创建时返回一次并由当前浏览器保存，服务端只存摘要；
              换浏览器前请在管理界面生成 10 分钟有效的一次性转移码，在新设备兑换后旧凭证立即失效。服务端没有无凭证找回入口。
            </p>
            <h3>收集表</h3>
            <ul>
              <li><strong>创建与填写：</strong>在工作台新建「收集表」，或打开 <a href={withBackendQuery("/collect/new")}>/collect/new</a> 创建；在 <a href={withBackendQuery("/collect")}>/collect</a> 管理已创建的收集表。创建后可复制填写链接，填写者只看到表头与填写表单，默认只有创建者能看到全部内容与汇总。</li>
              <li><strong>生命周期与列：</strong>创建者可开放、关闭、归档，设置截止时间；可修改列标题、必填项、追加选项或新列，但不能删除列或修改类型。可修改或删除单条记录，并可压实已删除的墓碑行。</li>
              <li><strong>防重复与上限：</strong>填写提交带幂等令牌，重复提交不会生成多行；每张收集表默认最多 20000 条有效记录，超出后会提示创建者整理。</li>
              <li><strong>导出：</strong>创建者可导出包含有效数据与统计汇总的 Excel 文件，或导出单表扁平 CSV（公式安全文本，不含统计汇总与选项统计工作表）；数据较大时会先提示确认。需要下载多个表时，可在「我创建的收集表」列表勾选后点「导出所选 ZIP」打包多个 Excel，或点「导出所选 CSV ZIP」把各表的扁平 CSV 明细打成一个 ZIP（同样在浏览器本地逐个导出并打包，部分失败会提示，较大的表仍会先确认）。</li>
            </ul>
            <h3>选课系统</h3>
            <ul>
              <li><strong>创建与分享：</strong>在工作台新建「选课系统」或打开 <a href={withBackendQuery("/enroll/admin")}>/enroll/admin</a>；学生通过 <code>/enroll?system=短码</code> 打开学生端，只看到课程名额、阶段和本人结果。</li>
              <li><strong>课程与阶段：</strong>管理后台可增删改课程、设置名额；新建系统为未开始，可手动开始或设置定时开始（学生端会显示倒计时），也可设置定时结束（到点自动关闭）或手动关闭选课；关闭后学生仍可识别身份查看个人结果。</li>
              <li><strong>班级名单</strong>　老师可导入 Excel 或 UTF-8 CSV，首行需有「学号」列。先核对预览并填入允许名单，再保存规则。名单仅用于校验资格，不能核实本人身份。</li>
              <li><strong>候补</strong>　满员后点击「加入候补」可查看本人排名。退课或扩容时按顺序自动递补，若仍有空位，在线学生会看到空位提醒。退出候补后重新加入需排到队尾。</li>
              <li><strong>身份识别：</strong>创建者可配置学号规则、提示与允许名单；正式环境默认拒绝占位身份识别，需部署方接入真实认证。识别失败过多会触发短时冷却。</li>
              <li><strong>导出与权限：</strong>创建者可导出系统信息、课程汇总与完整名单的 Excel 文件，或导出单表扁平 CSV 名单（不含系统信息、课程汇总等统计工作表）；完整名单不会出现在公开接口、学生端或实时广播中。返回管理后台列表后，可在「我创建的选课系统」勾选多个系统并点「导出所选 ZIP」打包多个 Excel，或点「导出所选 CSV ZIP」把各系统的扁平 CSV 名单打成一个 ZIP（浏览器本地逐个导出并打包，部分失败会提示，较大的名单仍会先确认）。</li>
            </ul>
            <p className="guide-note">
              选课名额、收集表元数据与创建者权限都以单个服务进程为准；不要让多个服务实例共用同一数据目录。
            </p>
          </section>

          <section id="offline">
            <h2>离线与恢复</h2>
            <p>
              页面首次加载后会被缓存，断网刷新仍能打开，本地内容会从浏览器恢复。网络恢复后，新的修改会自动合并。
            </p>
            <p>
              服务器模式会把房间信息和正文保存在主机的数据目录，重启后可以恢复短码、标题、口令和正文。备份时请先停止服务，再保留整个数据目录。
            </p>
            <p>
              编辑页侧栏的「云备份」可把当前文档上传到你自己配置的 WebDAV，也可以从云端恢复。备份与恢复都由浏览器直接连接该 WebDAV，地址与账号只保存在当前浏览器。恢复会把云端内容合并到当前文档，不会删除本地已有内容。
            </p>
            <p className="guide-note">
              停止服务前，请等双方都显示「已同步」。停止后已连接的 P2P 协作者仍可继续编辑，但新成员需要等服务恢复后才能加入。
            </p>
          </section>

          <section id="privacy">
            <h2>数据与隐私</h2>
            <ul>
              <li>没有账号、没有遥测，正文不会上传到项目方服务。</li>
              <li>服务器模式下，正文经过你指定的主机；P2P 模式下，正文不经过服务器。</li>
              <li>云备份只在你主动点击时由浏览器直接传到填写的 WebDAV；地址与账号只保存在当前浏览器，不会发送给 coLANwrite 服务。</li>
              <li>Word 与 Excel 的导入/导出都在当前浏览器本地完成，文件不会上传到 coLANwrite 服务；导入的文档不会执行其中的公式、宏或脚本。</li>
              <li>房间口令只用于加入校验，不会明文保存在服务器上，也不提供正文加密。</li>
              <li>管理令牌只保存在当前标签页会话中；关闭标签页后需重新输入，服务重启后管理令牌也会变化。</li>
              <li>如果部署到公网，请由管理员配置受信任的证书与访问控制。</li>
            </ul>
          </section>

          <section id="faq">
            <h2>常见问题</h2>
            <details>
              <summary>浏览器提示证书不安全<Icon name="down" size={17} /></summary>
              <p>点击工作台左下角的服务状态，在「服务地址」中选择「打开服务地址（检查证书）」。手机上先点左上角菜单。编辑页也可以在「服务」面板检查证书。遇到证书警告时，请先向主机同学核对地址和证书。正式环境应由管理员配置受信任的证书。</p>
            </details>
            <details>
              <summary>页面能打开，却一直显示「已离线」或「重连中」<Icon name="down" size={17} /></summary>
              <p>保留当前页面，点「检测连接」。如果服务接口和协作通道都失败，点「在新窗口检查服务」，核对主机地址、证书和局域网访问权限。
              如果只有协作通道失败，请主机同学检查完整服务和 /collab 的 WebSocket 转发。
              两项通过后仍要回到房间确认「已同步」。点「查看完整诊断」可复制不含房间码和网络地址的报告。</p>
            </details>
            <details>
              <summary>手机扫码打不开，或只有主机能访问<Icon name="down" size={17} /></summary>
              <p>确认设备在同一个 Wi-Fi、地址和端口正确、主机防火墙允许访问。部分公司或校园网络会隔离设备，此时需要换网络或使用服务器模式。</p>
            </details>
            <details>
              <summary>P2P 一直显示「同步中」<Icon name="down" size={17} /></summary>
              <p>请确认两端网络互通并都打开了同一房间。若仍无法连接，可以切换到服务器模式，或打开<a href={withBackendQuery("/status")}>连接诊断</a>查看原因。</p>
            </details>
            <details>
              <summary>显示已同步，但看不到对方的内容<Icon name="down" size={17} /></summary>
              <p>先确认双方短码、模式一致，「服务」指向同一台主机。首次进入时等「已同步」出现后再输入；仍无内容时，可在<a href={withBackendQuery("/status")}>连接诊断</a>查看协同连接状态。</p>
            </details>
            <details>
              <summary>页面更新后空白或仍是旧界面<Icon name="down" size={17} /></summary>
              <p>如果提示有新版本，点击「有新版本，点击刷新」；否则直接刷新页面。若仍异常，请先保留未同步内容，再联系管理员。</p>
            </details>
            <details>
              <summary>云备份失败<Icon name="down" size={17} /></summary>
              <p>请确认 WebDAV 地址、账号和密码/令牌正确，并确认该服务允许当前页面跨域访问。若提示路径不存在，请检查目标路径或先在网盘中创建对应文件夹。HTTPS 页面只能连接 https:// 地址。</p>
            </details>
            <details>
              <summary>忘记房间口令怎么办<Icon name="down" size={17} /></summary>
              <p>当前没有口令找回。创建者可以关闭该房间后重新创建；关闭前请先复制或备份正文。</p>
            </details>
            <details>
              <summary>导入 Excel 或 Word 失败怎么办<Icon name="down" size={17} /></summary>
              <p>先确认格式和大小：Excel 仅支持 .xlsx（不超过 5 MB，不支持 .xls/.xlsm），Word 仅支持 .docx（不超过 5 MB，旧版 .doc 请另存为 .docx）。损坏、加密或结构异常的文件会被拒绝。表格工作簿最多 20 个工作表、单表 2000 行 × 100 列、非空单元格 2 万个，超出时请拆分文件。导入的公式不会重新计算，只保留导入时已有的结果值；导入的 Word 内嵌图片只保留替代文字。若页面组件加载失败，刷新页面后再试。</p>
            </details>
          </section>

          <section id="more">
            <h2>更多资料</h2>
            <ul className="guide-links">
              <li><a href={withBackendQuery("/status")}>连接诊断</a></li>
              <li><a href={withBackendQuery("/")}>进入工作台</a></li>
              <li><a href={REPO_URL} target="_blank" rel="noreferrer noopener">GitHub 开源仓库</a></li>
            </ul>
          </section>
        </article>

      </div>

      <SiteFooter />
    </main>
    </>
  )
}
