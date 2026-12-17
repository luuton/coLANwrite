# coLANwrite

局域网多人在线协作文档与电子表格编辑器。基于 Yjs（CRDT）+ TipTap（ProseMirror），不依赖公网，不托管用户数据。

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
Node 22 LTS 到 `%LOCALAPPDATA%\coLANwrite\node`，无需管理员权限（约 30 MB）。

Linux/macOS 用：

```bash
chmod +x start.sh stop.sh rebuild.sh start-backend.sh start-mcp.sh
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
- `/collect`：在线收集表（默认仅创建者可见全部内容与汇总；填写者只提交最小表头表单）
- `/enroll`：选课系统学生端（只显示课程名额与本人选课状态；`?system=<短码>`）
- `/enroll/admin`：选课系统管理后台（仅创建者凭证可用，独立于学生端）

方案 A 用 `npm run dev:p2p`，它只启动信令与静态页。

## 日常使用

- 大厅填写显示名，新建房间或输入 6 位短码加入。新建时可从「新建房间或应用」选择文档模板、收集表、选课系统或电子表格。短码在服务端统一解析：文档/电子表格房间进入对应工作区，收集表进入 `/collect?form=<短码>`，选课系统在无本机创建者凭证时进入 `/enroll?system=<短码>` 学生端（有本机凭证时进入 `/enroll/admin?system=<短码>`）。主页不再直接展示“局域网协作小工具”分块，收集表/选课页面之间也不互相转跳
- 新建时可设房间口令（至少 8 位）；加入者必须输入正确口令
- 创建者可以改名或关闭房间；关闭后在线成员会立即断开
- 「邀请」提供二维码和链接，可勾选邀请对方以观察者身份加入
- 观察者可以查看内容、成员和远程光标，但不能编辑
- 支持标题、列表、引用、代码块、表格、链接、任务列表、远程光标与历史回放
- 断网可继续编辑，恢复网络后自动合并；页面壳首次加载后可离线打开
- 编辑页侧栏「云备份」可配置你自己的 WebDAV：浏览器直传备份（可选可读 JSON 副本），恢复按 CRDT 合并、不覆盖本地内容；地址与用户名/密码令牌只保存在本机浏览器，WebDAV 需开启 CORS
- 大厅「新建房间或应用」新增「电子表格」卡片：表格房间是独立房间类型（`kind='sheet'`），与文档房间共享短码、口令、观察者、邀请、P2P/服务器模式、离线缓存与服务端落盘；进入后为可多人协作的单元格网格，支持多工作表、单元格编辑、增删行列/工作表与只读观察者。新建时自动带一个默认工作表 Sheet1（默认 200 行 × 26 列）；工作簿上限 20 个工作表、每表 2000 行 × 100 列、非空单元格 20000、单格 32767 字符
- 电子表格房间右侧「导入 / 导出」面板（与文档页面位置一致）可导入/导出 Excel：仅支持 `.xlsx`（文件 ≤ 5 MB、解压总量 ≤ 20 MB、条目 ≤ 500，并对高压缩比做 ZIP 预检防 zip bomb；不支持旧版 `.xls` 与 `.xlsm` 宏工作簿，会提示另存为 `.xlsx`）。工作簿为空时导入替换默认空表，已有非空数据时追加工作表；只读取单元格文本/数字/布尔与日期值，不执行公式/宏，公式只保留导入时得到的结果值，本版本不计算公式。导出生成真正的 `.xlsx`（复用 shared/xlsx 零依赖 OOXML 构建，文本按文本写入防公式注入，数字/布尔为原生单元格），只读观察者也可导出。导入与导出都在浏览器本地完成，不上传文件，详见 [docs/excel-export.md](./docs/excel-export.md)
- 房间列表与管理后台显示「表格」类型标签；邀请链接带 `type=sheet`。短码入房时，服务器模式以服务端房间类型为准；P2P 手动输入短码默认文档，邀请链接或新建时带类型
- 文档编辑页侧栏「导入 / 导出」支持 Word 文档：可导出真正的 `.docx`（标题、段落、粗/斜/下划线/删除线、行内代码、链接、有序/无序列表、任务项 ☐/☑、引用、代码块、表格、分隔线；外链图片不抓取，降级为文字/链接提示；只读观察者可用，导出只读快照，不写入文档也不产生协同更新）；也可导入 `.docx`（≤ 5 MB、ZIP 预检；插入光标处/替换选区，可一次撤销；支持标题 1–6、段落、常见文字格式、行内代码、链接（仅 http/https/mailto）、有序/无序及嵌套列表、引用、代码块、表格与分隔线；内嵌图片不保留，保留替代文字并提示数量）。旧版 `.doc`（OLE 二进制格式）不支持，会提示在 Word/WPS 中另存为 `.docx` 后再导入。仍保留 Markdown/HTML/PDF 导出与 Markdown 导入
- 大厅「新建房间」保留原文档模板，并新增「收集表」「选课系统」「电子表格」应用卡片：收集表跳转 `/collect?new=1&title=…` 预填标题；选课系统创建成功后把凭证保存在本机并进入独立管理后台 `/enroll/admin?system=<短码>`；电子表格创建后直接进入表格工作区（`kind='sheet'`）
- 收集表默认只有创建者能看到全部内容、分片清单与汇总；填写者在 `/collect?form=<短码>` 只拿到必要表头并通过表单提交，看不到他人内容或汇总。创建者凭证仅在创建时返回一次并保存在本机 `localStorage`，服务端只保存 SHA-256 摘要；换浏览器或清除浏览器数据后无法恢复管理视图。默认模板含姓名、人数、参与方式、到场时间四列；创建者视图保留虚拟表格、按需分片（主片 3000 行、追加片 500 行）、墓碑删除与服务端跨片汇总，且只支持服务器协同模式；填写者提交依赖服务端 `/api/forms`
- 选课系统支持多个独立短码。管理后台 `/enroll/admin?system=<短码>` 仅创建者可见，可添加/编辑/移除课程（有学生选课的课程不可移除）、查看完整名单并删除整个选课系统（删除后课程、名单、名额状态与身份 token 全部失效）；`/enroll/admin` 列表页支持对“我创建的选课系统”逐个删除或全选批量删除（二次确认，服务端已不存在的 404 记录视为已删除并清理本机记录，失败项保留）；新建系统默认处于「未开始」，学生可先查看可选课程但不能选课/退课；管理后台可手动开始或设置定时开始时间（到点自动开放并经 `/enroll-ws` 广播），也可关闭选课（未开始或进行中均可关闭，关闭后不可重新开始）。学生端 `/enroll?system=<短码>` 只显示课程容量、已选/剩余名额与自己的选课状态，不展示他人学号；结束后学生端仍保留课程列表与「个人选课结果」（完成身份识别后可查看已选课程与座位），但不能继续选课/退课。名额由服务端按系统串行裁决，同一学生重复提交只计一次；`/enroll-ws?system=<短码>` 只广播脱敏公开快照并按系统隔离，写操作走 HTTP，页面先乐观占位，判满或网络失败时自动回滚
- 选课管理后台可可视化配置学生标识校验规则：常用预设、正则输入与实时语法/安全性校验、示例学号实时匹配测试、学生端提示文字、保存与恢复默认；规则按整串匹配（最长 120 字符），变更即时广播到学生端，已有名单不受影响且旧学生仍可退课，之后的新识别/新选课按新规则校验（详见 [docs/decisions.md](./docs/decisions.md) ADR-017）
- 收集表与选课结果可导出真正的 Excel `.xlsx` 工作簿（零第三方依赖，多工作表、加粗表头、冻结首行、数值单元格）：选课导出含系统信息、课程汇总与完整名单；收集表导出含填写数据（排除已删除行）、统计汇总与选项统计。创建者后台/工作区提供「导出 Excel」按钮，导出接口仅创建者凭证可访问，实现细节见 [docs/excel-export.md](./docs/excel-export.md)
- 本地 MCP 服务（`packages/mcp`，`npm run mcp` / `./start-mcp.sh` / `start-mcp.cmd`）：通过 stdio 暴露房间、收集表、选课系统、学生标识规则配置与 Excel 导出工具，兼容本地 Claude Code 等 MCP 客户端；启动脚本 stdout 只输出 JSON-RPC 协议消息，错误/诊断仅写 stderr 且不自动安装依赖；协议零第三方依赖，管理令牌只读环境变量、创建者凭证支持工具参数或本机映射文件；配置方法见 [docs/mcp.md](./docs/mcp.md)
- 身份识别接口已预留：`POST /api/enroll/systems/:id/identify` 调用可注入的 `EnrollIdentityVerifier`（默认 `LocalPlaceholderIdentityVerifier` 只校验学号格式，结果标记 `provisional:true`），返回仅存服务端内存、2 小时有效的 `identityToken`；选课/退课及带身份的公开状态查询通过身份 token 解析学号，不信任客户端自报学号。服务重启或 token 过期后需重新识别，后续可将 verifier 替换为统一认证/SSO
- 收集表与选课数据分别原子写入 `forms.json` / `enroll.json`（v2 均保存创建者凭证摘要；选课 v2 同时保存生命周期 `phase`/`startAt`/`startedAt`/`closedAt`，旧版 v2 缺少这些字段时按「进行中」兼容加载）；旧版 v1 无凭证数据迁移为默认隐藏、不可管理的存档（仅服务端后台可识别并清理）。选课名额与收集表元数据均为单实例权威，多实例部署不共享名额
- 服务端后台 `/admin`（管理令牌）除文档房间外还列出收集表与选课系统，显示标题/短码/字段数/分片数或课程数/已选人数/磁盘占用等摘要并可删除：删除收集表会断开分片连接、清理全部分片 `.ydoc` 与填写数据；删除选课系统会清理课程、名单、nonce 与内存身份 token，并断开 `/enroll-ws` 订阅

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
| `npm run mcp` | 以 stdio 启动本地 MCP 服务（通常由 MCP 客户端配置调用） |
| `start-mcp.sh` / `start-mcp.cmd` | 本地 MCP 一键启动脚本（任意工作目录可用；stdout 仅 JSON-RPC，错误只写 stderr，不自动安装/构建） |

数据默认在 `packages/server/data/`：`rooms.json`（v2，含房间类型 `kind`，旧 v1 无 `kind` 按文档房间兼容加载）保存房间登记，`<短码>.ydoc` 保存正文或电子表格数据，
`forms.json`（v2）保存收集表列定义、分片数与创建者凭证摘要（旧 v1 无凭证数据加载为隐藏存档），
`collect-<收集表短码>-shard-<n>.ydoc` 保存收集表分片数据，
`enroll.json`（v2）保存多系统课程/名单/版本、创建者凭证摘要与按系统隔离的幂等 nonce（旧 v1 迁移到隐藏短码 `ARCH24`）；
身份 `identityToken` 只存在内存，不落盘。
重启会恢复登记、正文与业务状态，在线人数从零统计；备份时先停服，再复制整个目录。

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
| 大厅「加入房间」输入收集表/选课系统短码 | 统一入房入口按服务端解析结果跳转 | 正常：自动进入对应页面；选课系统本机有创建者凭证时进入管理后台，否则进入学生端。P2P 模式没有服务端应用记录，需用完整服务或「新建房间」入口 |
| 后台删除收集表/选课系统后无法恢复 | `/admin` 的删除是彻底删除：收集表同时清理全部填写数据与分片文档，选课系统清理课程、名单与名额状态 | 操作前确认短码与标题；需要保留请先备份 `data/` 目录 |
| `/collect` 无法创建或打开收集表 | 确认当前后端提供 HTTP 元数据接口 `/api/forms`；只有信令的 P2P 模式无法创建/查询收集表，请改用完整服务 |
| 清除浏览器数据后看不到自己创建的收集表或选课管理后台 | 创建者凭证只保存在本机 `localStorage`，服务端只存摘要、不提供找回 | 无法恢复管理视图；可在新浏览器重新创建，或以填写者/学生端访问 |
| 选课提示“请先完成身份识别”或 401 | `identityToken` 只在服务端内存且 2 小时有效，服务重启或过期后失效 | 在学生端重新验证身份；课程、名单不会因重启丢失 |
| 旧版收集表/选课数据无法管理或公开访问 | v1 无 `ownerHash` 的数据迁移为隐藏存档 | 旧数据默认不可见，请创建新的收集表/选课系统；确有残留时可由管理员在 `/admin` 中识别并删除 |
| `/enroll` 显示“实时推送重连中” | 确认代理/防火墙未拦截 `/enroll-ws?system=<短码>` WebSocket；HTTP 刷新仍可读取权威名额 |
| 大表加载下一分片失败 | 确认 `/api/forms/:id/shards` 可达；刷新后重试，客户端会按 `shardCount` 重新拉取分片清单 |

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
  shared/   协作抽象层、类型、协议工具、零依赖 XLSX 生成器
  server/   TLS 单端口服务、Hocuspocus、信令、房间注册表、UDP 发现、业务 API 与 Excel 导出
  client/   React + Vite + TipTap
  mcp/      本地 stdio MCP 服务（零第三方依赖）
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
| [docs/excel-export.md](./docs/excel-export.md) | Excel `.xlsx` 导出实现、工作簿结构与电子表格导入/导出边界 |
| [docs/third-party.md](./docs/third-party.md) | 第三方组件、版本、许可证与再分发说明 |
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
