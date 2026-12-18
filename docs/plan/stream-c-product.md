# 工作流 C · 产品与业务形态（历史归档）

> **历史归档，不再维护为现行契约或状态源。** 文中的功能状态、身份 token 描述与待办记录的是当时快照（例如 identityToken 已在 ADR-020 改为 HMAC 签名）；现行状态以 [README.md](../../README.md)、[project.llm.md](../../project.llm.md) 与 issue #7 为准，详见 [plan/README.md](./README.md)。

> **主责**：界面、PWA、WebDAV 存储、收集表、选课配额裁决（前端部分）
> **主目录**：`packages/client/src/{ui,storage,pwa,api}`、`packages/client/public`
> **分支**：`stream-c`

---

## 1. 职责边界

### 属于本线

- `packages/client/src/ui/*` — 全部界面组件
- `packages/client/src/pwa/*` — Service Worker 注册与状态
- `packages/client/src/storage/webdav.ts` — WebDAV 云备份客户端
- `packages/client/src/api/*` — 调用 B 线提供的 REST 接口
- `packages/client/public/*` — 图标、诊断页
- `packages/client/vite.config.ts` — 构建与 PWA 配置

### 不属于本线

- `packages/shared/*` — 归 A（界面只消费 `CollabProvider` 接口）
- `packages/server/*` — 归 B
- `packages/client/src/{editor,collab}/*` — 归 A

**本线的核心纪律**：界面只通过 `CollabProvider` 接口与 `@colanwrite/shared`
的纯函数工作，**不直接 import** `@hocuspocus/provider` 或 `y-webrtc`。

---

## 2. 接口约定（本线消费的契约）

### 从 A 线消费

```ts
// 只依赖这些
provider.status        // { phase, synced, peers }
provider.awareness     // y-protocols/awareness
provider.on('status', cb)
provider.on('synced', cb)
provider.reconnect()
provider.destroy()
```

### 向 B 线消费

```ts
listRooms()            // GET  /api/rooms
createRoom(title)      // POST /api/rooms
getRoom(code)          // GET  /api/rooms/:code
checkServer()          // GET  /api/health
```

见 `packages/client/src/api/rooms.ts`。

---

## 3. 已完成

- [x] 首页（显示名设置、短码加入、新建房间、活跃房间列表）
- [x] 编辑器界面与工具栏
- [x] 在线用户面板、远程光标样式
- [x] 状态指示（连接状态与"已同步"分离显示）
- [x] 模式切换（服务器 / P2P）
- [x] 流量面板（单次 / 累计字节，附口径说明）
- [x] **PWA**（页面壳缓存、离线刷新可用、API 不缓存）
- [x] PWA 状态面板（显示是否真的可离线，不静默失败）
- [x] 连接诊断页 `/status`（手机可用，显示环境、服务端、信令、协同通道与候选地址）
- [x] 响应式布局（窄屏侧栏横排）
- [x] **服务端地址设置面板**（`BackendPanel.tsx`）：跨源部署时手动指定后端，
      首页与编辑页都可见，显示地址来源（链接参数/已保存/同源）
- [x] **只读观察者入口**：Lobby 勾选后以 `ro:<口令>` 加入，编辑页禁用修改并显示横幅，在线列表标注观察者
- [x] **WebDAV 云备份（F9）**：`storage/webdav.ts` + `ui/BackupPanel.tsx`。设置页收集地址、用户名、密码/令牌、目标路径（支持 `{room}`）与可选 JSON 副本，**凭据只存 localStorage，不经过本项目服务端**；备份 PUT `Y.encodeStateAsUpdate(doc)`，恢复 GET 后在临时文档校验再 `Y.applyUpdate` 合并；错误区分 401/403、404、409、405、超时与网络/CORS（网络失败提示给出所需 CORS 头与来源）；观察者可备份、不可恢复
- [x] **在线收集表（F14，默认私有）**：`ui/Collect/*` + `api/forms.ts` + `shared/ownedFeatures.ts`。创建者凭证仅本机 localStorage（服务端只存摘要）；落地页按本机记录/短码分流：有凭证打开创建者工作区（仅 ws 协同，虚拟表格/按需分片/peer 单元格高亮/汇总自动跟随行变化），无凭证只显示 `CollectFillPage` 填写者视图（最小表头 + HTTP 提交，无 Y.Doc/表格/汇总列表）；表单构建（标题 + 最多 20 列，类型 text/number/select/time）；「新建房间」新增收集表入口并预填标题
- [x] **选课系统（F15，前台/后台分离）**：`ui/Enroll/*` + `api/enroll.ts`。管理后台 `/enroll/admin?system=<短码>` 仅本机有创建者凭证时可进入（课程添加/编辑/移除、课程批量导入 CSV/Excel、完整名单、复制学生链接、二次确认后删除整个选课系统并移除本机创建记录）；学生端 `/enroll?system=<短码>` 只显示名额与本人状态、身份识别占位接口、选课/退课乐观 pending 回滚与按课程 version 合并、退课确认；`/enroll-ws?system=<短码>` 脱敏公开快照按系统隔离；「新建房间」新增选课系统入口并直达管理后台
- [x] **统一短码入房与服务端后台管理**：大厅「加入房间」统一调用 `resolveJoinCode`（`GET /api/join/:code`）自动进入文档房间/收集表/选课系统；移除主页“局域网协作小工具”分块以及收集表/选课页面互相转跳；`/admin` 增加收集表、选课系统两张管理表（统计、短码、标题、字段/课程/名单摘要、磁盘）与确认删除；选课创建者后台增加“删除选课系统”危险操作；`/enroll/admin` 我创建的选课系统列表支持单条删除与全选批量删除（二次确认、404 清理本机记录、失败项保留），并修复悬停/长内容横向滚动条
- [x] **选课生命周期**：新建选课系统默认未开始（学生可查看可选课程但不可选课/退课）；创建者后台增加状态卡片与 `手动开始选课`、`定时开始`（datetime-local 保存/更新/取消）、`关闭选课` 确认操作；服务端到点自动开始并广播；结束后学生端禁用选课/退课并展示「个人选课结果」（按本机身份解析本人已选课程与座位），身份识别仍可用

