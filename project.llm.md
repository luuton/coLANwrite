# coLANwrite — LLM 上下文文档

> 面向 AI 编码助手。目标：让你在不读完全部源码的情况下，安全地修改本项目。
> 人类读者请优先看 [README.md](./README.md) 与 [project.md](./project.md)；完整文档索引见 [docs/README.md](./docs/README.md)。
> 最后核对：2026-12-21，v0.5.0（本地提交 `c949b38`）；如与源码/测试冲突，以源码和测试为准并同步更新本文件。

---

## 1. 项目本质（30 秒理解）

局域网内多人实时协作文档编辑器。**不依赖公网、不托管用户数据**。

- 核心：Yjs（CRDT）+ TipTap 3（ProseMirror）+ Hocuspocus（WebSocket 协同）
- 两种部署形态，共用一份代码：
  - **方案 A（p2p）**：浏览器间 WebRTC 直连，服务器只做信令，可随时关闭
  - **方案 B（ws）**：所有流量经服务器中转，支持更大规模与权限控制
- 全栈 TypeScript，npm workspaces 单仓多包

---

## 2. 动手前必读：六条硬约束

违反其中任何一条都会引入难以排查的 bug。

### 2.1 绝不能绕过 `createProvider(mode)`

```ts
// 唯一合法入口
import { createProvider } from '@colanwrite/shared'
const provider = createProvider(mode, doc, opts)
```

**不要**在组件里直接 `new HocuspocusProvider()` 或 `new WebrtcProvider()`。
两套 provider 的事件语义不同（Hocuspocus 用字符串状态，y-webrtc 用布尔），
抽象层负责抹平。绕过它会导致切换模式时 UI 全崩。

### 2.2 服务端必须用 CJS 加载 Hocuspocus 与 Yjs

```ts
// packages/server/src/collab-factory.ts 中的写法，不要改成 ESM import
const require = createRequire(import.meta.url)
const { Server } = require('@hocuspocus/server')
const Y = require('yjs')
```

**原因**：`@hocuspocus/server` 同时提供 CJS 与 ESM 入口。若混用，
Node 会加载两份 Yjs，产生两个不同的 `Y.Doc` 类，导致 `instanceof` 失效、
Yjs 打印 "Yjs was already imported" 警告，且持久化与同步可能出现隐蔽异常。

同理，服务端**不要**从 `@colanwrite/shared` 主入口导入；
只导入轻量入口 `@colanwrite/shared/protocol`（不含 Yjs 依赖）。

### 2.3 不要把后端地址写死成 `location.host`

```ts
// 错误：静态站部署时会连到 Cloudflare 而不是真正的服务端
serverUrl: `wss://${location.host}/collab`

