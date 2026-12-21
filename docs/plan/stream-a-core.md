# 工作流 A · 协同核心与编辑器（历史归档）

> **历史归档，不再维护为现行契约或状态源。** 文中的接口样例、测试数量与待办状态记录的是当时快照；现行接口以 `packages/shared/src/` 源码与 [decisions.md](../decisions.md) 为准，详见 [plan/README.md](./README.md)。

> **主责**：CRDT 抽象层、TipTap 绑定、光标、离线持久化、重连策略
> **主目录**：`packages/shared/`、`packages/client/src/{editor,collab}`
> **分支**：`stream-a`

---

## 1. 职责边界

### 属于本线

- `packages/shared/src/types.ts` — 契约定义（改动需三线确认）
- `packages/shared/src/createProvider.ts` — 工厂
- `packages/shared/src/provider/*` — ws / p2p 两个适配器及共用基类
- `packages/shared/src/awareness.ts` — 在线用户与颜色
- `packages/client/src/collab/useCollab.ts` — 会话生命周期
- `packages/client/src/editor/*` — TipTap 配置与工具栏

### 不属于本线（不要动）

- `packages/server/*` — 归 B
- `packages/client/src/ui/*` — 归 C
- `packages/client/src/pwa/*`、`src/storage/*` — 归 C

---

## 2. 接口约定（公共契约）

本线负责维护，但改动需三线确认：

```ts
export type CollabMode = 'ws' | 'p2p'

export type CollabPhase = 'connecting' | 'connected' | 'reconnecting' | 'offline'

export interface CollabStatus {
  phase: CollabPhase
  synced: boolean        // 数据是否完成首次同步
  peers: PeerInfo[]      // 不含自己
}

export interface CollabProvider {
  readonly mode: CollabMode
  readonly awareness: Awareness
  readonly status: CollabStatus
  on(event: 'status', cb: (s: CollabStatus) => void): Unsubscribe
  on(event: 'synced', cb: () => void): Unsubscribe
  reconnect(): void      // 销毁重建，保留同一个 Y.Doc
  destroy(): void
}

export function createProvider(
  mode: CollabMode,
  doc: Y.Doc,
  opts: CreateProviderOptions
): CollabProvider
```

**C 线的界面只依赖这个接口**，不直接接触底层 provider。

---

## 3. 已完成

- [x] `CollabProvider` 接口与共用状态机（`base.ts`）
- [x] ws 适配器：状态归一化、`reconnect()` 销毁重建
- [x] p2p 适配器：清空 ICE 服务器、同步判定修正
- [x] 在线用户读取与颜色派生（`awareness.ts`）
- [x] `useCollab` 会话生命周期（IndexedDB → provider → 编辑器顺序）
- [x] TipTap 协作编辑器与工具栏（含撤销重做）
- [x] 表格插入与结构编辑、链接设置与移除、嵌套任务列表
- [x] 远程光标（v3 的 `collaboration-carets__caret`）
- [x] 断网即时反馈（监听 `online`/`offline` 事件）
- [x] 单人 / 多标签 / 跨浏览器三种场景的状态判定
- [x] **版本历史回放**：`HistoryRecorder` + 时间轴面板，回放时自动切只读
- [x] **后端地址解析**（`shared/backend.ts`）：支持静态站与后端分离部署
- [x] **只读观察者**：`CreateProviderOptions.readOnly`、`buildToken()`、`CollabStatus.access`；编辑器在 provider 权限或回放期间强制只读

## 4. 待办

- [x] 双适配器支持 `password`，与只读身份分别传递
- [ ] 大文档性能：超 3000 行时的虚拟化与分片策略（2026-12-18 全链路实测 1000/3000/5000 段：冷开 224/262/307 ms、单字输入 10/13/16 ms、大帧→DOM 26/48/68 ms；5000 段仍可用，当前决定**暂不做虚拟化/分片**，保留风险观察；详见 editor-features.md「陷阱 4」）

**编辑器扩展候选**：表格、链接、任务列表、下划线、高亮、文字颜色、
对齐、占位提示、字数统计、代码高亮——完整清单与验收要点见
[editor-features.md](./editor-features.md)。

**协作专有候选**：版本回放恢复、行内评论（高成本）、跟随视角。

---

## 5. 关键约束（踩过的坑）

| 约束 | 说明 |
| --- | --- |
| **Y.Doc 只在一处创建** | `useCollab` 内，不要随渲染重建 |
| **顺序**：IndexedDB → provider → 编辑器 | 否则离线时首屏空白 |
| **StarterKit 必须 `undoRedo: false`** | 否则与 Yjs 撤销栈冲突 |
| **光标 class 是 `collaboration-carets__caret`** | v2 的 `-cursor-` 在 v3 无效 |
| **同步判定不能只看信令** | 信令通 ≠ 数据通道通，见下 |

### 同步判定的正确写法

```ts
// 只认这两种：已同步的 webrtc 对端，或 bc 对端
const webrtcReady = [...room.webrtcConns.values()].some(c => c.synced)
const bcReady = room.bcConns.size > 0
if (webrtcReady || bcReady) markSynced()
```

**不要**用"信令已连"或"awareness 有对端"冒充已同步——
跨设备 NAT 不通时 awareness 仍能经信令传递，会误报成功。

---

## 6. 验证方法

```bash
npm run typecheck
npm test                      # shared 下的 5 个测试文件
npm run build:client
```

人工验证（必须用两个**独立浏览器进程**）：

1. 双向同步与远程光标
2. 断网 2 秒内状态变"重连中"
3. 恢复网络后自动合并
4. P2P 模式下单人不应显示"已同步"

---