## 4. 待办（按建议顺序）

### 4.2 在线收集表（F14）— 已完成

- [x] 数据结构：`Y.Array('rows')`，每行 `Y.Map`，列 ID 由服务端分配（`c1…`）且不可变
- [x] 单元格编辑实测 43 字节，新增一行 108 字节
- [x] 超过 3000 行改分片（见 project.md §4.5.6）：主分片 3000 行，追加分片目标 500 行/片；客户端按序懒加载
- [x] UI 虚拟列表，只渲染可视区；删除采用 `_deleted` 墓碑标记，显示按 `_createdAt` + `_id` 排序
- [x] 元数据存 `forms.json`，数据行只存在分片 Y.Doc（`collect-<短码>-shard-<n>`）；服务端汇总接口跨片聚合
- [x] 默认仅创建者可见全部内容：`forms.json` v2 保存 `ownerHash`，创建响应一次性返回 `ownerToken`；`GET /api/forms` 列表 403；公开接口只提供表头；填写者通过 `POST /api/forms/:id/responses` 提交由服务端校验并写入分片；旧版无凭证表单成为隐藏存档

### 4.3 选课配额（F15）— 已完成

**关键：名额不能交给 CRDT**。由服务端串行裁决，本线只做乐观展示与回滚。

- [x] 多系统路由：`/api/enroll/systems` 创建独立短码；选课/退课 `POST /api/enroll/systems/:id/{enroll,drop}`（请求体 `identityToken`），以服务端 `ok:true` 为准；名额状态存 `enroll.json` v2
- [x] 失败或网络异常时撤销本地乐观展示（pending 叠加 + 按课程 version 合并快照；脱敏 WS 帧不覆盖本地 viewer）
- [x] 用 nonce 保证幂等；同一 nonce 重放返回缓存结果，不同请求复用返回 `NONCE_REUSED`
- [x] `/enroll-ws?system=<短码>` 广播脱敏公开快照（首帧 + 成功变更后，按系统隔离，无名单/他人学号），客户端自动重连并可用 HTTP 刷新兜底
- [x] 管理后台与学生端分离：admin API（完整名单、课程 CRUD）仅创建者 Bearer；浏览器缺少本机凭证只显示“仅创建者可见”；公开接口无他人信息
- [x] 预留身份识别接口：`EnrollIdentityVerifier` + 默认 `LocalPlaceholderIdentityVerifier`（provisional）；`POST .../identify` 发短期内存 `identityToken`，服务端由 token 解析学号，不信任客户端自报；重启需重新识别
- [x] 注意：权威名额不写入协同文档；服务端仅在内存 + `enroll.json` 维护，多实例不共享；旧 v1 数据迁移为隐藏存档 `ARCH24`

### 4.4 文档级功能（候选，见 editor-features.md）

大纲导航、查找替换、导出 Markdown/HTML/PDF、斜杠命令、文档模板、
图片 URL 支持。完整清单、成本与陷阱见
[editor-features.md](./editor-features.md)。

### 4.5 其他

- [x] 版本回放时间轴（只读预览）
- [x] **移动端收口（2026-12-18 决定不再投入手机端完整编辑）**：
  保留已做的 `viewport-fit=cover` 安全区留白、表单输入框 16px 防缩放、选课身份表单与课程卡片窄屏布局；
  **手机定位 = 只读查看 / 观察者、填写收集表、选课学生端、扫码第二端**，不承诺手机端写文档。
  **已知限制（不修）**：手机软键盘弹出后，桌面式固定高度布局里剩余高度被页头/工具栏/查找框占满，
  `.editor-scroll` 被压扁且外层 `.app-main` 不可滚 → 编辑区无法滑动
  （实测 OnePlus Ace 3 Pro + Edge：键盘打开 + 查找框可正常输入，但编辑区无法滑动）。
  要修需另做键盘视口/外层滚动/工具栏折叠一整套移动布局，收益低，明确不做。
  2026-12-18 平板横屏 1200×848dp 复测：软键盘打开后 `.editor-scroll` 仍可滑动并输入多行；以上“不修”的限制仍指手机窄屏，手机端定位不变。

---

## 5. 关键约束（踩过的坑）