// 正确：走统一的解析函数
const resolved = resolveBackend()   // ?server= > 本地存储 > 同源
serverUrl: `${resolved.wsOrigin}/collab`
```

后端地址解析在 `packages/shared/src/backend.ts`，API 客户端与 WebSocket 共用它，
保证两处指向同一台机器。

**HTTPS 页面不能连 http 后端**（混合内容拦截），解析函数会自动跳过并回退。

### 2.4 前端只在 `useCollab` 里创建 Y.Doc

`Y.Doc` 是唯一真相源，必须跨渲染复用。
**不要在 `useEffect` 或组件体内 `new Y.Doc()`**，否则每次渲染都会产生新文档。

正确位置：[packages/client/src/collab/useCollab.ts](./packages/client/src/collab/useCollab.ts)

### 2.5 顺序不可颠倒：IndexedDB → provider → 编辑器

```
1. new Y.Doc()
2. new IndexeddbPersistence(room, doc)   ← 必须先挂，保证离线可用
3. createProvider(mode, doc, opts)
4. 创建 TipTap 编辑器
```

先挂 IndexedDB 才能让断网时首屏有内容。

### 2.6 TipTap v3 的三处破坏性差异

```ts
StarterKit.configure({ undoRedo: false })   // 1. 必须关，否则与 Yjs 撤销栈冲突
```
2. 远程光标 CSS class 是 `collaboration-carets__caret`（**不是** v2 的 `collaboration-cursor__caret`）
3. 撤销重做由 `@tiptap/extension-collaboration` 内置的 `yUndoPlugin` 提供，
   不需要 `@tiptap/extension-collaboration-history`（该包在 3.35 不存在）

---

编辑器基础扩展统一由 `packages/client/src/editor/extensions.ts` 创建。TableKit 提供表格节点，TaskItem 启用嵌套任务，Link 配置沿用 StarterKit，避免重复注册。工具栏订阅选区变化，读写状态以 EditorPane 的权限参数为准，命令执行时再次核对 editor.isEditable。更新这些文档结构后，参与协作的页面需要一并构建和刷新。第二阶段的浏览器回归为 `npm run test:editor`。

界面样式约定：颜色使用 `ui/styles/base.css` 的语义令牌，暗色通过 `html[data-theme="dark"]` 覆盖；文档纸张在 `.editor-pane` 内固定使用 `--paper-*` 令牌，不要改用外壳暗色令牌。主题初始化只由 `ui/theme.ts`（`localStorage['colanwrite:theme']`）与 `index.html` 内联脚本处理；移动端触控覆盖集中在最后加载的 `ui/styles/touch.css`。详见 [docs/ui-theme.md](./docs/ui-theme.md)。

## 3. 目录职责

主要模块如下（完整文件以实际目录为准）：

```text
packages/shared/src/        ← 共享契约层（服务端只允许导入轻量入口，如 protocol/exportJobs）
  types.ts / createProvider.ts / provider/   Provider 抽象与实际适配器
  backend.ts / protocol.ts / roomAuth.ts / roomOwner.ts / ownerTransfer.ts / awareness.ts
  xlsx.ts / csv.ts / sheet.ts / collect.ts / enroll.ts / exportJobs.ts / history.ts / ownedFeatures.ts
packages/server/src/
  stack.ts / index.ts / cli.ts       单端口 TLS 服务与启动入口
  collab-factory.ts / signaling.ts   Hocuspocus 挂载与自建 wss 信令
  http-api.ts / feature-api.ts       房间/管理接口与收集表、选课、导出、后台任务路由
  forms.ts / forms-store.ts / collect-rows.ts   收集表与分片行
  enroll.ts / enroll-store.ts / enroll-identity.ts / enroll-ws.ts   选课权威状态与广播
  excel-export.ts / csv-export.ts / export-jobs.ts
  audit-store.ts / adminAuth.ts / adminGuard.ts / authThrottle.ts / rateLimit.ts / ownerTransfer.ts
  room.ts / room-store.ts / data-dir.ts / discovery.ts / tls.ts / logger.ts 等
packages/mcp/src/
  index.ts / protocol.ts / tools.ts / config.ts / http.ts / errors.ts / prompts.ts / resources.ts
packages/client/src/
  collab/useCollab.ts / collab/historyRestore.ts   会话与历史恢复（useCollab 是唯一创建 Y.Doc 处）
  editor/                         TipTap 扩展与协作绑定
  api/                            rooms/forms/enroll/audit/exportJobs/ownerTransfer 客户端
  ui/                             页面与面板（Sheet/Collect/Enroll/export/Admin/Audit/History 等）
  ui/styles/                      语义令牌、页面样式模块（base/editor/lobby/.../touch 按固定顺序导入）
  ui/theme.ts / ThemeToggle.tsx   浅色/暗色主题状态、持久化与切换按钮
  storage/webdav.ts / pwa/        WebDAV 备份与 Service Worker

