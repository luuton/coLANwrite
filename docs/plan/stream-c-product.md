# 工作流 C · 产品与业务形态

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

## 4. 待办（按建议顺序）

### 4.2 在线收集表（F14）

- 数据结构：`Y.Array('rows')`，每行 `Y.Map`
- 单元格编辑实测 43 字节，新增一行 108 字节
- 超过 3000 行改分片（见 project.md §4.5.6）
- UI 需虚拟列表，只渲染可视区

### 4.3 选课配额（F15，前端部分）

**关键：名额不能交给 CRDT**。必须由 B 线提供串行裁决接口，
本线只做乐观展示与回滚。

- 提交 `POST /api/enroll`，收到 `ok:true` 才写入协同文档
- 失败时撤销本地乐观展示
- 用 nonce 保证幂等

### 4.4 文档级功能（候选，见 editor-features.md）

大纲导航、查找替换、导出 Markdown/HTML/PDF、斜杠命令、文档模板、
图片 URL 支持。完整清单、成本与陷阱见
[editor-features.md](./editor-features.md)。

### 4.5 其他

- [x] 版本回放时间轴（只读预览）
- [ ] 移动端细节优化（软键盘、安全区）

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
- 2026-12-15 · 邀请弹窗读取 `/api/lan-addresses` 的 `entries`，下拉显示 `[网卡名] IP`（如 `[以太网] 192.168.1.104`、`[Radmin VPN] ...`），选择值仍为 IP；旧服务端只返回 `addresses` 时自动回退为纯 IP。补充 `discovery.test` 对 `entries` 的断言。 · feature
- 2026-12-16 · wula-Jin · 查找替换（只读查找 + 逐条替换，不做全部替换）：新增 `ui/findText.ts`（纯匹配）、`ui/findSearch.ts`（按文本块收集 + 位置映射，跨 mark 命中、不跨块）、`ui/findHighlight.ts`（Decoration 插件，查找条打开时动态注册/关闭注销）、`ui/FindBar.tsx`（两行查找条：计数/上下跳/区分大小写/替换）；`EditorPane` 加 Ctrl+F 监听与页脚「查找」入口；styles 补样式。跳转直接选中命中项并滚动，焦点留在查找框；对端光标不动；只读可查不可替。单测 6 条 + Playwright 全过（跨 mark、不跨块、远端改动重算、字面替换、撤销、观察者）。 · feature
- 2026-12-16 · wula-Jin · 查找跳转滚动修复：新增 `ui/findScroll.ts`（`computeScrollTop` + `scrollRangeIntoView`，按 coordsAtPos 与 `.editor-scroll` 可视区比较，不可见时即时居中的滚动），`FindBar.selectMatch` 不再用 `scrollIntoView()` 命令（编辑器无焦点时 prosemirror-view 的 scrollToSelection 直接跳过）；远端编辑重算不滚。单测 6 条；Playwright 40 段长文验证 6 种滚动场景。 · fix
- 2026-12-16 · wula-Jin · 导入 Markdown：侧栏「导入 / 导出」面板加「导入 Markdown」（上限 512KB，只读禁用）；新增 `ui/markdownImport.ts`（marked 18 lexer → ProseMirror JSON 映射、`normalizeCodeLanguage`、`splitBatches`、`insertImportedNodes`）；插入到光标处/替换选区，空文档不留前导空段；分批提交（≤100 块/≤32KB）且一次 Ctrl+Z 撤回；安全口径复用 normalizeEditorLink / normalizeImageUrl（非法链接留文字、data 图保留 alt）；修复 CommonMark 普通列表+任务列表被 marked 合并成单 token 的往返问题（按 task 段拆分）。新增依赖 marked。单测 12 条；Playwright 全过。 · feature
- 2026-12-16 · wula-Jin · 「导入 / 导出」面板视觉整理（用户反馈按钮混排不美观）：分「导出 / 导入」两组（小标签 + 分隔线）；导出改为 2 列网格（Markdown/HTML 并排，打印/PDF 整行）；导入改为整行浅蓝虚线按钮 + 上传图标（不再被挤成省略号）；状态消息改为浅绿提示卡；提示语精简为一行，只读时切换为「导出为只读快照，观察者同样可用。」；提示卡去掉与提示语重复的撤销说明。 · style
- 2026-12-17 · Claude · WebDAV 云备份（F9）：新增 `storage/webdav.ts` 与 `ui/BackupPanel.tsx`。localStorage 保存配置与 Basic 凭据；PUT 原始 Yjs 快照与可选可读 JSON 副本；恢复先校验再合并（不覆盖本地）；区分 401/404/409/405/超时/CORS 失败并提示配置。11 条单测含真实 HTTP 往返；Playwright 实测配置、合并恢复、上传与 JSON 校验，全量 244 测试通过，typecheck 与前端构建通过。