| 约束 | 说明 |
| --- | --- |
| **PWA 必须有 HTTPS + 可信证书** | 否则 SW 注册抛 SecurityError |
| **API 绝不进 SW 缓存** | 已加 denylist，改动缓存配置时不要删 |
| **不要用 `textContent` 读编辑器内容** | 远程光标是 ProseMirror widget，其标签文字会被算进去，导致断言误判 |
| **颜色必须是 `#RRGGBB` 六位** | TipTap v3 会校验，否则光标渲染为透明 |
| **WASD 跨设备需处理 mDNS** | 见 `npm run open:p2p` |

### 读取编辑器正文的正确方式

```ts
const clone = root.cloneNode(true)
clone.querySelectorAll('[class*=collaboration], .ProseMirror-widget, .ProseMirror-separator')
  .forEach(el => el.remove())
return clone.textContent
```

---

## 6. 验证方法

```bash
npm run typecheck
npm run build:client
```

PWA 验证（唯一有意义的方式）：

1. 打开页面，等待 SW 就绪（侧栏显示"页面已缓存"）
2. 写点内容
3. 关闭服务器
4. **刷新页面** —— 应仍能打开并显示内容
5. 同时确认 `/api/rooms` 离线时请求失败（未被误缓存）

界面验证：用两个**独立浏览器进程**，不要用同一浏览器的两个标签
（后者走 BroadcastChannel，会掩盖真实问题）。

---

## 7. 进度日志

2026-12-13 · 第二阶段配合 A 线完善表格、任务列表与链接的工具栏和移动端样式。原有启动和连接修复继续保留，页面与协同接口沿用现有结构。· LH

> 追加记录，不要删除历史。

- `2026-11 · 首页、编辑器、各面板、模式切换完成` · 初始实现
- `2026-11 · 修复首页无法设置显示名` · bugfix
- `2026-11 · 接入 PWA，离线刷新验证通过；新增 PWA 状态面板与诊断页` · feature
- `2026-11 · 首页房间列表显示真实在线人数` · bugfix
- `2026-11 · 新增 BackendPanel：可设置/保存/恢复后端地址；
  HTTPS 页面下提前拦截 http 地址并给出明确提示` · feature
