# coLANwrite

局域网多人在线协作文档编辑器。基于 Yjs（CRDT）+ TipTap（ProseMirror），不依赖公网，不托管用户数据。

| | 方案 A：P2P 小规模 | 方案 B：单机服务端大规模 |
|---|---|---|
| 传输 | WebRTC 直连（全连接网格） | WebSocket 经服务器中转（星型） |
| 服务器 | 只做信令介绍，**可退场** | 页面 + 协同 + 信令 + API，全程在线 |
| 实测人数 | 2–14 人 | 20–500 人 |
| 配额业务 | 不支持 | 支持（服务端权威裁决） |

技术设计与实测数据见 [project.md](./project.md)。

## 快速开始

要求：Node.js >= 22、现代浏览器、HTTPS 访问。

```bash
npm install
npm run cert
npm run build:client
npm run dev:full        # 方案 B：单端口承载页面 + /collab + /signaling + /api
```

Windows 可以直接双击 `start.cmd`。首次运行若未检测到 Node.js，会询问是否下载便携版
Node 22 LTS 到 `%LOCALAPPDATA%\coLANwrite
ode`，无需管理员权限（约 30 MB）。

Linux/macOS 用：

```bash
chmod +x start.sh stop.sh rebuild.sh start-backend.sh
./start.sh
```

它们都会检查依赖、证书和构建。

如果页面部署在 Cloudflare Pages 等静态站，可以只启动后端（API + 协同 + 信令，不含静态页）：

```bash
npm run dev:backend
./start-backend.sh      # Linux/macOS
start-backend.cmd       # Windows
```

前端用 `?server=https://<主机IP>:8443` 或大厅「服务端」面板指向它。

首次使用需要让设备信任本地 CA（只需一次，之后换 IP 自动续签；否则 Service Worker 无法注册）：

```bash
# Windows（当前用户，无需管理员）
certutil -user -addstore Root "packages/server/certs/ca.pem"
```

校园网等 DHCP 环境每次启动 IP 可能变化：服务会自动用同一个本地 CA 重签服务器证书
（`cert.pem` 更新、`ca.pem` 不变），无需手动运行 `npm run cert`，已信任 `ca.pem` 的设备也无需重新导入。

