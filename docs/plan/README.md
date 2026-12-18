# 并行工作流总览（历史归档）

> **历史归档，不再维护为现行契约或状态源。** 2026-12 早期曾按 A/B/C 三条并行线开发；相关 `stream-a/b/c` 分支均已合入 `dev`。
> 现行文档入口见 [docs/README.md](../README.md)，协作规范见 [CONTRIBUTING.md](../../CONTRIBUTING.md)，接口以 `packages/shared/src/` 源码与 [decisions.md](../decisions.md) 为准；剩余待办见 [optimization-roadmap.md](../optimization-roadmap.md) 与 GitHub issue #7。
> 本目录中的 REST 样例、Provider 样例、状态表与进度日志记录的是当时快照，**不要作为当前实现依据**。

## 三条线（历史）

| 线 | 职责 | 主目录 | 历史文档 |
| --- | --- | --- | --- |
| **A · 协同核心** | CRDT 抽象层、编辑器、光标、离线持久化 | `packages/shared/src/{provider,awareness}` `packages/client/src/{editor,collab}` | [stream-a-core.md](./stream-a-core.md) |
| **B · 传输与服务端** | TLS 单端口、Hocuspocus、信令、房间 API、发现 | `packages/server/*` `scripts/*` | [stream-b-transport.md](./stream-b-transport.md) |
| **C · 产品与业务** | 界面、PWA、WebDAV、收集表、选课裁决 | `packages/client/src/{ui,storage,pwa}` | [stream-c-product.md](./stream-c-product.md) |

## 候选功能池（历史记录）

- [editor-features.md](./editor-features.md)：早期编辑器/文档功能候选、评估与验收记录（其中 5.1-5.7 等早期评估已被 5.8 与 ADR-018/020 更新/取代）。现行剩余项以 roadmap 为准。

## 已合入的功能与后续替代

- 原计划 F16 服务能力声明、F17 文档导出，以及后续的 Word 导入导出、电子表格房间、收集表、选课、审计、批量导出、后台导出任务等均已在 `dev` 实现。
- 当前功能状态以 [README.md](../../README.md)、[project.llm.md](../../project.llm.md) 与 GitHub issue #7 为准；历史进度日志保留在各 stream 文档底部，只作时间线参考。
