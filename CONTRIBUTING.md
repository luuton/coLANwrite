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

Windows 用户可直接双击 `start.cmd`。

**改完代码后必须通过**：

```bash
npm run typecheck && npm test
```

---

## 2. 分支模型

```
master    ← 稳定分支，只接受来自 dev 的合并（仓库当前默认分支）
 └─ dev   ← 日常开发主线，三人直接提交
     ├─ stream-a   长期隔离用（大改时才需要）
     ├─ stream-b
     └─ stream-c
```

**分支命名说明**：仓库当前稳定分支是 `master`（GitHub 默认）。
如果你希望改用 `main`，请由仓库管理员在 GitHub 设置里改名，
然后全队执行一次：

```bash
git branch -m master main
git fetch origin
git branch -u origin/main main
git remote set-head origin -a
```

**改名前请先通知全队**，否则其他人推送会失败。
文档中其余部分统一写作「稳定分支」，不绑定具体名称。

### 分支规则

| 分支 | 谁能推 | 规则 |
| --- | --- | --- |
| 稳定分支 | 无人直推 | 只通过 PR 从 `dev` 合并，且测试全绿 |
| `dev` | 三人直推 | **日常开发就在这里**，提交前先 pull |
| `stream-*` | 各线自己 | 仅用于跨多天的大改或契约重构 |

### 日常开发流程（默认工作方式）

三人**不同时提交**的前提下，直接推 `dev` 是最省事的方式。
标准循环四步：

```bash
git pull --rebase origin dev      # 1. 开工前同步
# ...写代码...
npm run typecheck && npm test     # 2. 本地验证（约 5 秒）
git add -A && git commit -m "..."  # 3. 提交
git push origin dev               # 4. 推送
```

**第 2 步不能省。** `dev` 没有 PR 保护，CI 是 push 之后才跑——
谁推了坏代码，`dev` 立刻变坏，其他人一 pull 就中招。
CI 只能告诉你「坏了」，挡不住它进仓库，所以本地验证是唯一的闸门。

### 推送被拒绝怎么办

正常现象，说明有人在你之前推了。用 rebase 而不是默认 merge：

```bash
git push origin dev
# ! [rejected] dev -> dev (fetch first)

git pull --rebase origin dev    # 把你的提交叠到最新代码之上
git push origin dev
```

**为什么用 `--rebase`**：它保持历史为一条直线，
不会产生一堆「Merge branch 'dev' of ...」的噪音提交。

解决冲突后继续：

```bash
# 手动编辑冲突文件
git add <冲突文件>
git rebase --continue
```

### 为什么三人并行很少冲突

三条线的工作目录是分开的，git 会自动合并：

| 线 | 改的目录 |
| --- | --- |
| A | `shared/src/{provider,awareness}`、`client/src/{editor,collab}` |
| B | `server/*`、`scripts/*` |
| C | `client/src/{ui,storage,pwa,api}` |

**只有改同一行才会冲突。** 唯一需要事前协调的是公共契约（见第 4 节）。

### 什么时候才需要开 stream 分支

日常小改动直接推 `dev`。只有这两种情况值得开分支：

| 场景 | 原因 |
| --- | --- |
| 改动跨越多天、中途不可用 | 避免半成品污染 `dev`，让别人的 pull 拿到跑不起来的代码 |
| 要重构公共契约 | 需要别人 review 后再合入 |

分支用完即合并回 `dev` 并删除，不要长期挂着。

### 提交信息格式

```
<type>: <简短说明>

<可选：为什么这么改，尤其是踩过的坑>
```

`type` 取值：`feat` / `fix` / `docs` / `refactor` / `test` / `chore`

示例：

```
fix(p2p): 跨设备无法同步，以及状态误报

WebRTC 默认把本地 IP 换成 .local 主机名，跨设备时对方解析不了。
新增 open:p2p 脚本以正确参数启动浏览器。
```

---

## 3. 三条并行线怎么分工

项目拆成三条线，目的是**多人或多 Agent 同时工作而不互相阻塞**。
每线的完整计划见 [docs/plan/](./docs/plan/)。

| 线 | 职责 | 主目录 | 分支 |
| --- | --- | --- | --- |
| **A** | CRDT 抽象层、编辑器、光标、离线持久化 | `packages/shared/src/{provider,awareness}`<br>`packages/client/src/{editor,collab}` | `stream-a` |
| **B** | TLS 单端口、Hocuspocus、信令、房间 API | `packages/server/*`<br>`scripts/*` | `stream-b` |
| **C** | 界面、PWA、WebDAV、收集表、选课 | `packages/client/src/{ui,storage,pwa,api}` | `stream-c` |

