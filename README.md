# coLANwrite

**面向局域网与课堂场景的多人在线协作文档、电子表格与轻量业务收集工具。**

基于 Yjs（CRDT）+ TipTap（ProseMirror），数据保存在你自己的机器或浏览器中，不依赖公网、不托管用户数据。可用于小组文档协作、表格编辑、收集表和选课等场景；小规模可以直接浏览器间 P2P 直连，大规模或需要业务裁决时切到单机服务端模式。技术设计与实测数据见 [project.md](./project.md)。

## 快速开始

### 1. 下载 Release 版本（推荐）

普通使用优先从 [GitHub Releases](https://github.com/luuton/coLANwrite/releases/latest) 下载最新版本。Windows 可直接下载便携版 `coLANwrite-portable-win-x64.zip`（如提供 `SHA256SUMS.txt` 可先校验），解压后双击 `coLANwrite.cmd`；首次运行按照提示执行一次 `trust-cert.cmd` 信任本地 CA。便携版已内置 Node.js、生产依赖和构建好的前端，目标电脑无需安装 Node/npm，详细说明见 [docs/portable.md](./docs/portable.md)。

### 2. 从源码运行

要求：Node.js >= 22.6、现代浏览器，并通过 HTTPS 访问。

```bash
npm install
npm run cert            # 生成本地证书（换 IP 会自动续签同一 CA）
npm run build:client
npm run dev:full        # 方案 B：页面 + /collab + /signaling + /api 单端口启动
```

Windows 可双击 `start.cmd`；Linux/macOS 使用 `chmod +x start.sh stop.sh rebuild.sh start-backend.sh start-mcp.sh && ./start.sh`，脚本会检查依赖、证书与构建。启动后终端会打印局域网访问地址。

首次使用自签名证书时需信任本地 CA（当前用户即可，无需管理员）：

```bash
certutil -user -addstore Root "packages/server/certs/ca.pem"   # Windows
```

macOS/Linux 与其他方式见 [docs/troubleshooting.md](./docs/troubleshooting.md#导入证书)。

- 仅后端（前端另行静态托管）：`npm run dev:backend`、`start-backend.sh` / `start-backend.cmd`。
- 方案 A（P2P）：`npm run dev:p2p` 或 `start.cmd p2p` / `./start.sh p2p`（静态页 + 信令 + `/api`，无 `/collab`；仅信令用 `npm run dev:signal`）。

站内入口：大厅 `/`、使用指南 `/guide`、连接诊断 `/status`、收集表管理 `/collect`（新建 `/collect/new`）、选课学生端 `/enroll?system=<短码>`、选课管理后台 `/enroll/admin?system=<短码>`。

## 核心功能

- **文档协作**支持短码入房、口令、只读观察者、远程光标、历史回放和[行内评论与回复](./docs/inline-comments.md)。支持 `.docx` 导入导出与 Markdown/HTML/PDF 导出。
- **电子表格房间**支持多工作表、行列增删、[同表公式重算与下拉验证](./docs/sheet-calculation.md)。浏览器本地[导入导出 Excel](./docs/excel-export.md)，公式以结果值交换。
- **在线收集表**：创建者与填写者分离，分片存储、跨片汇总、开放/关闭/归档、单行修改/删除与凭证一次性转移；支持 `.xlsx`/`.csv` 导出（大导出后台生成）。仅服务器模式可用。
- **选课系统**支持[导入班级名单、候补与自动递补](./docs/waitlist.md)。创建者可以设置课程、学号规则、开放时间与退课/退出候补二次确认策略，并按仅查看/可管理/可删除签发管理员凭证；支持导出与归档结果。名额由服务端串行裁决，仅服务器模式可用。
- **离线与备份**：浏览器本地缓存离线可用，恢复后自动合并；支持 WebDAV 云备份（凭据只存本机浏览器），编辑器图片可上传到用户自己的 WebDAV（文档只存 URL）。
- **界面与主题**：支持浅色/暗色主题切换（默认跟随系统、本机记忆偏好），桌面与移动端响应式布局、44px 触控热区与键盘/读屏可访问性；文档纸张在暗色模式下保持浅色以保证既有文字色与高亮可读。详见 [docs/ui-theme.md](./docs/ui-theme.md)。
- **本地 / 远程 MCP**：默认通过 stdio 向 Claude Code 等客户端暴露房间、收集表、选课与导出工具，也可启用可选 Streamable HTTP（专用令牌、默认回环绑定）。配置见 [docs/mcp.md](./docs/mcp.md) 与 [.mcp.example.json](./.mcp.example.json)。

## 两种运行模式

| 对比项 | 方案 A：P2P 小规模 | 方案 B：单机服务端大规模 |
| --- | --- | --- |
| 传输 | WebRTC 直连 | WebSocket 经服务器中转 |
| 服务器 | 只做信令，**可退场** | 页面 + 协同 + 信令 + API，全程在线 |
| 适用人数 | 2–14 人 | 20–500 人 |
| 收集表 / 选课 | 不支持 | 支持（服务端权威裁决） |

## 部署

| 部署形态 | 页面 | 协同服务 |
| --- | --- | --- |
| 同源（默认） | 服务端自己提供 | 同一台机器 |
| 静态站 + 本地服务 | Cloudflare Pages 等 | 局域网机器，页面加 `?server=https://<主机IP>:8443` |
| 静态站 + 云服务端 | Cloudflare Pages 等 | 公网服务器，页面加 `?server=https://<域名>` |

公网部署请设置房间口令并配置反向代理限流，`/admin` 默认仅允许内网/回环来源访问。部署与运维文档索引见 [docs/README.md](./docs/README.md#部署与运维)。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `start.cmd` / `./start.sh` | 一键启动完整服务（`start.sh` 支持 `--no-build`、`--backend`、`--admin-token` 等参数） |
| `start-backend.sh` / `start-backend.cmd` | 只启动后端，不提供静态页面 |
| `stop.cmd` / `./stop.sh` / `npm run stop` | 停止服务并清理端口 |
| `rebuild.cmd` / `./rebuild.sh` / `npm run build:client` | 重新构建前端 |
| `npm run mcp` / `start-mcp.sh` / `start-mcp.cmd` | 本地 MCP 服务（通常由 MCP 客户端调用） |
| `npm run typecheck` | 类型检查 |
| `npm test` | 单元测试与服务端集成测试 |
| `npm run test:rooms` / `npm run test:editor` | 双浏览器房间 / 编辑器回归（默认 Edge，可用 `BROWSER_PATH` 指定） |
| `npm run test:regression` / `npm run test:collect` | 构建前端后运行综合回归 / 收集表双端保存与重试测试，使用临时数据目录 |
| `npm run test:waitlist` / `npm run test:sheet` / `npm run test:comments` | 构建前端后分别验证选课候补、表格计算与下拉验证、文档评论协作 |
| `npm run test:acceptance` | 自动构建并运行[课堂联调验收](./docs/classroom-acceptance.md)，覆盖连接诊断、三端协同和 48 人并发选课 |

## 使用约束与已知边界

1. **必须 HTTPS 且信任证书**：HTTP 下 `crypto.subtle`、Service Worker、剪贴板不可用。
2. **HTTPS 页面不能连 `ws://`**（`ws://localhost` 例外），只能连 `wss://`。
3. **P2P 测试用独立浏览器进程**：同浏览器多标签会走 BroadcastChannel，产生假成功。
4. **退场前等「已同步」**：握手阶段关闭信令会中断同步。
5. **`/admin` 删除不可恢复**：操作前先停服备份数据目录（默认 `packages/server/data/`）。
6. 浏览器没有 UDP/mDNS API，局域网发现依赖服务端 UDP 通告、扫码或短码；名额、唯一性等业务约束必须由服务端裁决。
7. P2P 建连成本随人数增长，20 人时写入延迟约 885ms，应切到服务器模式。

## 文档

| 读者 | 文档 |
| --- | --- |
| 首次使用 / 部署 / 运维 | [docs/README.md](./docs/README.md)、[docs/operations.md](./docs/operations.md)、[docs/troubleshooting.md](./docs/troubleshooting.md) |
| 贡献者 | [CONTRIBUTING.md](./CONTRIBUTING.md)、[project.md](./project.md)、[docs/decisions.md](./docs/decisions.md) |
| 功能与实现说明 | [docs/ui-theme.md](./docs/ui-theme.md)、[docs/excel-export.md](./docs/excel-export.md)、[docs/mcp.md](./docs/mcp.md)、[docs/security-audit.md](./docs/security-audit.md)、[docs/third-party.md](./docs/third-party.md) |
| AI 编码助手 | [project.llm.md](./project.llm.md)（动手前先读） |

## 开源致谢

coLANwrite 以 [MIT](./LICENSE) 发布。感谢以下开源项目（以依赖方式使用，未修改其源码；完整清单与许可见 [docs/third-party.md](./docs/third-party.md)）：

- 协同与编辑：Yjs、y-webrtc、y-indexeddb、@hocuspocus/provider、@hocuspocus/server、TipTap、marked、highlight.js、lowlight
- 文档与表格：fflate、read-excel-file、mammoth、docx
- 服务与前端：React、React DOM、Vite、ws、node-forge、uqr、vite-plugin-pwa、Capacitor

## 许可证

[MIT](./LICENSE) © coLANwrite contributors。可自由使用、修改、再分发，再分发时请保留版权与许可声明。
