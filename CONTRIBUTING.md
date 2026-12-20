# 协作指南

> 本文档定义本项目的协作方式。**人类开发者与 AI 助手都适用**。
> 开始写代码前，请先读完第 1 节与第 5 节。

---

## 1. 一分钟上手

```bash
git clone https://github.com/luuton/coLANwrite.git
cd coLANwrite
npm install
npm run cert            # 生成 TLS 证书（每台机器都要做一次）
npm run build:client
npm run dev:full        # 打开终端打印的 https://<你的IP>:8443/
```

要求 Node.js >= 22.6。Windows 用户也可直接双击 `start.cmd`。

**改完代码后必须通过**：

```bash
npm run typecheck && npm test
```

---

## 2. 分支模型

```text
master    ← 稳定分支，只接受来自 dev 的合并（默认分支）
 └─ dev   ← 日常开发集成线
     └─ feature/*（或历史命名 stream-*）  ← 跨多天的大改/契约重构时临时使用
```

| 分支 | 谁能推 | 规则 |
| --- | --- | --- |
| 稳定分支 | 无人直推 | 只通过 PR 从 `dev` 合并，且测试全绿；发布时打 tag |
| `dev` | 维护者直推 | **日常开发就在这里**，提交前先 pull |
| `feature/*` / `stream-*` | 改动作者 | 仅用于跨多天的大改或契约重构，用完合并后删除 |

### 日常开发流程

```bash
git pull --rebase origin dev      # 1. 开工前同步
# ...写代码...
npm run typecheck && npm test     # 2. 本地验证（不能省）
git add -A && git commit -m "..."  # 3. 提交
git push origin dev               # 4. 推送
```

**第 2 步不能省。** `dev` 没有 PR 保护，CI 在 push 之后才跑——本地验证是主要闸门。

推送被拒绝时用 rebase 取代默认 merge：

```bash
git pull --rebase origin dev
git push origin dev
```

### 什么时候才需要临时分支

| 场景 | 原因 |
| --- | --- |
| 改动跨越多天、中途不可用 | 避免半成品污染 `dev` |
| 要重构公共契约 | 需要 review 后再合入 |

分支用完即合并回 `dev` 并删除，不要长期挂着。

### 提交信息格式

```text
<type>: <简短说明>

<可选：为什么这么改，尤其是踩过的坑>
```

`type` 取值：`feat` / `fix` / `docs` / `refactor` / `test` / `chore`

示例：

```text
fix(p2p): 跨设备无法同步，以及状态误报

WebRTC 默认把本地 IP 换成 .local 主机名，跨设备时对方解析不了。
新增 open:p2p 脚本以正确参数启动浏览器。
```

---

## 3. 模块分工

文档只按职责目录划分，不要求多人同时在“专属目录”工作；多人或 AI 并行时，尽量把改动限制在任务相关模块，避免无关重构。

| 模块 | 职责 | 主要目录 |
| --- | --- | --- |
| 共享契约 | Provider 抽象、类型、短码/业务纯函数、XLSX/CSV/表格结构 | `packages/shared/src/*` |
| 服务端 | TLS 单端口、Hocuspocus、信令、房间与业务 API、持久化、导出任务 | `packages/server/src/*`、`scripts/*` |
| 客户端 | 编辑器、协作会话、页面/面板、PWA、WebDAV、业务界面 | `packages/client/src/*` |
| MCP | 本地 stdio MCP 服务与工具 | `packages/mcp/src/*` |

> [docs/plan/](./docs/plan/) 中的三线计划与进度日志是**历史并行工作流记录**，现已合入 `dev`，不是现行接口契约；现行契约以 `packages/shared/src/` 源码和 [docs/decisions.md](./docs/decisions.md) 为准。

---

## 4. 公共契约（改动需同步确认）

以下文件是并行工作的公共接口，任何改动都会波及其他模块：

| 文件 | 内容 | 消费方 |
| --- | --- | --- |
| `packages/shared/src/types.ts` | `CollabProvider`、`CollabStatus` | 全部 |
| `packages/shared/src/createProvider.ts` | 工厂签名 | 客户端 |
| `packages/shared/src/backend.ts` | 后端地址解析 | 服务端（CORS）、客户端 |
| `packages/server/src/http-api.ts` | REST 接口形状 | 客户端、MCP |
| `packages/client/src/collab/useCollab.ts` | 会话对象字段 | 客户端界面 |

### 改契约的正确流程

1. 同步检查并修改所有调用方（client/server/mcp）及对应测试。
2. 涉及协议/接口形状变化时同步更新 [docs/decisions.md](./docs/decisions.md) 与相关说明文档。
3. 提交信息标注 `[契约变更]`，说明影响范围；大改走临时分支或 PR 供 review。
4. 跑全量 `npm run typecheck && npm test`。

---

## 5. AI 助手协作规范

如果你是用 AI 助手开发，**先让它读 [project.llm.md](./project.llm.md)**。
那份文档包含六条动手前必读的硬约束，违反任何一条都会引入难查的 bug：

1. 不能绕过 `createProvider(mode)`
2. 服务端必须用 CJS 加载 Hocuspocus 与 Yjs
3. 不要把后端地址写死成 `location.host`
4. `Y.Doc` 只在 `useCollab` 一处创建
5. 顺序：IndexedDB → provider → 编辑器
6. TipTap v3 的三处破坏性差异

### 给 AI 的提示词模板

