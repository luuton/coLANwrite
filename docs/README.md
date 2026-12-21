# 文档索引

本目录存放 coLANwrite 的部署、运维、功能说明、决策记录与历史归档。**最后核对：2026-12-21，v0.5.0（dev）**。

> 三类读者请按入口选择：
> - **人（第一次使用 / 部署 / 运维）**：根目录 [README.md](../README.md)，然后按下方「部署与运维」进入具体文档。
> - **人（开发 / 维护）**：根目录 [CONTRIBUTING.md](../CONTRIBUTING.md)、[project.md](../project.md)、[decisions.md](./decisions.md)。
> - **LLM / AI 编码助手**：根目录 [project.llm.md](../project.llm.md) 是唯一 AI 上下文入口；`docs/plan/` 为历史归档，不要当作现行契约。

## 部署与运维

面向人类部署者与运维者。

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [operations.md](./operations.md) | 一键脚本、数据与备份、日志、管理令牌、限流与权限边界 | 现行 |
| [troubleshooting.md](./troubleshooting.md) | 启动、证书、P2P、业务页面常见故障排查 | 现行 |
| [deploy-server.md](./deploy-server.md) | 后端部署到云服务器（systemd、证书、安全组） | 现行 |
| [deploy-nginx.md](./deploy-nginx.md) | Nginx 反向代理、WebSocket 升级与限流 | 现行 |
| [deploy-cloudflare.md](./deploy-cloudflare.md) | 前端部署到 Cloudflare Pages（含构建配置、URL 参数与路径对照） | 现行 |
| [deploy-p2p-relay.md](./deploy-p2p-relay.md) | 纯 P2P 信令后端部署与 Cloudflare 回源注意事项 | 现行 |
| [deploy-docker.md](./deploy-docker.md) | Docker / Compose / Dockge 部署与模式切换 | 现行 |
| [portable.md](./portable.md) | Windows 便携版构建、使用与自动发行 | 现行 |
| [android.md](./android.md) | Android App（Capacitor）构建与已知限制 | 现行 |

部署形态选择：

- 同源单机：`deploy-server.md` 或 `deploy-docker.md`；
- Cloudflare Pages 静态前端 + 自建后端：`deploy-cloudflare.md` + `deploy-server.md`/`deploy-nginx.md`；
- 仅 P2P 信令：`deploy-p2p-relay.md`（或 Docker `signal` 模式）；
- 客户端打包：`portable.md` / `android.md`。

## 功能与实现参考（人类维护者，AI 可按需查阅）

| 文档 | 内容 |
| --- | --- |
| [waitlist.md](./waitlist.md) | 班级名单导入、候补申请、递补与权限 |
| [classroom-acceptance.md](./classroom-acceptance.md) | 课堂联调命令、真机操作步骤与三条分工线的验收记录 |
| [sheet-calculation.md](./sheet-calculation.md) | 电子表格公式、下拉验证与 Excel 兼容范围 |
| [inline-comments.md](./inline-comments.md) | 选区评论、回复、解决与原文删除后的行为 |
| [ui-theme.md](./ui-theme.md) | 语义设计令牌、暗色模式、移动端触控热区与可访问性约定 |
| [excel-export.md](./excel-export.md) | 选课/收集表 `.xlsx` / `.csv` 导出、后台导出任务、批量 ZIP、电子表格房间导入导出边界 |
| [mcp.md](./mcp.md) | 本地 MCP 配置、环境变量、工具清单、resources/prompts 与安全边界 |
| [security-audit.md](./security-audit.md) | 安全审计记录、已修复项、已缓解项与剩余限制 |
| [third-party.md](./third-party.md) | 开源致谢、第三方依赖版本与许可说明 |
| [decisions.md](./decisions.md) | ADR 技术决策记录（“为什么这样设计”与当前限制） |
| [optimization-roadmap.md](./optimization-roadmap.md) | 尚未完成的优化事项（已完成项见 ADR / GitHub issue #7） |

## 技术与协作（人类开发者）

| 文档 | 内容 |
| --- | --- |
| [../project.md](../project.md) | 架构、实测数据、关键技术约束 |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | 分支模型、协作流程、CI、公共契约与 AI 助手规范 |

## 给 LLM / AI 编码助手

| 文档 | 用途 |
| --- | --- |
| [../project.llm.md](../project.llm.md) | **唯一 AI 入口**：硬约束、常用命令、目录职责、实现现状速查、检查清单、常见错误 |

约定：`project.llm.md` 只保留编码时必须遵守的约束与速查；详细设计论证放 `project.md` 与 ADR，操作细节放专题文档。改动关键约束时同步更新它。

## 历史归档（仅人类查阅，不再作为状态源或契约）

| 文档 | 说明 |
| --- | --- |
| [plan/README.md](./plan/README.md) | 早期三线并行工作流说明（分支已合入 dev） |
| [plan/stream-a-core.md](./plan/stream-a-core.md) | 协同核心与编辑器历史计划/进度日志（契约样例已过时） |
| [plan/stream-b-transport.md](./plan/stream-b-transport.md) | 传输与服务端历史计划/进度日志（REST 表已过时） |
| [plan/stream-c-product.md](./plan/stream-c-product.md) | 产品与业务历史计划/进度日志 |
| [plan/editor-features.md](./plan/editor-features.md) | 编辑器功能候选池与早期评估记录（部分结论已被 ADR-018/020 取代） |

> 现行功能状态以 [../README.md](../README.md)、[../project.llm.md](../project.llm.md) 与 GitHub issue #7 为准；ADR 决策以 [decisions.md](./decisions.md) 为准。