### 铁律：只改自己目录

| 你要改的东西 | 归谁 | 怎么做 |
| --- | --- | --- |
| `packages/shared/src/types.ts` | **A 负责，但属公共契约** | 在 [docs/plan/](./docs/plan/) 三份文档各记一条，通知另两线 |
| `packages/server/src/http-api.ts` | B（接口形状属契约） | 改接口要同步告诉 C |
| `packages/client/src/ui/*` | C | A/B 不要动 |
| `packages/client/src/editor/*` | A | C 不要动 |

**判断依据**：如果你要改的文件不在自己目录下，先在本线文档的进度日志里写一行，
说明「我需要 X 线的 Y 文件做 Z 改动」，然后在合并窗口处理。

---

## 4. 公共契约（改动需三线确认）

以下文件是并行工作的公共接口，任何改动都会波及其他线：

| 文件 | 内容 | 消费方 |
| --- | --- | --- |
| `packages/shared/src/types.ts` | `CollabProvider`、`CollabStatus` | 全部 |
| `packages/shared/src/createProvider.ts` | 工厂签名 | C（界面） |
| `packages/shared/src/backend.ts` | 后端地址解析 | B（CORS）、C（界面） |
| `packages/server/src/http-api.ts` | REST 接口形状 | C（前端调用） |
| `packages/client/src/collab/useCollab.ts` | 会话对象字段 | C（界面读取） |

### 改契约的正确流程

```
1. 在自己的分支改代码
2. 在三份 docs/plan/*.md 的进度日志各记一条
3. 提交时在 message 里标注 [契约变更]
4. 合并窗口由三人共同 review
```

---

## 5. AI 助手协作规范

如果你是用 AI 助手开发，**先让它读 [project.llm.md](./project.llm.md)**。
那份文档包含五条动手前必读的硬约束，违反任何一条都会引入难查的 bug：

1. 不能绕过 `createProvider(mode)`
2. 服务端必须用 CJS 加载 Hocuspocus 与 Yjs
3. `Y.Doc` 只在一处创建
4. 顺序：IndexedDB → provider → 编辑器
5. TipTap v3 的三处破坏性差异

### 给 AI 的提示词模板

```
你在 coLANwrite 项目工作。请先读：
1. project.llm.md          — 硬约束与目录职责
2. docs/plan/README.md     — 三线划分
3. docs/plan/stream-X.md   — 你所在的线（X = a/b/c）

本次任务：<具体任务>

约束：
- 只修改 docs/plan/stream-X.md 里划定的目录
- 改完必须跑 npm run typecheck && npm test
- 如涉及公共契约，先在进度日志记一条，并在提交信息标注 [契约变更]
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
**每次 push 与 PR 都会自动执行**：

| 检查 | 命令 | 失败即阻断 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | ✅ |
| 单元测试 | `npm test` | ✅ |
| 前端构建 | `npm run build:client` | ✅ |
| 构建产物完整性 | 检查 `index.html` 与 `sw.js` | ✅ |
| 依赖安全（高危） | `npm audit --audit-level=high` | ✅ |
| 公共契约变更提醒 | 检查四个契约文件 | ⚠️ 仅警告 |

触发分支：push 到 `master`、`dev`、`stream-a/b/c`；PR 目标为 `master` 或 `dev`。

### CI 文件需要同步到各分支吗

**不需要。** CI 是仓库级配置，GitHub 只读触发分支上的那份 workflow 文件。
只要 `dev` 上有这份配置、且 `stream-*` 是从 `dev` 分出来的，三个分支推送时就会自动触发。

但有一个坑需要知道：**触发条件必须匹配实际分支名**。
本项目的触发列表显式列出了 `stream-a/b/c`，新增分支时要记得加进去，
否则新分支推送不会跑 CI，等于没有保护。

### 建议开启的必需检查

`dev` 目前没有保护，坏代码可以直接推上去。建议在
**Settings → Branches → 分支保护规则** 里给 `dev` 勾选：

| 选项 | 值 | 作用 |
| --- | --- | --- |
| Require status checks to pass | `verify` | 类型检查/测试/构建不过，就推不上去 |
| ~~Require a pull request~~ | **不要勾** | 会逼所有人走 PR，三人团队反而慢 |
| ~~Require approvals~~ | **不要勾** | 同上 |

**只需填一个检查名：`verify`**

```
verify
```

不要填 `类型检查 / 测试 / 构建`——那是旧的显示名，已改为英文以方便填写。
也不要填 `contract-check`，它只在 PR 上运行，做必需检查会让直推永远失败。

> 如果填错名称，GitHub 会显示「未找到该检查」，规则会变成永远等待，
> 反而把所有人挡在门外。填之前先在 Actions 页面确认实际名称。

**为什么只加这一条就够**：`verify` 里已经包含类型检查、54 个单元测试、
前端构建、高危依赖审计、构建产物校验。它是「代码能不能用」的完整闸门，
而 PR 流程管的是「代码该不该进」，两者是不同的问题。

### 为什么这条最重要

没有 CI 时，"独立分支 + 本地合并"依赖人的自觉。
有了 CI，**每个分支推送时就自动验证**，`dev` 上不会积累坏代码，
本地合并的风险因此大幅降低。

### 契约变更提醒

改动以下文件时，CI 会在 PR 上打出警告：

- `packages/shared/src/types.ts`
- `packages/shared/src/createProvider.ts`
- `packages/shared/src/backend.ts`
- `packages/server/src/http-api.ts`
- `packages/client/src/collab/useCollab.ts`

**只警告不阻断**——契约变更是正常工作，需要的是提醒而非拦截。
但要按第 4 节的流程记录并通知其他线。

### 本地复现 CI

提交前自己跑一遍，避免推上去才发现：

```bash
npm ci                       # 或 npm install
npm run typecheck
npm test
npm run build:client
npm audit --audit-level=high
```

## 7. 合并窗口流程

**日常开发不需要这个环节**——直接在 `dev` 上提交即可（见第 2 节）。
以下流程只在**用了 stream 分支**（跨多天的大改）时才需要：

```bash
# 1. 先同步 dev
git checkout dev
git pull --rebase origin dev

