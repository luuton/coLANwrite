# coLANwrite — LLM 上下文文档

> 本文件面向 AI 编码助手。目标：让你在不读完全部源码的情况下，安全地修改本项目。
> 人类读者请优先看 [README.md](./README.md) 与 [project.md](./project.md)。

---

## 1. 项目本质（30 秒理解）

局域网内多人实时协作文档编辑器。**不依赖公网、不托管用户数据**。

- 核心：Yjs（CRDT）+ TipTap 3（ProseMirror）+ Hocuspocus（WebSocket 协同）
- 两种部署形态，共用一份代码：
  - **方案 A（p2p）**：浏览器间 WebRTC 直连，服务器只做信令，可随时关闭
  - **方案 B（ws）**：所有流量经服务器中转，支持更大规模与权限控制
- 全栈 TypeScript，npm workspaces 单仓多包

---

## 2. 动手前必读：五条硬约束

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

### 2.2b 不要把后端地址写死成 `location.host`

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

### 2.3 前端只在 `useCollab` 里创建 Y.Doc

`Y.Doc` 是唯一真相源，必须跨渲染复用。
**不要在 `useEffect` 或组件体内 `new Y.Doc()`**，否则每次渲染都会产生新文档。

正确位置：[packages/client/src/collab/useCollab.ts](./packages/client/src/collab/useCollab.ts)

### 2.4 顺序不可颠倒：IndexedDB → provider → 编辑器

```
1. new Y.Doc()
2. new IndexeddbPersistence(room, doc)   ← 必须先挂，保证离线可用
3. createProvider(mode, doc, opts)
4. 创建 TipTap 编辑器
```

先挂 IndexedDB 才能让断网时首屏有内容。

### 2.5 TipTap v3 的三处破坏性差异

```ts
StarterKit.configure({ undoRedo: false })   // 1. 必须关，否则与 Yjs 撤销栈冲突
```
2. 远程光标 CSS class 是 `collaboration-carets__caret`（**不是** v2 的 `collaboration-cursor__caret`）
3. 撤销重做由 `@tiptap/extension-collaboration` 内置的 `yUndoPlugin` 提供，
   不需要 `@tiptap/extension-collaboration-history`（该包在 3.35 不存在）

---

编辑器基础扩展统一由 `packages/client/src/editor/extensions.ts` 创建。TableKit 提供表格节点，TaskItem 启用嵌套任务，Link 配置沿用 StarterKit，避免重复注册。工具栏订阅选区变化，读写状态以 EditorPane 的权限参数为准，命令执行时再次核对 editor.isEditable。更新这些文档结构后，参与协作的页面需要一并构建和刷新。第二阶段的浏览器回归为 `npm run test:editor`。

## 3. 目录职责

```
packages/shared/        ← 三人共用的契约层
  src/types.ts            CollabProvider 接口、状态类型（改动需同步给全队）
  src/createProvider.ts   工厂，根据 mode 返回适配器
  src/provider/ws.ts      Hocuspocus 适配器
  src/provider/p2p.ts     y-webrtc 适配器
  src/provider/base.ts    共用状态机（phase / synced / 事件分发）
  src/protocol.ts         短码规则等纯函数（服务端也用它，故不可引 Yjs）
  src/awareness.ts        在线用户读取、颜色生成

packages/server/
  src/stack.ts            单端口 TLS 服务，复用 页面/collab/signaling/api
  src/collab-factory.ts   Hocuspocus 挂载、持久化、连接数回调
  src/signaling.ts        自建 wss 信令（官方无 TLS 选项）
  src/room.ts             短码 ↔ 房间注册表，完整服务用 room-store.ts 保存和恢复登记信息
  src/http-api.ts         /api/rooms 等
  src/discovery.ts        UDP 局域网通告，scripts/discover.ts 接收并显示入口
  src/tls.ts              证书加载与 SAN 校验

packages/client/
  src/collab/useCollab.ts        会话生命周期（唯一创建 Y.Doc 的地方）
  src/editor/useCollaborativeEditor.ts  TipTap + Yjs 绑定
  src/ui/                        页面与面板
  src/pwa/register.ts            Service Worker 注册与状态
  src/storage/webdav.ts          用户自有 WebDAV 备份客户端（凭据只存 localStorage）

scripts/                启动器与工具（serve-full / serve-p2p / gen-cert / stop）
*.cmd                   Windows 一键启停
```

---

## 4. 常用命令

```bash
npm run dev:full      # 方案 B（完整服务），默认 8443
npm run dev:p2p       # 方案 A（仅信令）
npm run build:client  # 构建前端
npm test              # 31 个单元测试
npm run typecheck     # 两个 tsconfig 都检查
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

## 7. 当前未实现（不要误以为已存在）

| 功能 | 状态 |
| --- | --- |
| WebDAV 云备份 | 已实现：`storage/webdav.ts` + `ui/BackupPanel.tsx`。配置/凭据只存 localStorage，PUT 原始 Yjs 快照（可选 JSON 副本），GET 后先校验再 `Y.applyUpdate` 合并；错误区分 401/404/409/405/超时/CORS，需目标 WebDAV 开 CORS |
| 在线收集表 | 未开始 |
| 选课配额裁决 | 未开始（设计见 project.md §4.5） |
| 版本恢复 | 已实现：`collab/historyRestore.ts` 取历史帧 JSON，经 `setContent` 覆盖写回 |
| 局域网跨设备验收 | 命令行接收与二维码已完成，仍需使用同网段真机复测 |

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

本项目按三个可并行的工作流切分，各自的计划与进度见：

- [docs/plan/stream-a-core.md](./docs/plan/stream-a-core.md) — 协同核心与编辑器
- [docs/plan/stream-b-transport.md](./docs/plan/stream-b-transport.md) — 传输与服务端
- [docs/plan/stream-c-product.md](./docs/plan/stream-c-product.md) — 存储、界面与业务形态

**改 `packages/shared/` 前必须先看这三份文档的「接口约定」一节**，
那是并行工作的公共契约。接口变更需要同步更新三份文档的进度日志。

完整的协作规范（分支、合并窗口、提交格式）见 [CONTRIBUTING.md](./CONTRIBUTING.md)。