## 7. 进度日志

2026-12-13 · 第二阶段接入表格、超链接与嵌套任务列表，补充协作及观察者回归。涉及 C 线的工具栏、表格与任务样式在本次一并调整，协同接口保持原结构。· LH

> 追加记录，不要删除历史。格式：`日期 · 内容 · 作者`

- `2026-11 · 抽象层与双适配器完成，三场景状态判定修正` · 初始实现
- `2026-11 · 修复同标签/单人永久"同步中"；后又修正为不误报` · bugfix
- `2026-11 · URL 中的短码增加合法性校验，非法短码回退到首页` · bugfix
- `2026-11 · 完成版本历史回放：HistoryRecorder + 时间轴，回放只读且不污染文档` · feature
- `2026-11 · [契约变更] 新增 shared/backend.ts：后端地址解析（?server= > 本地存储 > 同源），
  useCollab 暴露 backend 字段；API 客户端改用解析后的 origin。
  影响 C 线：界面可用 `collab.backend` 展示当前地址。` · feature
- `2026-11 · [契约变更] 只读观察者：CreateProviderOptions.readOnly、buildToken、CollabStatus.access；编辑器最终以 provider.access 强制只读。P2P 仅客户端只读，ws 由服务端拒绝写入。` · feature
- 2026-12-12 · LH · [契约变更] B 新增仅限本机的 `GET /api/lan-addresses` 供 C 生成邀请。A 沿用现有后端解析和协同会话接口，复测离线合并和模式切换。
- 2026-12-12 · LH · 新增 `npm run test:rooms`。两独立 Edge 进程验证公开房与口令房的离线续写、重连合并、远程光标、切换 P2P、停服后继续互编及缓存刷新。尚待跨设备验证。
- 2026-12-12 · LH · 整合 `36007d5`。将只读标记一并交给 TipTap 光标扩展，防止它覆盖用户状态后，其他客户端的在线列表丢失观察者标识。
- 2026-12-12 · LH · [契约变更] WS 保留观察者的 `ro:` 约定，编辑者口令以 `ro:` 或 `rw:` 开头时额外加一层 `rw:`。手动重连后重新绑定在线状态与光标。P2P 使用 `/signaling?announceFirst=1`，仅在有实际同步通道时显示就绪。
- 2026-12-13 · wula-Jin · [跨线改动] 新增 `collab/historyRestore.ts`：从 HistoryRecorder 取指定帧的 ProseMirror JSON（`yXmlFragmentToProsemirrorJSON`），供「版本恢复」使用。未改 `types.ts` 与 `createProvider`，不涉及契约。client 显式声明 `@tiptap/y-tiptap@3.3.1`（原为传递依赖）。 · feature
- 2026-12-13 · wula-Jin · [跨线改动] 编辑器扩展追加下划线（StarterKit v3 默认注册，未单独引包）、高亮（`extension-highlight`）、字数统计（`extension-character-count`）；工具栏新增 U 与「高亮」按钮，选中状态并入 useEditorState 选择器。字数显示属界面层，落在 `ui/EditorPane.tsx`。新增依赖两个包，`package-lock.json` 另有 npm 11 删除 `libc` 字段的无关变更。 · feature
- 2026-12-13 · wula-Jin · [跨线改动] 高亮改为多色：`Highlight.configure({ multicolor: true })`，工具栏加「开关 + ▾ 调色板」（6 色 + 清除），当前色由 `getAttributes('highlight').color` 推导。修正一个交互坑：空选区下 `unsetHighlight` 只作用于后续输入，清除时必须先 `extendMarkRange`。 · feature
- 2026-12-13 · wula-Jin · [跨线改动] 图片 URL 引用：`extension-image`（allowBase64 关闭）、工具栏「图片」按钮 + 插入弹窗（地址校验/alt/预览）、新增 `editor/image.ts`（`normalizeImageUrl`、`altFromUrl`、粘贴时剥离内嵌图片的 `stripInlineImages`）；`useCollaborativeEditor` 加 `transformPastedHTML` 与 handlePaste/handleDrop 拦截图片文件。 · feature
- 2026-12-13 · wula-Jin · [跨线改动] 代码块语法高亮：`StarterKit.configure({ codeBlock: false })` + `CodeBlockLowlight`（lowlight 3 / highlight.js 11，按需引入 13 种语言）；新增 `editor/codeLanguages.ts`（lowlight 单例、语言表、`isKnownLanguage`），**关闭 highlightAuto**——空 language 时否则会猜语言给"纯文本"着色；工具栏在代码块内加「语言」下拉（`updateAttributes('codeBlock', { language })`）。新增依赖 `@tiptap/extension-code-block-lowlight`、`lowlight`、`highlight.js`。 · feature
- 2026-12-15 · wula-Jin · [跨线改动] P0 三项：`Placeholder`（来自 `@tiptap/extensions`，仅整篇空时显示）、`TextAlign`（types: heading/paragraph）、`TextStyle` + `Color` + `BackgroundColor`（必须先注册 TextStyle）；工具栏加 A / ▤ 色板菜单与 左/中/右 按钮。新增依赖 `@tiptap/extension-placeholder`、`@tiptap/extension-text-align`、`@tiptap/extension-text-style`（均 3.35.0）。 · feature
- 2026-12-15 · wula-Jin · [跨线改动] 修复 UA 默认 `th { text-align: center }` 导致的表头居中（改在 C 线样式）；移除 `BackgroundColor` 扩展（与高亮重叠）；`Toolbar` 增加 `paper` / `onPaperChange` 可选 props 与最右「页面 ▾」菜单（PageThemeMenu，本机偏好，不写文档）。 · fix