# 2. 合入本线
git merge stream-a
#    解决冲突（冲突通常出现在公共契约文件）

# 3. 全量验证
npm run typecheck && npm test
npm run build:client

# 4. 推送并删除已合并的分支
git push origin dev
git branch -d stream-a
git push origin --delete stream-a
```

**用完即删**：stream 分支的价值在于隔离未完成的工作，
合入后继续挂着只会让人困惑「这条分支是不是还在开发」。

**冲突处理原则**：公共契约文件的冲突，由**改动方**负责解释并给出合并方案，
不要「两边都保留」——接口必须只有一个版本。

### 从 dev 到稳定分支

```bash
git checkout master        # 若已改名为 main，则用 main
git merge dev
git tag v0.2.0
git push origin master --tags
```

---

## 8. 进度同步机制

每份 `docs/plan/stream-*.md` 底部有**进度日志**，采用追加式记录：

```markdown
## 7. 进度日志

- `2026-11-25 · 完成版本回放的时间轴 UI` · @alice
- `2026-11-26 · 修复回放时日志未清空的问题` · @alice
```

### 规则

1. **追加，不删除历史**——日志是协作的时间线
2. 每条包含：日期 · 做了什么 · 谁做的
3. 涉及契约变更时，写明影响了哪条线

### 每周同步会（30 分钟）

按这三份文档过一遍即可，不需要额外准备：

| 环节 | 时长 | 内容 |
| --- | --- | --- |
| 上周交付 | 10 min | 各线念进度日志 |
| 本周计划 | 10 min | 更新「待办」勾选 |
| 卡点 | 10 min | 现场指定支援人 |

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
- [ ] 三份 `docs/plan/*.md` 的进度日志已更新

---

## 10. 常见问题

**Q：我可以同时改两条线吗？**
可以，但请开两个分支，不要在一个分支里混改——合并时会很难拆。

**Q：公共契约必须改，怎么办？**
先在进度日志记录需求，然后提交时标 `[契约变更]`，下次合并窗口三人一起过。
急的话可以直接在群里说，不要闷头改。

**Q：AI 生成了一大段代码，我不确定对不对？**
先看它有没有违反 [project.llm.md](./project.llm.md) 第 5 节的实测结论，
然后跑 `npm test`，最后按第 8 节清单人工验证。

**Q：为什么不能直接改稳定分支？**
因为三条线并行时，任何一次直推都可能覆盖别人的工作。
PR 是唯一的 review 点。