scripts/                          启动器与构建/检查脚本（serve-full / serve-p2p / gen-cert / stop / check-*）
*.cmd / *.sh                      Windows/Linux 一键启停
```

---

## 4. 常用命令

```bash
npm run dev:full      # 方案 B（完整服务），默认 8443
npm run dev:backend   # 仅后端 API/collab，不托管静态页
npm run dev:p2p       # 方案 A（仅信令）
npm run build:client  # 构建前端
npm test              # 全量单元/集成测试（含 shared/server/mcp/client）
npm run typecheck     # 两个 tsconfig 都检查
npm run test:regression  # 浏览器回归脚本（可选）
npm run mcp           # 启动本地 stdio MCP 服务（通常由 MCP 客户端调用）
npm run stop          # 清理端口（支持 PORT=8443,8447）
npm run cert          # 生成覆盖本机全部 IP 的证书
```

Windows 用户可直接双击 `start.cmd` / `stop.cmd` / `rebuild.cmd`。

---

## 5. 已实测确认的行为（不要凭直觉推翻）

这些都是踩过坑后验证的结论，改代码时请遵守。

| 结论 | 影响 |
| --- | --- |
| **WebRTC 的 mDNS 混淆**会让跨设备 P2P 失败 | 候选被替换成 `xxx.local`。电脑端需 `--disable-features=WebRtcHideLocalIpsWithMdns`（见 `npm run open:p2p`） |
| **同浏览器多标签走 BroadcastChannel** | 验证真实 P2P 必须用两个独立浏览器进程 |
| **P2P 退场需等 `synced === true`** | 握手阶段关信令会中断同步 |
| **Hocuspocus 自动重连不可靠** | 已提供确定的 `provider.reconnect()`（销毁重建） |
| **断网检测有数十秒延迟** | 已接入浏览器 `online`/`offline` 事件，2 秒内反映 |
| **CRDT 不能保证配额约束** | 并发选课会超额。名额类业务必须服务端裁决 |
| **API 不能被 Service Worker 缓存** | 已加入 denylist，否则显示过期房间列表 |
| **单字增量约 20 字节** | 6238 字文档实测；含帧头约 30-40 字节 |
| **MCP 的 stdout 只能写协议 JSON** | 日志/诊断走 stderr；否则 MCP 客户端会解析失败。stdio 按行分隔 JSON-RPC |
| **学生标识规则是整串匹配且不回改旧名单** | 修改规则会影响识别、选课与候补资格。开放期间移除不合格的候补申请，已选者保留座位且仍可 `drop` |
| **Excel 导出是真正 OOXML，不靠第三方库** | 生成器在 `shared/xlsx.ts`；保持零依赖、文本用 inlineStr（避免公式注入）、数字列用原生数值单元格 |
| **HTTPS 页面不能连 ws:// 或 http 后端** | 混合内容拦截，且不报明确错误 |
| **跨源 WSS 可用** | 实测 HTTPS 静态站可直连另一主机的 wss |

---

## 6. 修改时的检查清单

改动后至少跑：

```bash
npm run typecheck   # 必须无错
npm test            # 必须全绿
npm run build:client
```

涉及协作逻辑的改动，还需人工验证：

1. 两个**独立浏览器进程**进入同一房间，双向同步
2. 在线人数在 `/api/rooms` 中正确（不是 0）
3. P2P 模式下等待"已同步"后关闭服务器，仍能继续编辑
4. 断网 2 秒内状态变为"重连中"
5. 重新加载页面，内容从 IndexedDB 恢复

---

## 7. 已实现功能现状（勿重复实现）

详细设计、接口与边界见各模块文档与 [docs/decisions.md](./docs/decisions.md)。

| 功能 | 主要位置 | 文档 |
| --- | --- | --- |
| 文档协作与导出 | `editor/extensions.ts`、`ui/ExportPanel.tsx`、`ui/docxImport.ts`、`ui/markdownImport.ts`、`ui/HistoryPanel.tsx`、`collab/historyRestore.ts` | README / [project.md](./project.md) |
| 行内评论 | `editor/inlineComments.ts`、`editor/CommentPanel.tsx`，Yjs 相对位置与评论线程 | [docs/inline-comments.md](./docs/inline-comments.md) |
| 界面主题与响应式 | `ui/styles/base.css` 语义令牌、`ui/theme.ts` + `index.html` 主题初始化、`ui/ThemeToggle.tsx`，文档纸张 `--paper-*`，`ui/styles/touch.css` 触控热区 | [docs/ui-theme.md](./docs/ui-theme.md) |
| 电子表格房间 | `shared/sheet.ts`、`ui/Sheet/*`、`api/rooms.ts`（`kind='sheet'`） | [公式与下拉规则](./docs/sheet-calculation.md)、[docs/excel-export.md](./docs/excel-export.md) |
| 在线收集表 | `shared/collect.ts`、`ui/Collect/*`、`api/forms.ts`、`server/forms.ts`、`forms-store.ts`、`collect-rows.ts`；v2 ownerHash/分片/生命周期/单行改删/压实/一次性凭证转移 | [docs/decisions.md](./docs/decisions.md) |
| 选课配额 | `shared/enroll.ts`、`ui/Enroll/*`、`api/enroll.ts`、`server/enroll.ts`、`enroll-store.ts`、`enroll-identity.ts`（HMAC 身份 token 密钥环）、`enroll-ws.ts`；生命周期、定时、名单导入与候补递补 | [候补说明](./docs/waitlist.md)、[docs/decisions.md](./docs/decisions.md) |
| 后台导出任务 | `shared/exportJobs.ts`、`server/export-jobs.ts`、`api/exportJobs.ts`、`ui/export/useExportJobs.ts` + `ExportJobPanel.tsx`；`DATA_DIR/export-jobs/`，24h 保留、重启恢复；大规模阈值选课 ≥2000 / 收集表 ≥5000；批量 ZIP 与跨资源服务端归档仍不在任务范围 | [docs/excel-export.md](./docs/excel-export.md) |
| Excel / CSV 导出 | `shared/xlsx.ts`、`shared/csv.ts`、`server/excel-export.ts`、`server/csv-export.ts`、`feature-api.ts` 的 `export.xlsx` / `export.csv`；Web 端大规模导出走后台任务，MCP 仍直连流式导出 | [docs/excel-export.md](./docs/excel-export.md) |
| 本地 MCP | `packages/mcp/src/*`（stdio JSON-RPC、36 个工具、resources/prompts、进度通知、导出摘要） | [docs/mcp.md](./docs/mcp.md)（MCP 仍直连流式导出，不用 export-jobs） |
| WebDAV 云备份 | `client/src/storage/webdav.ts` + `ui/BackupPanel.tsx`；配置/凭据只存 localStorage，PUT 原始 Yjs 快照 | [docs/decisions.md](./docs/decisions.md) |
| 后台管理与审计 | `/admin`、`server/adminAuth.ts` / `adminGuard.ts` / `audit-store.ts`、`ui/AdminPanel.tsx` / `AuditPanel.tsx`、`api/audit.ts`；`audit.jsonl` + 创建者单系统审计 | [docs/security-audit.md](./docs/security-audit.md) |
| 局域网跨设备验收 | 2026-12-18 真机复测通过（UDP 通告/扫码/短码兜底/P2P 退场/只读观察者）；手机端业务页可用，不承诺完整编辑 | [docs/decisions.md](./docs/decisions.md) |

---

## 8. 常见错误与定位

| 现象 | 排查方向 |
| --- | --- |
| `EADDRINUSE` | `npm run stop`，或换端口 |
| 页面空白 | 未 `build:client` |
| 显示"已同步"但不同步 | 检查是否被 mDNS 混淆（`/status` 可诊断） |
| 单人时一直"同步中" | 正常：没有对端时通道未建立 |
| 方案 A 下 ws 模式"已离线" | 正常：方案 A 无协同服务 |
| Yjs 重复导入警告 | 检查是否有人改回了 ESM import |

---

## 9. 协作约定（多 Agent / 多人并行时）

- [docs/plan/README.md](./docs/plan/README.md) 与三份 `docs/plan/stream-*.md` 是**历史并行工作流记录**，现已合入 dev，不是现行接口契约；不要从其中的旧 REST/Provider 样例出发编码。
- 现行接口以源码为准：`packages/shared/src/types.ts`、`protocol.ts`、各 `packages/shared/src/*.ts` 共享契约，以及 [docs/decisions.md](./docs/decisions.md) 的 ADR；功能现状与剩余待办见 [docs/optimization-roadmap.md](./docs/optimization-roadmap.md) 与 issue #7。
- 改 `packages/shared/` 契约时同步检查 client/server/mcp 调用方，并跑全量 `npm run typecheck && npm test`。
- 完整协作规范（分支、合并窗口、提交格式、CI）见 [CONTRIBUTING.md](./CONTRIBUTING.md)。
