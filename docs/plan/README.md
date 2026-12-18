# 并行工作流总览

项目拆成三条可并行推进的线，各自有独立的计划文档与进度日志。
目的是：多个 Agent / 多个开发者可以同时工作而不互相阻塞。

## 三条线

| 线 | 职责 | 主目录 | 文档 |
| --- | --- | --- | --- |
| **A · 协同核心** | CRDT 抽象层、编辑器、光标、离线持久化 | `packages/shared/src/{provider,awareness}` `packages/client/src/{editor,collab}` | [stream-a-core.md](./stream-a-core.md) |
| **B · 传输与服务端** | TLS 单端口、Hocuspocus、信令、房间 API、发现 | `packages/server/*` `scripts/*` | [stream-b-transport.md](./stream-b-transport.md) |
| **C · 产品与业务** | 界面、PWA、WebDAV、收集表、选课裁决 | `packages/client/src/{ui,storage,pwa}` | [stream-c-product.md](./stream-c-product.md) |

## 候选功能池

已识别但未排期的功能汇总在 **[editor-features.md](./editor-features.md)**：
编辑器扩展、文档级功能、协作专有功能、结构性变化，均标注了优先级、
成本、归属线与陷阱。

排期时从那里挑，勾选后把进度写回对应 stream 文档。

当前已排入计划的两项：

- **文档导出（F17）**：Markdown / HTML / 打印 PDF，纯客户端，C 线，详见 editor-features.md
- **服务能力声明（F16）**：`GET /api/info` 与 UDP 版本/能力通告，B 线，详见 stream-b-transport.md

## 依赖关系

```
        A 协同核心
        ↑         ↑
        │         │
    B 传输层   C 产品层
        ↑         ↑
        └────┬────┘
        公共契约 shared
```

- **`packages/shared/src/types.ts` 是公共契约**，三条线都依赖它。
  修改前必须在三份文档里同步进度，否则会互相踩。
- B 和 C 之间没有直接依赖，可以完全并行。
- A 依赖 B 提供的服务端地址格式（`wss://host:port/collab`），
  C 依赖 A 的 `CollabProvider` 接口。

## 接口冻结区

以下文件属于**契约**，改动需要三线共同确认：

| 文件 | 内容 |
| --- | --- |
| `packages/shared/src/types.ts` | `CollabProvider`、`CollabStatus`、`CollabMode` |
| `packages/shared/src/createProvider.ts` | 工厂函数签名 |
| `packages/server/src/http-api.ts` | REST 接口形状 |
| `packages/client/src/collab/useCollab.ts` | 前端会话对象的字段 |

## 工作流约定

> 完整的协作规范（分支模型、合并窗口、提交格式、AI 提示词模板）
> 见 [CONTRIBUTING.md](../../CONTRIBUTING.md)。以下只列与本目录直接相关的部分。

1. **日常直接提交 `dev`**：`git pull --rebase` → 改 → 验证 → 提交 → 推送
2. **每线只改自己目录下的文件**；需要改公共契约时，先在三份文档各记一条
3. **提交前必须**：`npm run typecheck && npm test` 全绿（`dev` 无 PR 保护，这是唯一闸门）
4. **stream 分支只在跨多天的大改时用**，合入 `dev` 后立即删除
5. **进度日志**：每份文档底部有「进度日志」，追加记录，不要删历史

## 当前整体状态

| 线 | 已完成 | 进行中 | 未开始 |
| --- | --- | --- | --- |
| A | 抽象层、双适配器、编辑器、光标、离线持久化、重连、历史预览、版本恢复、只读观察者、表格、链接、任务列表、下划线、高亮、字数统计、图片 URL 引用、代码块语法高亮、文字颜色、对齐、占位提示、页面底色（本机） | — | — |
| B | 单端口 TLS、本地 CA 证书自动续签与热替换、协同与信令、房间 API、UDP 通告与接收、房间重启恢复、服务退出、WS 只读验证、F14 收集表默认私有（v2 ownerHash、公开表头/HTTP 提交、DirectConnection 写入、分片/汇总 API 与受管命名空间）、F15 多系统名额裁决与创建者管理 API、身份识别 verifier/短期 token、`/enroll-ws?system=` 脱敏广播、学生标识正则规则（整串匹配/可视化配置接口/旧名单退课兼容）、真正 XLSX 导出（零依赖 STORED ZIP+OOXML、选课/收集表创建者接口）、本地 stdio MCP 服务（零依赖 JSON-RPC、规则配置/导出工具） | 跨设备验证 | 多实例部署（名额与收集表均为单实例权威） |
| C | 大厅、邀请二维码（含网卡名）、口令重试、观察者入口、PWA、流量面板、状态面板、文档导出、大纲导航与章节锚点、文档模板、WebDAV 云备份（凭据仅 localStorage，备份/合并恢复，CORS 提示）、查找替换、导入 Markdown、收集表（创建者视图/填写者最小表单、虚拟表格/按需分片/汇总自动刷新、Excel 导出）、选课系统（独立管理后台与学生端、身份识别占位接口、乐观回滚/脱敏实时公示、定时/手动开始与关闭、开始前预览与结束后个人结果、学生标识正则可视化配置、Excel 导出）、新建房间应用入口、加入房间统一短码解析、/admin 应用房间管理、选课系统删除、大厅房间列表含本机创建的收集表入口（可删除） | 真机扫码验证 | — |

> 最后更新：见各文档底部的进度日志。
