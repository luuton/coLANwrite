# coLANwrite

局域网多人在线协作文档与电子表格编辑器。基于 Yjs（CRDT）+ TipTap（ProseMirror），不依赖公网，不托管用户数据。技术设计与实测数据见 [project.md](./project.md)。

| | 方案 A：P2P 小规模 | 方案 B：单机服务端大规模 |
|---|---|---|
| 传输 | WebRTC 直连（全连接网格） | WebSocket 经服务器中转（星型） |
| 服务器 | 只做信令介绍，**可退场** | 页面 + 协同 + 信令 + API，全程在线 |
| 实测人数 | 2–14 人 | 20–500 人 |
| 配额业务 | 不支持 | 支持（服务端权威裁决） |

## 快速开始

要求：Node.js >= 22、现代浏览器、HTTPS 访问。

```bash
npm install
npm run cert
npm run build:client
npm run dev:full        # 方案 B：单端口承载页面 + /collab + /signaling + /api
```

Windows 可双击 `start.cmd`（缺 Node.js 时询问是否下载便携版 Node 22 LTS 到 `%LOCALAPPDATA%\coLANwrite\node`，无需管理员权限）；Linux/macOS 用 `chmod +x start.sh stop.sh rebuild.sh start-backend.sh start-mcp.sh && ./start.sh`。脚本会检查依赖、证书与构建。