- `2026-11 · 新增观察者入口与标识：Lobby 勾选、房间代码/?observe=1、编辑页禁止修改、在线列表标注` · feature
- 2026-12-12 · LH · [契约变更] 从 localhost 邀请时读取 B 的 `GET /api/lan-addresses`。外部页面使用实际访问地址，探测失败时保留手填地址和短码。
- 2026-12-12 · LH · 邀请弹窗本地生成二维码并支持复制链接。公开房直达，口令房链接和刷新先提示输入，错误后可重试，已关闭房间可返回大厅。已解码比对二维码内容，验证了切换网卡地址和窄屏布局。
- 2026-12-12 · LH · 邀请弹窗接入 `observe=1`。观察者直达、口令重试、刷新和离开流程与大厅入口共用身份设置。
- 2026-12-12 · LH · [契约变更] 口令输入框可直接使用以 `ro:` 或 `rw:` 开头的口令，由共享层处理。P2P 使用先发公告再接收的信令入口。断线时隐藏绿色已同步提示，双浏览器回归覆盖手动重连和观察者切换模式。
- 2026-12-13 · 计划：文档导出（MD/HTML/PDF）排入下一批，先做当前文档只读快照 · plan
- 2026-12-13 · wula-Jin · F17 文档导出 P1：Markdown（手写 JSON 映射，纯函数）、HTML（内联样式骨架）、打印 PDF（隐藏 iframe）。入口在右侧栏 ExportPanel，未改 A 线的 Toolbar。新增 8 条单测，浏览器实测标题/列表/表格/自动链接导出正确 · feature
- 2026-12-13 · wula-Jin · F17 验收补齐：Playwright 实测 4632 字（80 段）导出 Markdown 43 ms、HTML 28 ms 且导出后编辑器仍可输入；观察者导出内容与编辑者一致，编辑者侧流量/历史/正文均无变化，确认导出为纯读快照不产生 CRDT update · test
- 2026-12-13 · wula-Jin · 版本恢复 UI：HistoryPanel 增加「恢复到此版本」，覆盖式操作走二次确认（危险样式），只读/观察者禁用，停在最新帧禁用；App 在回放退出后再应用恢复，避免在只读态写文档。Playwright 实测：三段文档恢复到第 4 帧，第三段消失且另一客户端同步一致。 · feature
- 2026-12-13 · wula-Jin · 大纲导航与章节锚点：侧栏列出 H1–H3 并缩进，点击滚动+光标定位，每项可复制 `#h=<标题>` 直达链接。纯 C 线（`ui/outline.ts` + `ui/OutlinePanel.tsx`），未改 A 线。锚点用标题文本而非节点 ID，改名后旧链接失效（已在文档写明）。两个坑：带锚点打开时内容分批同步，需跳转后复查重试；未信任证书的 https 非安全上下文，`navigator.clipboard` 不可用，改用 execCommand 兜底。Playwright 实测跳转/复制/新页直达/观察者可用，203 测试全绿。 · feature
- 2026-12-13 · wula-Jin · 编辑器右下角新增字数显示（读 CharacterCount 的 storage，随事务更新）；补充 `mark` 与 `u` 的样式。Playwright 实测：空文档 0 字、输入后数字跟随、下划线可开关、高亮底色 #fde68a、两端与观察者均同步到标记且字数一致。 · feature
- 2026-12-13 · wula-Jin · 高亮调色板样式（浮层、色块、当前色描边、清除按钮），放在 `ui/styles.css`。Playwright 实测：6 色块、三段不同颜色、光标落在高亮上时调色板标出当前色、光标状态可清除、对端同步得到相同颜色。 · feature
- 2026-12-13 · wula-Jin · Markdown 导出补 image 映射（此前会被静默丢弃），非法地址跳过、alt 方括号转义；编辑器底栏新增「已忽略内嵌图片」提示；图片与弹窗预览样式。Playwright 实测插入/拒绝 data:/粘贴剥离/导出/对端同步均通过。 · feature
- 2026-12-13 · wula-Jin · 文档模板（四张：空白/会议纪要/待办清单/项目周报）：新建房间弹窗选模板，注入靠内存态参数（不写 URL，刷新与邀请链接天然不重复）；三条前置条件——本地缓存就绪、已同步（P2P 用 1.5s 兜底）、文档为空；观察者跳过选择。新增 `ui/templates.ts`（模板 JSON + `isEmptyDoc` + 节点白名单）、`ui/TemplatePicker.tsx`。单测 7 条覆盖白名单/标题层级/任务项/空判定；Playwright 实测四卡片、注入结构、刷新与对端不重复、空白房间 0 字、取消不建房、P2P 兜底注入。 · feature
- 2026-12-13 · wula-Jin · 深色代码块的语法着色样式（关键字/字符串/注释/数字/类型等 12 组 token，偏莫兰迪避免荧光）；「语言」下拉样式。Playwright 实测纯文本零 token、Python/C++ 着色、切语言文本不变、Markdown 导出带 ```python、对端一致、清空回纯文本。 · feature
- 2026-12-15 · wula-Jin · 占位提示样式（`.is-editor-empty:first-child::before` 取 `data-placeholder`）、颜色菜单与色块样式（复用于文字色/背景色，右对齐避免溢出）；补充已知边界：Markdown 导出丢弃纯样式标记。 · feature
- 2026-12-15 · wula-Jin · 修复表头默认对齐（`th{text-align:left}`）与工具栏判据一致；移除文字背景色；新增 `ui/pageTheme.ts`（四色、localStorage、非法值回落白）与 `EditorPane` 的 `--paper` 变量，仅作用于 `.editor-scroll`。单测 3 条；Playwright 实测表头默认左+工具栏亮左、单格居中不影响其他格、背景色按钮消失、护眼绿刷新保留且不随文档同步到另一设备、Markdown 无底色。 · fix
- 2026-12-15 · 邀请弹窗读取 `/api/lan-addresses` 的 `entries`，下拉显示 `[网卡名] IP`（如 `[以太网] 192.0.2.10`、`[VPN 网卡] ...`），选择值仍为 IP；旧服务端只返回 `addresses` 时自动回退为纯 IP。补充 `discovery.test` 对 `entries` 的断言。 · feature
- 2026-12-16 · wula-Jin · 查找替换（只读查找 + 逐条替换，不做全部替换）：新增 `ui/findText.ts`（纯匹配）、`ui/findSearch.ts`（按文本块收集 + 位置映射，跨 mark 命中、不跨块）、`ui/findHighlight.ts`（Decoration 插件，查找条打开时动态注册/关闭注销）、`ui/FindBar.tsx`（两行查找条：计数/上下跳/区分大小写/替换）；`EditorPane` 加 Ctrl+F 监听与页脚「查找」入口；styles 补样式。跳转直接选中命中项并滚动，焦点留在查找框；对端光标不动；只读可查不可替。单测 6 条 + Playwright 全过（跨 mark、不跨块、远端改动重算、字面替换、撤销、观察者）。 · feature
- 2026-12-16 · wula-Jin · 查找跳转滚动修复：新增 `ui/findScroll.ts`（`computeScrollTop` + `scrollRangeIntoView`，按 coordsAtPos 与 `.editor-scroll` 可视区比较，不可见时即时居中的滚动），`FindBar.selectMatch` 不再用 `scrollIntoView()` 命令（编辑器无焦点时 prosemirror-view 的 scrollToSelection 直接跳过）；远端编辑重算不滚。单测 6 条；Playwright 40 段长文验证 6 种滚动场景。 · fix
- 2026-12-16 · wula-Jin · 导入 Markdown：侧栏「导入 / 导出」面板加「导入 Markdown」（上限 512KB，只读禁用）；新增 `ui/markdownImport.ts`（marked 18 lexer → ProseMirror JSON 映射、`normalizeCodeLanguage`、`splitBatches`、`insertImportedNodes`）；插入到光标处/替换选区，空文档不留前导空段；分批提交（≤100 块/≤32KB）且一次 Ctrl+Z 撤回；安全口径复用 normalizeEditorLink / normalizeImageUrl（非法链接留文字、data 图保留 alt）；修复 CommonMark 普通列表+任务列表被 marked 合并成单 token 的往返问题（按 task 段拆分）。新增依赖 marked。单测 12 条；Playwright 全过。 · feature
- 2026-12-16 · wula-Jin · 「导入 / 导出」面板视觉整理（用户反馈按钮混排不美观）：分「导出 / 导入」两组（小标签 + 分隔线）；导出改为 2 列网格（Markdown/HTML 并排，打印/PDF 整行）；导入改为整行浅蓝虚线按钮 + 上传图标（不再被挤成省略号）；状态消息改为浅绿提示卡；提示语精简为一行，只读时切换为「导出为只读快照，观察者同样可用。」；提示卡去掉与提示语重复的撤销说明。 · style
- 2026-12-17 · Claude · WebDAV 云备份（F9）：新增 `storage/webdav.ts` 与 `ui/BackupPanel.tsx`。localStorage 保存配置与 Basic 凭据；PUT 原始 Yjs 快照与可选可读 JSON 副本；恢复先校验再合并（不覆盖本地）；区分 401/404/409/405/超时/CORS 失败并提示配置。11 条单测含真实 HTTP 往返；Playwright 实测配置、合并恢复、上传与 JSON 校验，全量 244 测试通过，typecheck 与前端构建通过。
- 2026-12-17 · Claude · F14/F15 完成：共享层 `collect.ts` / `enroll.ts`；服务端 `forms.ts`（列校验、分片分配、跨片汇总、`forms.json` 原子持久化）、`collect-rows.ts`（活跃 Hocuspocus 文档 / `.ydoc` 回退读取）、`enroll.ts`（按课程串行队列、幂等 nonce、原子持久化与回滚）、`enroll-ws.ts`（只读广播）、`feature-api.ts`（`/api/forms*`、`/api/enroll*`）；客户端 `ui/Collect/*`（表单构建、虚拟表格、按需加载分片、peer 单元格高亮）、`ui/Enroll/*`（乐观回滚与实时名单）；接入 `/collect`、`/enroll` 路由、大厅入口、Vite `/enroll-ws` 代理与 PWA denylist。新增单测/API/WS 测试，全量 296 测试通过；typecheck、`build:client` 与无头 Edge 冒烟（选课并发公示、WS 广播、收集表创建/填表/汇总/刷新恢复/墓碑删除）通过。

- 2026-12-17 · Claude · F14/F15 默认私有与多系统改造：收集表创建者/填写者 UI 分流（`CollectFillPage`、仅本机凭证进入创建者工作区、汇总随行变化自动刷新）；选课独立管理后台 `EnrollAdminPage` 与 `EnrollPage` 学生端拆分（身份识别占位接口、`/enroll-ws?system=` 脱敏广播、管理课程/完整名单仅创建者）；`shared/ownedFeatures.ts` 保存本机创建者凭证；`TemplatePicker` 保留文档模板并新增「收集表」「选课系统」入口，Lobby 创建后直达 `/enroll/admin` 或 `/collect?new=1`；冒烟脚本适配新建确认步骤。相关测试重写并通过（全量 303 测试、typecheck、`build:client`、无头 Edge 冒烟）。

- 2026-12-17 · Claude · `/enroll/admin` 我创建的选课系统列表：修复 `.collect-form-item` 悬停位移导致横向滚动条（改为边框/底色反馈，列表与条目限制横向溢出并长标题换行）；增加选择框、全选、删除所选批量操作与单条删除，二次确认后逐项调用创建者删除接口，成功/404 清理本机记录，部分失败保留失败项并提示原因。无头 Edge 420px 窄屏验证长标题悬停无横向溢出、单删与批量删并确认服务端 404 与本地记录清理通过。

- 2026-12-17 · Claude · 统一短码入房与服务端后台管理：Lobby「加入房间」通过统一解析自动跳转 `/collect?form=`、`/enroll?system=`（本机有选课创建者凭证时 `/enroll/admin?system=`），移除主页局域网协作小工具分块和收集表/选课互相转跳；`/admin` 新增收集表/选课系统管理表与删除确认（清理分片文档/名额名单）；`EnrollAdminPage` 新增“删除选课系统”确认按钮并清除本机创建记录。新增统一解析与后台删除服务端/客户端测试；全量测试、typecheck、`build:client` 与无头 Edge 冒烟通过。

- 2026-12-17 · Claude · 选课生命周期：新建系统默认未开始；`EnrollAdminPage` 增加生命周期状态卡片、手动开始、定时开始（本地 datetime-local 转毫秒时间戳保存/更新/取消）、关闭选课确认与阶段提示；学生 `EnrollPage` 显示未开始/进行中/已结束横幅，未开始/结束禁用操作，结束后展示「个人选课结果」并保留身份识别入口；`enrollOptimistic` 仅在进行中阶段叠加占位。新增生命周期服务/API/客户端测试，全量 313 测试、typecheck、`build:client` 与无头 Edge 冒烟（保存/取消定时、未开始预览、手动开始实时开放、关闭后个人结果）通过。

- 2026-12-17 · Claude · 学生标识校验可视化配置与 Excel 导出入口：`EnrollAdminPage` 新增规则卡片（预设、正则校验状态、测试输入实时匹配、学生端提示、保存校验规则/恢复默认正则），学生端 `EnrollPage` 展示当前规则与自定义提示并用共享 `normalizeStudentIdForPattern`/`studentIdRuleErrorText` 校验；`CollectWorkspace` 与选课管理后台新增「导出 Excel」按钮，经 `api/forms.ts exportFormExcel`、`api/enroll.ts exportEnrollExcel` 与 `ui/export/download.ts downloadBlob` 下载真正 `.xlsx`。新增客户端/服务端规则与导出测试，全量 326 测试、typecheck、`build:client` 通过；实现与优化方向见 `docs/excel-export.md`、`docs/optimization-roadmap.md`。

- 2026-12-18 · Claude · 0.4.0 路线图第一、二批（P0 加固、P1 持久化/导出、P2 体验）：
  - P0/P1：生产默认 fail-closed 身份校验与允许名单、应用层令牌桶/冷却/导出互斥/输入上限、一次性创建者转移码与轮换、管理入口来源限制与 `sessionStorage`；选课 `enroll.json` 校验和快照 + `enroll.wal` 增量日志/压实/回滚与密钥环 HMAC 身份 token；收集表元数据校验和快照 + `forms.wal` 最小差异追加/重放/压实/停服写入；导出改为分块流式 DEFLATE、语义日期/数字与估算 API；日志可选按大小轮转。
  - P2：DEFLATE/流式/估算与显式单表扁平 CSV（共享 `@colanwrite/shared/csv`、服务端 `export.csv` 路由、管理端「导出 CSV」按钮、MCP `format: "xlsx"|"csv"`）；选课新增 `closeAt` 定时自动关闭（`POST .../schedule-close`、250ms 到期裁决、管理端保存/取消、学生端截止提示与倒计时）；MCP 只读 `owned_resources`、resources/prompts、导出摘要与中文错误/TLS 覆盖。
  - 同步版本号到 0.4.0（根目录及 client/server/shared/mcp 的 `package.json`、`package-lock.json` 与 MCP 硬编码版本）；typecheck、全量 483 测试、`build:client` 通过。剩余边界与未做项见 `docs/optimization-roadmap.md`、`docs/decisions.md` ADR-020。

- 2026-12-18 · Claude · 版本历史规模化优化：`HistoryRecorder.frames()` 改为只返回轻量帧元数据（`seq/t/bytes/origin`），新增 `frameAt(seq)` 按需重建选中帧文本与 `sampleHistoryFrames()` 均匀采样（超过 200 帧保留首尾）；`HistoryPanel` 仅打开/刷新时读取元数据、预览按需生成，不再随 `historySize` 自动重算，并支持手动刷新与采样提示。更新共享层与客户端历史测试及文档。

- 2026-12-18 · Claude · MCP 定时关闭工具：新增 `enroll_schedule_close`（`closeAt` 毫秒时间戳或 `null`），调用 `POST /api/enroll/systems/:id/schedule-close` 并复用 owner 凭证解析与参数校验；同步 prompts/resources 与 `docs/mcp.md`，补充端到端设置/取消/非法参数测试。

- 2026-12-18 · Claude · 电子表格浏览器本地导出压缩：新增 `buildWorkbookXlsxAsync()`，优先用浏览器 `CompressionStream('deflate-raw')` 经共享 `streamXlsx/streamZip` 生成 DEFLATE（method 8 + data descriptor）条目，缺失/不支持/压缩失败时回退同步 STORED；保留 `buildWorkbookXlsx()` 兼容路径；导出按钮异步互斥、生成期间禁用并显示「正在生成…」，输出仍完整组装在内存后本地下载。新增 3 条异步导出与回退测试，更新 `docs/excel-export.md` 与路线图。

- 2026-12-18 · Claude · 选课课程批量导入（CSV/Excel）：新增 `ui/Enroll/courseImport.ts` 纯解析/校验模块（RFC 4180 CSV、UTF-8 BOM、表头别名 课程编号/课程ID/id、课程标题/课程名称/title、容量/capacity；`loadXlsxWorkbook` 复用安全预检读取第一个工作表；行级错误全量收集、重复/已存在/上限校验、UTF-8 CSV 1 MB 与 Excel 5 MB 上限；文件只在浏览器本地读取）；`EnrollAdminPage` 增加导入卡片、错误与可导入课程预览、确认弹窗、逐门调用现有 `addEnrollCourse` 的进度与部分失败报告，导入期间禁用并发管理操作。新增 7 条单测；typecheck 通过。

- 2026-12-18 · Claude · 跟随视角：`ui/followView.ts` 从协作者 awareness 读取 `cursor`/失焦回退 `lastSelection`，经 `@tiptap/y-tiptap` 相对位置换算并裁剪到本机文档位置；`PresencePanel` 在线协作者可点击切换跟随，`EditorPane` 顶部状态条与 Esc/点击/滚轮退出，对端离开自动退出；复用 `scrollRangeIntoView` 只滚动视口不改选区。新增 7 条单测；`scripts/check-editor.ts` 增加 `checkFollow` 双端冒烟，临时 Edge/Playwright 独立脚本实测双端跟随通过（既有 checkLinks 断言未过，整脚本未跑完）。

- 2026-12-18 · Claude · 持久化操作审计视图：`logger.ts` 增加 `subscribeAuditLog` 捕获 `app.audit`（不改原日志输出），新增 `audit-store.ts`（内存默认 2000 条 + `audit.jsonl` NDJSON 0600 同步追加/fsync、重启容错与 seq 修复、条数/2 MiB 原子压实、写入失败降级告警、二次隐私过滤与分类推导、游标/过滤查询）；`stack.ts` 注入并暴露 `audit`；新增 `GET /api/admin/audit`（管理令牌+来源限制/冷却）与 `GET /api/enroll/systems/:id/audit`（创建者凭证、强制单系统、隐藏 ip）；客户端新增 `api/audit.ts`、`ui/audit.ts`、`ui/AuditPanel.tsx`，并在 `/admin`、`/enroll/admin` 只读展示（首次加载/手动刷新、类型与关键字筛选、窄屏换行）。新增 15 条测试；全量 529 测试与 typecheck 通过（并入时另复跑审计测试 22 条）。

- 2026-12-18 · Claude · Excel 交互式表格导出：共享 `xlsx.ts` 支持可选 `table`（全局唯一 `TableN`/显式名称校验、`xl/tables/tableN.xml`、sheet 关系、内容类型、`<tableParts>`、`TableStyleMedium2`、AutoFilter）与 `dataValidations` 列表验证（`sqref` 范围校验、公式引用或内联选项转义、255 字符/逗号/换行跳过）；同步 `buildXlsx` 与流式 `streamXlsx`/`streamWorksheetXml` 均输出一致部件且不预读全部行，无配置时保持旧版部件/XML。服务端 `excel-export.ts` 为选课 `课程汇总`/`选课名单`、收集表 `填写数据`/`统计汇总`/`选项统计` 启用表格，收集表 `select` 列在数据区附下拉验证；空表/非法表头自动跳过。更新 `docs/excel-export.md`；新增共享/服务端测试，45→聚焦导出与 sheet 测试 35 条通过。

- 2026-12-18 · Claude · 创建者批量 ZIP 归档：共享 `buildStoredZip()` 对非 ASCII 条目名设置 UTF-8 EFS 标志位（bit 11），ASCII 条目保持 0；新增 `ui/export/bulkExport.ts`（复用 `buildFileName` 生成 `<标题>-<短码>-<日期>.xlsx` 条目与 `选课系统-ZIP-日期.zip`/`收集表-ZIP-日期.zip`，顺序导出、单条失败记录后继续、重名条目防御性追加序号、外层只存储 xlsx 不做二次压缩）；`/enroll/admin` 列表页与 `/collect` 首页「我创建的」列表新增勾选/全选与「导出所选 ZIP」，逐项调用现有创建者 `.xlsx` 导出接口（每项仅用本机对应 `ownerToken`），确认弹窗、进度提示、部分失败/全部失败提示，导出期间禁用相关操作；不新增服务端批量接口。新增共享 ZIP UTF-8 测试与客户端批量导出单测，构建后 Edge/Playwright 双入口冒烟验证下载 ZIP 及其中的 xlsx 可读；文档同步。
- 2026-12-18 · lead · 连接检测与浏览器回归修复：`StatusBadge` 的 `ServerCheck` 在 `disconnected && serverOrigin` 期间常驻挂载，只用 `hidden` 控制显隐，Hocuspocus 重连短暂 `connecting` 不再卸载组件并重置检测结果；`Lobby` 的 p2p 分支提前 return 前 `setChecking(false)`，修复从「重新输入口令」进入时口令输入框永久禁用。`check-rooms.ts` 更新过时链接与服务地址选择器，并新增重连抖动后检测结果仍保留的回归断言；`npm run test:rooms` 完整通过。
- 2026-12-18 · lead · 编辑器浏览器回归：`scripts/check-editor.ts` 的 checkLinks 链接文字断言改为克隆节点并剥离 `[class*=collaboration]`/`.ProseMirror-widget`/`.ProseMirror-separator` 后取 `textContent`，避免远端光标标签污染；`npm run test:editor` 完整通过并多次复跑。
- 2026-12-18 · lead · 创建者批量 CSV ZIP：`ui/export/bulkExport.ts` 泛化 `BulkExportFormat`（xlsx/csv），新增 `exportOwnedFeaturesCsvZip`、`findLargeBulkExports`、`shouldConfirmLargeExport`；`/enroll/admin` 与 `/collect` 列表新增「导出所选 CSV ZIP」、逐项规模预检（选课 2000 条/收集表 5000 行阈值确认）、进度与部分失败提示；逐条使用各自 ownerToken 调用 export.csv 并在本地 buildStoredZip 打包（与 xlsx 归档分入口不混装）。新增 5 条单测并同步 docs/Guide。
- 2026-12-18 · lead · 电子表格本地 xlsx 交互式表格：`Sheet/xlsxIo.ts` 的 `collectWorkbookXlsxSheets` 为每张表传 `table: true`，同步 buildXlsx 与异步 streamXlsx 同步传 table（空表/单行/非法重复表头由共享层自动跳过，仍无 dataValidations）；新增 2 条测试验证同步/异步一致与跳过条件，数 549 测试全绿。
- 2026-12-18 · lead · 选课结束后一键归档 ZIP：新增 `ui/export/enrollArchive.ts`（`buildEnrollArchive` / `buildEnrollArchiveManifest`，仅接受 closed 状态，manifest 不含学号）与 7 条测试；`EnrollAdminPage` 在 closed 状态的详情页新增「一键归档 ZIP」按钮，独立 archiveBusy 互斥、复用 ≥2000 的大规模确认，按 xlsx→csv 顺序调用既有创建者导出后本地打包 `<标题>-<短码>-<YYYYMMDD>.xlsx` / `.csv` / `manifest.json`，失败不下载并可重试；`docs/excel-export.md` 新增归档格式与边界。全量 556 测试、typecheck、build:client 与 Edge 冒烟通过。
- 2026-12-18 · lead · 集成复验：整合全部改动后 `npm run typecheck`、`npm test`（556/556）、`npm run build:client`、`npm run test:editor`（12 段全过）、`npm run test:rooms`（10 段全过）、`npm audit --audit-level=high`（无 high/critical，8 moderate）全部通过。
- 2026-12-18 · wula-Jin · 大厅「房间列表」补本机创建的收集表入口：`Lobby.tsx` 读取 `loadOwnedFeatures('collect')`，与公开房间同一列表显示（短码 + 收集表 chip + 标题 + 本机创建·管理），点击直达 `/collect?form=<id>`；刷新按钮与窗口 focus 同步本机列表。原 `/collect` 页的「我创建的收集表」保留（批量导出/搜索）。回归脚本补 1 条断言（大厅显示→点击直达管理页）。 · fix
- 2026-12-18 · wula-Jin · 修复选课管理后台不实时更新（学生端手机操作后需手动刷新）：`EnrollAdminPage` 的 `AdminConsole` 接入 `useEnrollEvents(systemId, …)`，收到 `/enroll-ws` 广播（脱敏公开快照，不含名单）后 120ms 防抖调用 `refresh()` 重新拉取创建者鉴权的完整状态（含名单/名额/阶段），完整名单仍走 HTTP 鉴权、不进广播。回归脚本新增 ⑪b：加课→开始→学生端选课→管理端自动出现名单→学生退课→管理端自动移除。 · fix
- 2026-12-18 · wula-Jin · 新增「删除收集表」（创建者）：服务端 `DELETE /api/forms/:id`（`authorizeFormOwner` 鉴权，401/403/404；`CollectService.deleteForm` 删除记录并压实，清理全部分片连接/`.ydoc`（`FeatureApiContext.dropDocument` 由 stack 注入 `collab.dropDocument`），审计 `collect-form-deleted`）；客户端 `api/forms.ts#deleteForm`；`CollectWorkspace` 操作区新增危险按钮「删除收集表」（二次确认 → 删除 → 清本机凭证 → 返回列表）；大厅房间列表的收集表行新增「删除」按钮（二次确认）。服务端单测 +1（无凭证 401/错凭证 403/删除后公开表头、提交、分片、汇总均 404）；回归脚本加 ⑩c（大厅删除收集表）。 · feature
- 2026-12-18 · wula-Jin · C 线「真机扫码验证」完成：用户手机（OnePlus Ace 3 Pro + Edge）真机复测五项通过（UDP 通告/大厅二维码、扫码进房、短码手输兜底、只读观察者、P2P 等「已同步」后关服务继续协同）——手机端完整编辑按 2026-12-18 决定不做（仅保留只读查看/观察者、扫码第二端等只读/轻量角色）。README C 线进行中清零。 · test
- 2026-12-18 · lead · 平板真机复测（OPPO OPD2506，Android 17，3000×2120 / 400dpi，系统浏览器，USB 经 adb reverse 到 https://localhost:8443）：选课学生端可完成身份识别（软键盘可弹出、可输入学号）→ 选课成功显示座位号 1 → 服务端 admin 快照 roster 含 20260001；收集表可填写文本、数字、原生 select 并提交成功，服务端 summary totalRows=1（人数合计 2，现场 1）；文档房间能连接并显示「已同步」，键盘打开时编辑区仍可滑动并输入多行。平板横屏 1200×848dp 下页面排版正常、未见横向溢出；手机端「不承诺完整编辑」的定位不变。
- 2026-12-18 · lead · PC+平板双设备复测（PC Edge + OPPO OPD2506 / Android 17 系统浏览器，USB adb reverse tcp:8443）：① 文档：PC 写首段后平板显示，在线人数变为 2 并显示远端光标「电脑端」；平板输入 TabletEdit777 后约 0.5 秒 PC 编辑器收到。② 选课：平板学生选课，PC 管理后台无需点刷新约 0.6 秒自动出现 20260001、已选 1/10；平板确认退课后约 0.6 秒 PC 名单与名额自动回到 0/10。③ 收集表：平板提交 TabletDual / 3 / 现场，PC 创建者工作区自动变为「共 1 行 · 1 位填写人」、人数合计 3、现场 1。
- 2026-12-18 · lead · 学生端「空位提醒」Phase 0（根据 waitlist-design.md 的推荐，先不做候补队列）：新增 `ui/Enroll/enrollSeatAlerts.ts` 纯函数比较相邻两份权威公开快照，满员→有空位（open、同系统、本人未选）时在 EnrollPage 显示可关闭的 `role=status` 提示条「《课程》出现 N 个空位，可以立即选课」；不读 pending 乐观状态，初次加载/新课程/非 open/已选不误报，名额变动或本人选上后自动 prune，合并去重。新增 7 条单测、全部 564 测试通过；无服务端/契约变更。