macOS 与详细步骤见 [docs/troubleshooting.md](./docs/troubleshooting.md#导入证书)。

启动后终端会打印局域网地址，浏览器打开即为完整界面。站内还有：

- `/guide`：图文使用指南
- `/status`：连接诊断，检测环境、API、协同、信令与 ICE 候选

方案 A 用 `npm run dev:p2p`，它只启动信令与静态页。

## 日常使用

- 大厅填写显示名，新建房间或输入 6 位短码加入
- 新建时可设房间口令（至少 8 位）；加入者必须输入正确口令
- 创建者可以改名或关闭房间；关闭后在线成员会立即断开
- 「邀请」提供二维码和链接，可勾选邀请对方以观察者身份加入
- 观察者可以查看内容、成员和远程光标，但不能编辑
- 支持标题、列表、引用、代码块、表格、链接、任务列表、远程光标与历史回放
- 断网可继续编辑，恢复网络后自动合并；页面壳首次加载后可离线打开
- 编辑页侧栏「云备份」可配置你自己的 WebDAV：浏览器直传备份（可选可读 JSON 副本），恢复按 CRDT 合并、不覆盖本地内容；地址与用户名/密码令牌只保存在本机浏览器，WebDAV 需开启 CORS

完整说明见启动后的 `/guide`。

## 运维

| 命令 | 作用 |
| --- | --- |
| `start.cmd` / `start.cmd p2p` | Windows 一键启动完整服务 / P2P |
| `start.sh` / `start.sh p2p` | Linux/macOS 一键启动（支持 `--no-build`、`--backend`） |
| `start-backend.sh` / `start-backend.cmd` | 只启动后端，不提供静态页 |
| `npm run dev:backend` | 只启动后端（不构建前端） |
| `stop.cmd` / `./stop.sh` | 停止服务并清理端口 |
| `rebuild.cmd` / `./rebuild.sh` | 重新构建前端 |
| `npm run stop` | 停止占用 8443 的服务 |
| `PORT=8444 npm run dev:full` | 换端口启动 |
| `npm run dev:client` | 前端热更新（不能单独提供协作服务） |

数据默认在 `packages/server/data/`：`rooms.json` 保存房间登记，`<短码>.ydoc` 保存正文。
重启会恢复登记与正文，在线人数从零统计；备份时先停服，再复制整个目录。

```bash
LOG_LEVEL=debug npm run dev:full      # error | warn | info | debug
LOG_FORMAT=json npm run dev:full      # text | json
ADMIN_TOKEN=my-long-admin-token npm run dev:full
npm run dev:full -- --admin-token=my-long-admin-token
```

- 日志 scope：`app.audit` / `app.auth` / `app.api` / `app.signaling` 等，不记录口令、令牌与正文
- `/admin` 管理令牌默认随机生成并打印一次，也可用环境变量或启动参数固定（至少 8 位）
- 服务端每 3 秒通过 UDP 41234 广播房间预览；`npm run discover` 可接收，`COLANWRITE_DISCOVERY=0` 可关闭

完整说明见 [docs/operations.md](./docs/operations.md)。

## 故障排查

先打开 `/status` 和 `https://<主机局域网IP>:8443/api/health`，再看服务端日志。

| 现象 | 快速处理 |
| --- | --- |
| `EADDRINUSE ... 8443` | `npm run stop`，或换端口 |
| 提示缺少证书 | `npm run cert` |
| 页面空白 / 404 | `npm run build:client` |
| 证书警告 | 导入信任库 |
| P2P 一直同步中 | 确认双方短码一致；手机查 `/status` 是否被 mDNS 混淆 |
| 云备份失败 / 提示网络或 CORS | 确认 WebDAV 可访问且允许来源、Methods `PUT, GET, OPTIONS`、Headers `Authorization, Content-Type` |
| 方案 A 下服务器模式离线 | 方案 A 只有信令，请用 P2P 模式或 `dev:full` |

跨设备 P2P、证书导入、更新后一直离线等详细步骤见
[docs/troubleshooting.md](./docs/troubleshooting.md)。

## 部署

同一份前端产物支持三种形态，靠「服务端」地址解析切换：

| 形态 | 页面 | 协同服务 |
| --- | --- | --- |
| 同源（默认） | 服务端自己 | 同一台机器 |
| 静态站 + 本地服务 | Cloudflare Pages 等 | 局域网机器，页面加 `?server=<IP>:8443` |
| 静态站 + 云服务端 | Cloudflare Pages 等 | 公网服务器，页面加 `?server=<域名>` |

云服务器证书需要显式包含公网地址：

```bash
PUBLIC_HOST=<公网IP或域名> npm run cert
```

| 内容 | 文档 |
| --- | --- |
| 前端托管（Cloudflare Pages） | [deploy-cloudflare.md](./docs/deploy-cloudflare.md) |
| 后端（云服务器） | [deploy-server.md](./docs/deploy-server.md) |
| 纯 P2P 信令后端 | [deploy-p2p-relay.md](./docs/deploy-p2p-relay.md) |
| 反向代理与限流 | [deploy-nginx.md](./docs/deploy-nginx.md) |
| Docker / Compose | [deploy-docker.md](./docs/deploy-docker.md) |
| Windows 便携版 | [portable.md](./docs/portable.md) |
| Android App | [android.md](./docs/android.md) |
| 配置速查 / 部署现状 | [cloudflare-config.md](./docs/cloudflare-config.md) / [deploy-status.md](./docs/deploy-status.md) |

Cloudflare 构建参数：Build command `npm run build:client`，输出目录 `packages/client/dist`，
Root directory 留空（必须是仓库根）。公网部署务必设置房间口令、Nginx 限流，并限制 `/admin` 只允许内网访问。

## 开发

```bash
npm run typecheck      # 类型检查
npm test               # 单元测试与服务端集成测试
npm run build:client   # 构建前端
npm run test:rooms     # 双浏览器房间回归（需先构建并信任 localhost 证书）
npm run test:editor    # 双浏览器编辑器回归
```

`test:rooms` / `test:editor` 默认使用 Edge，可用 `BROWSER_PATH` 指定 Chromium 系浏览器；
两者都使用临时端口与独立数据目录，测试中故意触发的口令拒绝日志属于预期。

```
packages/
  shared/   协作抽象层、类型、协议工具
  server/   TLS 单端口服务、Hocuspocus、信令、房间注册表、UDP 发现
  client/   React + Vite + TipTap
scripts/    证书、启停、回归脚本
```

分支模型、三线分工与合并流程见 [CONTRIBUTING.md](./CONTRIBUTING.md)；
AI 助手动手前先读 [project.llm.md](./project.llm.md)。

## 使用约束

1. **必须 HTTPS。** `crypto.subtle`、Service Worker、剪贴板在普通 HTTP 下不可用。
2. **证书必须被信任。** 自签名证书未导入时，Service Worker 注册会失败。
3. **HTTPS 页面不能连 `ws://`。** 只能连 `wss://`（`ws://localhost` 例外）。
4. **P2P 测试必须用独立浏览器进程。** 同浏览器多标签会走 BroadcastChannel，产生假成功。
5. **退场前等「已同步」。** 握手阶段关闭信令会中断同步。

实测细节见 [project.md](./project.md) 第 5 章。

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
| [docs/plan/editor-features.md](./docs/plan/editor-features.md) | 编辑器与文档功能候选池 |

## 许可证

[MIT](./LICENSE) © coLANwrite contributors。可自由使用、修改、再分发，再分发时请保留版权与许可声明。