```text
你在 coLANwrite 项目工作。请先读：
1. project.llm.md          — 硬约束、命令与目录职责
2. docs/README.md          — 文档索引（区分现行文档与历史记录）
3. 与任务相关的源码/文档

本次任务：<具体任务>

约束：
- 按任务需要修改相关模块，不要做无关重构
- 改完必须跑 npm run typecheck && npm test（涉及前端再跑 npm run build:client）
- 如涉及公共契约，同步调用方与测试，并在提交信息标注 [契约变更]
- 不要凭直觉推翻 project.llm.md 第 5 节「已实测确认的行为」
```

### AI 常见误区（请在提示词里明确禁止）

| 误区 | 正确做法 |
| --- | --- |
| 在组件里 `new Y.Doc()` | 只在 `useCollab` 创建一次 |
| 直接 `new HocuspocusProvider()` | 用 `createProvider(mode, ...)` |
| 服务端 `import { Server } from '@hocuspocus/server'` | 用 CJS `require` |
| 用 `textContent` 断言编辑器内容 | 先剔除 widget 元素 |
| 看到「自动重连」就依赖它 | 用 `provider.reconnect()` |

---

## 6. CI 自动检查

仓库已配置 GitHub Actions（[.github/workflows/ci.yml](./.github/workflows/ci.yml)）。
**push（`master`/`dev` 及历史 `stream-*`）与目标为 `master`/`dev` 的 PR 会自动执行**：

| 检查 | 命令 | 失败即阻断 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | ✅ |
| 单元测试 | `npm test` | ✅ |
| 前端构建 | `npm run build:client` | ✅ |
| 构建产物完整性 | 检查 `index.html` 与 `sw.js` | ✅ |
| 依赖安全（高危） | `npm audit --audit-level=high` | ✅ |
| 敏感信息扫描 | `secret-scan`（密钥文件/令牌字面量/内网 IP 告警） | ✅（内网 IP 仅警告） |
| 公共契约变更提醒 | `contract-check`（仅 PR，检查五个契约文件） | ⚠️ 仅警告 |

另见 [.github/workflows/release.yml](./.github/workflows/release.yml)：推送 `v*` tag 时构建 Windows 便携版并发布 GitHub Release。

### 建议开启的必需检查

`dev` 目前没有保护。建议在 **Settings → Branches → 分支保护规则** 中给 `dev` 勾选 Require status checks，并填写 `verify`（不要填 `contract-check`，它只在 PR 上运行）。

### 本地复现 CI

```bash
npm ci                       # 或 npm install
npm run typecheck
npm test
npm run build:client
npm audit --audit-level=high
```

## 7. 合并与发布流程

### 临时分支合入 dev

```bash
git checkout dev
git pull --rebase origin dev
git merge feature/<name>
# 解决冲突
npm run typecheck && npm test
npm run build:client
git push origin dev
git branch -d feature/<name>
git push origin --delete feature/<name>
```

**冲突处理原则**：公共契约文件的冲突由改动方给出唯一的接口版本，不要「两边都保留」。

### 从 dev 到稳定分支

- 确认 `dev` 已通过 CI：`git checkout dev && git pull --rebase origin dev && git push origin dev`。
- 创建 `dev → master`（或 `main`）PR：

```bash
gh pr create --base master --head dev --title "release: vX.Y.Z"
```

- PR 审阅通过、CI 全绿后在 GitHub 合并 PR（不直接向稳定分支推送）。
- 在合并后的稳定分支打 tag，触发便携版构建与 Release：

```bash
git checkout master && git pull --rebase origin master
git tag vX.Y.Z && git push origin vX.Y.Z
```

> 版本号同步根目录及 `packages/{client,server,shared,mcp}/package.json` 与 `package-lock.json`；发布说明与下载见 GitHub Releases。

---

## 8. 进度与决策同步

- **功能现状与剩余待办**：以 [docs/optimization-roadmap.md](./docs/optimization-roadmap.md)（剩余项）和 GitHub issue #7 为准。
- **架构决策**：写入 [docs/decisions.md](./docs/decisions.md)（ADR），记录“为什么”和当前限制；功能操作细节写对应专题文档（[docs/excel-export.md](./docs/excel-export.md)、[docs/mcp.md](./docs/mcp.md) 等）。
- **历史进度日志**：`docs/plan/stream-*.md` 为历史归档，只追加不删除或保持冻结，不再作为状态源。
- **AI 上下文**：改动涉及关键约束时同步更新 [project.llm.md](./project.llm.md)，并核对“最后核对”版本行。

---

## 9. 交付前检查清单

合并到稳定分支之前逐项确认：

- [ ] `npm run typecheck` 无错误
- [ ] `npm test` 全绿
- [ ] `npm run build:client` 成功
- [ ] 两个**独立浏览器进程**协作同步正常
- [ ] 在线人数在 `/api/rooms` 中正确
- [ ] P2P：等待"已同步"后关闭服务器，仍能继续编辑
- [ ] 断网 2 秒内状态变为"重连中"
- [ ] 刷新页面后内容从 IndexedDB 恢复
- [ ] 相关文档、ADR（如有决策变化）与 `project.llm.md` 已同步

---

## 10. 常见问题

**Q：我可以同时改多个模块吗？**
可以，但尽量让每次提交聚焦一个目的；大改拆成独立分支，避免无关改动混在一起。

**Q：公共契约必须改，怎么办？**
先同步调用方与测试，在提交信息标 `[契约变更]`；大改走 PR 或临时分支请他人 review，不要闷头改。

**Q：AI 生成了一大段代码，我不确定对不对？**
先看它有没有违反 [project.llm.md](./project.llm.md) 第 5 节的实测结论，
然后跑 `npm test`，最后按第 9 节清单人工验证。

**Q：为什么不能直接改稳定分支？**
稳定分支是发布基线，PR 是唯一 review 点，且仅接受来自 `dev` 的合并。