- 仅后端（静态站托管前端）：`npm run dev:backend`、`start-backend.sh`、`start-backend.cmd`；前端用 `?server=https://<主机IP>:8443` 或大厅「服务端」面板指向它。
- 方案 A（仅信令 + 静态页）：`npm run dev:p2p` 或 `start.cmd p2p` / `./start.sh p2p`。
- 信任本地 CA（首次一次性；换 IP 自动用同一 CA 续签）：`certutil -user -addstore Root "packages/server/certs/ca.pem"`（Windows 当前用户无需管理员）；macOS 与详情见 [docs/troubleshooting.md](./docs/troubleshooting.md#导入证书)。

启动后终端打印局域网地址，浏览器打开即可。站内还有 `/guide`（使用指南）、`/status`（连接诊断）、`/collect`（收集表）、`/enroll?system=<短码>`（选课学生端）与 `/enroll/admin?system=<短码>`（选课后台，仅创建者凭证）。

## 核心功能

- **文档协作**：新建房间或输入 6 位短码加入，可设房间口令、邀请/观察者与二维码；支持标题、列表、任务项、引用、代码块、表格、链接、远程光标、历史回放与 `.docx` 导入导出，另保留 Markdown 导入及 Markdown/HTML/PDF 导出。
- **电子表格房间**：独立 `kind='sheet'` 房间，与文档房间共享短码、口令、观察者、邀请、P2P/服务器模式、离线缓存与落盘；支持多工作表、单元格编辑与增删行列/工作表，上限 20 表、每表 2000 行 × 100 列、非空单元格 20000、单格 32767 字符。右侧「导入 / 导出」支持 `.xlsx`（≤ 5 MB，仅值、不计算公式/宏，不支持 `.xls`/`.xlsm`），浏览器本地完成，详见 [docs/excel-export.md](./docs/excel-export.md)。
- **收集表**（`/collect?form=<短码>`）：仅创建者可见全部内容与汇总，填写者只提交最小表头表单；支持按需分片、跨片汇总、开放/关闭/归档与截止时间、受控列与单行修改/删除、墓碑压实、提交幂等令牌与单表行数上限，仅服务器模式可用。创建者凭证只返回一次并保存本机 `localStorage`（服务端仅存摘要），仍持有凭证时可用 10 分钟一次性转移码换机并轮换旧凭证；原设备凭证也已丢失时无法找回。元数据快照 `forms.json` 带校验和，变更追加到 `forms.wal`（最小差异、残行恢复、压实、失败回滚/503）。
- **选课系统**：学生端 `/enroll?system=<短码>` 只显示课程名额、阶段与本人状态（未开始显示倒计时，已设置定时结束时显示截止提示）；管理后台 `/enroll/admin?system=<短码>` 可管理课程、配置学生标识校验规则与允许名单、开始/定时开始/定时结束自动关闭/手动关闭选课与导出名单，支持跨短码/标题搜索，名单较大时导出前确认。名额由服务端串行裁决并采用快照 + WAL（`enroll.json` 校验和、`enroll.wal` 重放/压实/回滚）；身份 token 为带密钥环的 HMAC 签名令牌，默认 2 小时有效，服务重启后仍有效（可用 `COLANWRITE_ENROLL_IDENTITY_SECRET`/`_TTL_MS` 覆盖），系统删除或同短码重建会拒绝旧 token；非生产默认使用占位身份实现，`NODE_ENV=production` 默认 fail-closed，真实认证需注入 `EnrollIdentityVerifier`（或显式设置 `COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1` 演示）。创建者凭证同样仅本机保存，支持一次性转移码但不提供无持有者找回。收集表与选课结果均可流式导出压缩的 `.xlsx`（带日期/数字语义格式）或显式单表扁平 `.csv`（UTF-8 BOM、CRLF、公式注入防护，不含统计汇总工作表）。
- **云备份**：编辑页侧栏「云备份」配置自己的 WebDAV，浏览器直传备份，恢复按 CRDT 合并、不覆盖本地内容；凭据只存本机浏览器，WebDAV 需开启 CORS。
- **本地 MCP**（`npm run mcp` / `./start-mcp.sh` / `start-mcp.cmd`）：stdio 暴露房间、收集表、选课与 Excel/CSV 导出工具（导出可选摘要预览，`format: 'xlsx' | 'csv'` 默认 `xlsx`），并提供只读发现工具 `owned_resources`、标准 resources/prompts 与中文错误；兼容本地 Claude Code 等客户端，stdout 仅 JSON-RPC，不自动安装依赖。配置模板见 [.mcp.example.json](./.mcp.example.json)（复制为已忽略的 `.mcp.json` 并填写本机密钥），完整说明见 [docs/mcp.md](./docs/mcp.md)。
- **离线 / P2P**：断网可继续编辑，恢复后自动合并，页面壳加载后可离线打开；方案 A 信令可退场，但收集表、选课等业务仅支持方案 B。

## 运维速查

| 命令 | 作用 |
| --- | --- |
| `start.cmd` / `./start.sh` | 一键启动完整服务（支持 `p2p`、`--no-build`、`--backend`） |
| `start-backend.sh` / `start-backend.cmd` | 只启动后端，不提供静态页 |
| `stop.cmd` / `./stop.sh` / `npm run stop` | 停止服务并清理端口 |
| `rebuild.cmd` / `./rebuild.sh` | 重新构建前端 |
| `npm run mcp` / `start-mcp.sh` / `start-mcp.cmd` | 本地 MCP 服务（通常由 MCP 客户端调用） |
| `LOG_LEVEL=debug npm run dev:full` | 调整日志级别（error/warn/info/debug） |

数据默认在 `packages/server/data/`；备份前先停服（会把 `enroll.wal`/`forms.wal` 压实进快照），再复制整个目录（含 WAL 与可选身份密钥环）。`/admin` 管理令牌默认随机生成并打印一次，也可用 `ADMIN_TOKEN` 或 `--admin-token` 固定（至少 8 位，推荐 32 位以上随机串）；页面只保存于当前标签页 `sessionStorage`，且管理入口默认仅允许内网/回环来源。日志不记录口令、令牌与正文。应用层已按 IP/动作限流并对失败登录冷却，详见 [docs/operations.md](./docs/operations.md)。

## 部署

| 形态 | 页面 | 协同服务 |
| --- | --- | --- |
| 同源（默认） | 服务端自己 | 同一台机器 |
| 静态站 + 本地服务 | Cloudflare Pages 等 | 局域网机器，页面加 `?server=https://<主机IP>:8443` |
| 静态站 + 云服务端 | Cloudflare Pages 等 | 公网服务器，页面加 `?server=https://<域名>` |

云服务器证书需包含公网地址：`PUBLIC_HOST=<公网IP或域名> npm run cert`。公网部署务必设置房间口令、Nginx 限流；`/admin` 默认仅允许内网/回环来源访问（公网固定 IP 需同时配置 `ADMIN_ALLOWED_IPS`/`ADMIN_ALLOWED_CIDRS` 与 Nginx 白名单，或优先走 VPN/Tailscale）。

| 内容 | 文档 |
|---|---|
| 前端托管 / 配置速查 | [deploy-cloudflare.md](./docs/deploy-cloudflare.md) / [cloudflare-config.md](./docs/cloudflare-config.md) |
| 后端 / 部署现状 | [deploy-server.md](./docs/deploy-server.md) / [deploy-status.md](./docs/deploy-status.md) |
| 纯 P2P 信令后端 | [deploy-p2p-relay.md](./docs/deploy-p2p-relay.md) |
| 反向代理与限流 | [deploy-nginx.md](./docs/deploy-nginx.md) |
| Docker / Compose | [deploy-docker.md](./docs/deploy-docker.md) |
| Windows 便携版 / Android App | [portable.md](./docs/portable.md) / [android.md](./docs/android.md) |

## 开发

```bash
npm run typecheck      # 类型检查
npm test               # 单元测试与服务端集成测试
npm run build:client   # 构建前端
npm run test:rooms     # 双浏览器房间回归（需先构建并信任 localhost 证书）
npm run test:editor    # 双浏览器编辑器回归
```

`test:rooms` / `test:editor` 默认用 Edge，可用 `BROWSER_PATH` 指定 Chromium 系浏览器；两者使用临时端口与独立数据目录，故意触发的口令拒绝日志属预期。AI 助手动手前先读 [project.llm.md](./project.llm.md)，分支与合并流程见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 使用约束

1. **必须 HTTPS 且信任证书**：普通 HTTP 下 `crypto.subtle`、Service Worker、剪贴板不可用；自签名证书未导入时 Service Worker 注册失败。
2. **HTTPS 页面不能连 `ws://`**（`ws://localhost` 例外），只能连 `wss://`。
3. **P2P 测试用独立浏览器进程**：同浏览器多标签会走 BroadcastChannel，产生假成功。
4. **退场前等「已同步」**：握手阶段关闭信令会中断同步。
5. **`/admin` 删除不可恢复**：会彻底清理对应数据；操作前先停服备份 `data/`。

## 已知边界

- 浏览器没有 UDP/mDNS API，房间发现依赖服务端 UDP 通告 + 扫码/短码。
- 名额、唯一性等业务约束不能交给 CRDT，必须由服务端裁决。
- P2P 建连成本随人数增长，20 人时写入延迟约 885ms，应切到服务器模式。

## 文档

| 文档 | 内容 |
| --- | --- |
| [project.md](./project.md) | 技术设计、实测数据、风险与路线 |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | 分支模型、并行开发、合并流程 |
| [project.llm.md](./project.llm.md) | AI 助手必读的硬约束 |
| [docs/operations.md](./docs/operations.md) | 运维、数据、日志、管理令牌 |
| [docs/troubleshooting.md](./docs/troubleshooting.md) | 启动、证书、P2P 排障 |
| [docs/security-audit.md](./docs/security-audit.md) | 安全审计与已知限制 |
| [docs/excel-export.md](./docs/excel-export.md) | Excel `.xlsx`/CSV 导出实现、工作簿结构与电子表格导入/导出边界 |
| [docs/third-party.md](./docs/third-party.md) | 开源致谢与第三方依赖清单 |
| [docs/optimization-roadmap.md](./docs/optimization-roadmap.md) | 收集表与选课系统后续优化方向（P0/P1/P2） |
| [docs/mcp.md](./docs/mcp.md) | 本地 MCP 配置、环境变量、工具清单与权限边界 |
| [docs/plan/editor-features.md](./docs/plan/editor-features.md) | 编辑器与文档功能候选池 |

## 开源致谢

coLANwrite 以 [MIT](./LICENSE) 发布。感谢以下开源项目（以依赖方式使用，未修改其源码）；详细清单见 [docs/third-party.md](./docs/third-party.md)。

| 项目 | 链接 |
| --- | --- |
| fflate | https://github.com/101arrowz/fflate |
| read-excel-file | https://gitlab.com/catamphetamine/read-excel-file |
| mammoth | https://github.com/mwilliamson/mammoth.js |
| docx | https://github.com/dolanmiu/docx |
| Yjs | https://github.com/yjs/yjs |
| y-webrtc / y-indexeddb | https://github.com/yjs/y-webrtc · https://github.com/yjs/y-indexeddb |
| @hocuspocus/provider（及 `@hocuspocus/server`） | https://github.com/ueberdosis/hocuspocus |
| TipTap | https://github.com/ueberdosis/tiptap |
| marked | https://github.com/markedjs/marked |
| highlight.js / lowlight | https://github.com/highlightjs/highlight.js · https://github.com/wooorm/lowlight |
| uqr | https://github.com/unjs/uqr |
| ws | https://github.com/websockets/ws |
| node-forge | https://github.com/digitalbazaar/forge |
| React / React DOM | https://github.com/react/react |
| Vite | https://github.com/vitejs/vite |

## 许可证

[MIT](./LICENSE) © coLANwrite contributors。可自由使用、修改、再分发，再分发时请保留版权与许可声明。
