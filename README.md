# coLANwrite

局域网 P2P 多人在线协作文档编辑器。不依赖公网、不托管用户数据。

基于 Yjs（CRDT）+ TipTap（ProseMirror），支持两种部署形态：

| | 方案 A：P2P 小规模 | 方案 B：单机服务端大规模 |
|---|---|---|
| 传输 | WebRTC 直连（全连接网格） | WebSocket 经服务器中转（星型） |
| 服务器 | 只做信令介绍，**可退场** | 页面 + 协同 + 信令 + API，全程在线 |
| 实测人数 | 2–14 人 | 20–500 人 |
| 配额业务 | 不支持 | 支持（服务端权威裁决） |

完整技术设计见 [project.md](./project.md)。

**协作开发请看 [CONTRIBUTING.md](./CONTRIBUTING.md)**（分支模型、三线分工、合并流程）。
**AI 助手请先读 [project.llm.md](./project.llm.md)**（动手前必读的硬约束）。

## 快速开始

```bash
# 1. 安装依赖（Node >= 22）
npm install

# 2. 生成证书（SAN 自动覆盖本机所有 IPv4）
npm run cert

# 3. 导入系统信任库（否则 Service Worker 无法注册）
#    Windows：
certutil -user -addstore Root "packages/server/certs/cert.pem"

# 4. 构建前端
npm run build:client

# 5. 选择一种方案启动
npm run dev:p2p     # 方案 A：只起信令 + 静态页
npm run dev:full    # 方案 B：单端口承载 页面 + /collab + /signaling + /api
```

启动后终端会打印所有可用地址，浏览器打开即为完整界面。站内另有图文使用指南：打开 `/guide`，或在首页点击「查看使用指南」。

### 更新后打不开，或能进入编辑器但一直离线

1. 先保留未同步的文字，别清空站点数据。在服务端终端按 Ctrl+C 停止旧实例。Windows 双击 `start.cmd`，它会检查依赖并重建前端，端口被占用时不会强行结束其他进程。也可在仓库根目录依次执行 `npm ci`、`npm run build:client`、`npm run dev:full`。仅开前端开发服务器无法提供协作服务。
2. 主机先打开 `https://localhost:8443/api/health`。再由其他设备打开 `https://<主机当前的 Wi-Fi 地址>:8443/api/health`。若本机成功而其他设备超时，请核对地址、端口、主机入站规则及无线网络是否允许设备互访。自定义端口请换成终端输出的端口。
3. 返回 `{"ok":true,...}` 表示 HTTP 接口可达。用主机输出的局域网 HTTPS 入口打开大厅，选择服务器模式，输入同一个短码。若提示证书异常，先核实证书覆盖该地址，使用主机提供的可信公钥证书，勿共享私钥。
4. 域名页面与协作服务可能在不同机器上。检查「服务端」是否指向当前主机，浏览器是否允许该站点访问本地网络。若接口正常而仍未同步，在开发者工具的网络面板检查 `/collab` 的 WebSocket 连接，并确认主机运行的是完整服务。浏览器可从缓存加载编辑器，尚未同步的内容只有本机可见。

### 邀请同学加入

1. 运行 `npm run dev:full`。在同一局域网的设备上扫描终端里的大厅二维码，或打开对应地址。多网卡电脑请选择双方都能访问的地址。连接设备需要信任对应的 HTTPS 证书。
2. 建房后点击顶部「邀请」，扫码或复制链接进入指定房间。邀请保留协作模式和服务器地址。口令请单独告知对方，刷新后需要重新填写。
3. 另一台装有项目的电脑也可以运行 `npm run discover`，等待 7 秒接收 UDP 通告。命令显示大厅和至多 10 个房间的预览，完整列表见大厅。收不到通告时可扫码或打开服务地址后输入短码。启动服务前设置 `COLANWRITE_DISCOVERY=0` 可关闭通告。

### 以观察者身份加入

在大厅勾选「以观察者身份加入」，或打开含 `observe=1` 的房间链接。编辑者可在「邀请」中勾选「邀请对方以观察者身份加入」，复制链接和二维码会一起更新。观察者可以查看内容、协作者和远程光标。刷新、重新填写口令和切换模式时保留身份，离开房间后清除。

服务器模式对观察者连接拒绝写入。P2P 模式由客户端禁用编辑。观察者身份由加入者选择，知道短码和口令的人仍可通过普通入口重新加入编辑。

### 表格、链接与任务列表

工具栏点击「表格」可插入带表头的 3×3 表格。光标进入表格后，可增删行列、切换表头、删除表格。拖选多个单元格后可合并，选中合并后的格子可拆分。表格较宽时在内容区横向滚动。

选中文字后点击「链接」，可设置或修改 HTTP、HTTPS 及 mailto 地址。未选中文字时会插入网址，已有链接可在同一弹窗移除。编辑时点击链接保持选区，避免跳出文档。

点击「☑」切换为任务列表，勾选会同步给其他协作者。Tab 和 Shift+Tab 调整任务层级，也可使用工具栏的缩进按钮。观察者及历史回放状态下，工具栏和任务勾选均禁用。

参与者使用这批新增结构前，请一起更新依赖、重新构建并刷新页面。旧页面的编辑器结构不包含表格和任务项。

```bash
npm run test:editor
```

该回归需要先构建前端并信任本机 localhost 开发证书，使用两个独立浏览器进程和临时数据目录。

### 退出与重启

正常停服请在服务端按 Ctrl+C。切换到 P2P 演示前，等双方都显示「已同步」再停服。已建立的连接可继续协作，新设备需要等信令服务回来才能加入。

完整服务默认把登记信息写入 `packages/server/data/rooms.json`，正文保存在同目录的 `.ydoc` 文件中。重启可恢复短码、标题、口令摘要、房主凭证摘要和关闭状态，在线人数从零开始统计。容量达到上限时仍会回收长时间空闲的房间。旧版单独留下的正文文件不会被自动开放为公开房。备份时请在停服后保留整个目录。环境变量 `COLANWRITE_DATA_DIR` 可指定独立目录，请勿让多个实例共写。

Windows 上注册表被短暂占用时，保存会有限重试原子替换步骤。持续失败时仍保留旧文件并回滚修改，终端显示系统错误码；不要将返回失败的操作视为已保存。读取注册表遇到权限或 I/O 错误会停止初始化，只有文件确实不存在才创建空注册表。

```bash
npm run stop        # 停止占用 8443 的服务（清掉残留进程）
PORT=8447 npm run stop        # 清指定端口
PORT=8443,8447 npm run stop   # 一次清多个
PORT=8444 npm run dev:full   # 换端口启动
```

前端独立开发（热更新）：

```bash
npm run dev:client  # Vite 开发服务器，API、协同和信令转发到本机 8443
```

## 两种方案的区别

**方案 A（`dev:p2p`）** 只启动信令服务。浏览器之间通过 WebRTC 直连，数据不经过服务器。
服务器关闭后，**已建立连接继续工作**；新节点无法再加入。

**方案 B（`dev:full`）** 启动完整服务，页面、协同 WebSocket、信令、房间 API 共用一个端口。
服务器保存协作文档和房间登记信息，管理在线状态与口令校验。

## 部署形态

同一份静态产物支持三种部署，靠后端地址解析切换（`?server=` 参数或界面设置）：

| 形态 | 页面位置 | 服务端位置 | 命令 |
| --- | --- | --- | --- |
| 同源（默认） | 服务端自己 | 同一台机器 | `npm run dev:full` 后访问 `https://<IP>:8443/` |
| 静态站 + 本地服务 | Cloudflare Pages 等 | 局域网某台机器 | 页面地址加 `?server=<局域网IP>:8443` |
| 静态站 + 云服务端 | Cloudflare Pages 等 | 公网服务器 | 页面地址加 `?server=你的域名` |

**为什么需要这个**：前端托管在 Cloudflare 时，`location.host` 指向 Cloudflare，
直接推导 WebSocket 地址会连错机器。

**两条实测出来的硬约束**：

1. **HTTPS 页面只能连 HTTPS 后端**。浏览器禁止 HTTPS 页面发起 `ws://` 连接，
   填 http 地址会被静默拦截。
2. **本地自签名证书仍需用户手动信任一次**，静态站的真证书只管页面本身。

界面上「服务端」面板可查看当前地址与来源，也可直接修改并保存。

## 部署到公网（可选）

前端可托管到 Cloudflare Pages，协同服务跑在自己的服务器上。

| 部分 | 文档 |
| --- | --- |
| 前端（Cloudflare Pages） | [docs/deploy-cloudflare.md](./docs/deploy-cloudflare.md) |
| 后端（云服务器） | [docs/deploy-server.md](./docs/deploy-server.md) |
| **纯 P2P 信令后端（橙云）** | [docs/deploy-p2p-relay.md](./docs/deploy-p2p-relay.md) |
| 反向代理与防护 | [docs/deploy-nginx.md](./docs/deploy-nginx.md) |
| 部署现状与验证结果 | [docs/deploy-status.md](./docs/deploy-status.md) |
| 配置速查 | [docs/cloudflare-config.md](./docs/cloudflare-config.md) |

**云服务器部署的关键一步**：公网 IP 不在网卡上，证书必须显式指定：

```bash
PUBLIC_HOST=<公网IP> npm run cert
```

部署前先评估流量成本，见 [deploy-server.md 第二节](./docs/deploy-server.md)。

配置速查（命令、路径、环境变量）见 [docs/cloudflare-config.md](./docs/cloudflare-config.md)。

关键构建参数（Cloudflare 里填）：

| 字段 | 值 |
| --- | --- |
| Build command | `npm run build:client` |
| Output directory | `packages/client/dist` |
| Root directory | **留空**（必须是仓库根，否则找不到 workspace 依赖） |

## 一键启停（Windows）

双击即可，无需记命令：

| 脚本 | 作用 |
| --- | --- |
| `start.cmd` | 自动检查依赖/证书/构建，然后启动完整服务 |
| `start.cmd p2p` | 以方案 A（P2P，仅信令）启动 |
| `stop.cmd` | 停止服务并清理端口 |
| `rebuild.cmd` | 重新构建前端（改过代码后用） |

## 连接远程仓库

本地仓库已初始化并提交。要推到 GitHub / Gitee：

```bash
# 先在托管平台创建一个空仓库，然后：
scripts\init-remote.cmd https://github.com/USER/REPO.git

# Linux / macOS
./scripts/init-remote.sh git@github.com:USER/REPO.git
```

## 并行开发

项目切成三条可并行的工作流：

| 线 | 职责 | 计划文档 |
| --- | --- | --- |
| A | 协同核心与编辑器 | [stream-a-core.md](./docs/plan/stream-a-core.md) |
| B | 传输与服务端 | [stream-b-transport.md](./docs/plan/stream-b-transport.md) |
| C | 产品与业务 | [stream-c-product.md](./docs/plan/stream-c-product.md) |

分支模型、合并流程、进度同步机制见 **[CONTRIBUTING.md](./CONTRIBUTING.md)**。
未来功能候选（编辑器扩展、文档能力、协作专有功能）见
**[docs/plan/editor-features.md](./docs/plan/editor-features.md)**。

## 常见启动问题

| 报错 | 原因 | 解决 |
|---|---|---|
| `EADDRINUSE: address already in use 0.0.0.0:8443` | 上一次的进程还在（终端被关掉或忘按 Ctrl+C） | `npm run stop`，或 `PORT=8444 npm run dev:full` |
| `未找到证书。请先运行: npm run cert` | 首次使用，或换网络后 IP 变了 | `npm run cert` |
| 打开页面显示证书警告 | 自签名证书未被系统信任 | 见下方"导入证书"；或点"高级 → 继续前往"（功能不受影响，只是地址栏显示不安全） |
| 页面 404 或空白 | 前端未构建 | `npm run build:client` |
| P2P 一直显示"同步中" | 旧版本 bug（已修复）；或对端尚未进入同一房间 | 确认双方短码一致，等待 5 秒 |
| 手机与电脑 P2P 不同步，但都显示在线 | WebRTC mDNS 混淆，见下方专节 | `npm run open:p2p`，或改用服务器模式 |
| 方案 A 下 ws 模式显示"已离线" | 方案 A 只启动信令，没有协同服务 | 这是正确行为：方案 A 请用 P2P 模式，或改用 `npm run dev:full` |

启动脚本已内置自检：端口占用、缺证书、缺构建产物都会给出具体命令，而不是抛堆栈。

### 跨设备 P2P 连不上（重要）

**症状**：手机和电脑都能进房间、都显示在线人数，但内容不同步。

**原因**：Chrome/Edge 出于隐私保护，会把 WebRTC 的本地 IP 替换成随机 `.local` 主机名（mDNS 混淆）。同机测试能通（本机可解析），跨设备经常失败（对方解析不了）。

**确认方法**：手机打开 `https://<你的IP>:8443/status`，页面会自动开始检测，可点「重新检测」。如果候选地址是 `xxxx.local` 而不是 `192.168.x.x`，就是这个问题。

**解决办法**（任选其一）：

```bash
# 方法一：用脚本启动带正确参数的浏览器（推荐，仅影响本次会话）
npm run open:p2p
```

方法二：手动给浏览器加参数启动

```
msedge.exe --disable-features=WebRtcHideLocalIpsWithMdns
```

方法三：改用**服务器模式**。它经服务器中转，不受 mDNS 影响，多设备场景本来就推荐这个。

> 注意：手机浏览器通常无法加启动参数。跨设备演示 P2P 时，请让**电脑端**用上述方式启动，手机端正常访问即可（只要有一端能提供真实 IP 候选）。

### 导入证书

不导入也能用（点过警告页即可），但每次重启浏览器都要重新点一次，且地址栏显示"不安全"。
导入一次即可长期免警告：

```bash
# Windows（当前用户，无需管理员）
certutil -user -addstore Root "packages/server/certs/cert.pem"

# macOS
sudo security add-trusted-cert -d -r trustRoot   -k /Library/Keychains/System.keychain packages/server/certs/cert.pem
```

导入后重启浏览器生效。

## 安全提示

**公网部署务必做两件事**：

1. **给房间设口令**——不设则任何人知道短码就能读写你的文档
2. **前面套 Nginx 限流**——否则连接数和请求速率都没有上限
3. **限制管理面板只允许内网访问**——`/admin` 可关闭任意房间

审计结论与已知限制见 [docs/security-audit.md](./docs/security-audit.md)。

详见 [docs/deploy-nginx.md](./docs/deploy-nginx.md)。

## 关键约束（务必先读）

1. **必须用 HTTPS。** `crypto.subtle`、Service Worker、剪贴板在普通 HTTP 局域网地址下不存在。
2. **证书必须被系统信任。** 自签名证书未导入时，Service Worker 注册会失败。
3. **HTTPS 页面不能连 `ws://`。** 必须用 `wss://`（仅 `ws://localhost` 例外）。
4. **P2P 测试必须用独立浏览器进程。** 同浏览器的多个标签页会走 BroadcastChannel，绕开 WebRTC，产生"假成功"。
5. **退场演示必须等"已同步"。** 在握手阶段关闭信令会中断同步。
6. **服务端重启后不要依赖自动重连。** 调用 `provider.reconnect()`（销毁重建）。
7. **Node 测试脚本要显式信任自签名证书**（`rejectUnauthorized: false`），否则 `ws` 库会连接失败。

细节与实测数据见 [project.md](./project.md) 第 5 章。

## 项目结构

```
packages/
  shared/     协作抽象层（createProvider）、类型、协议工具——三人共用的契约
  server/     TLS 单端口服务、Hocuspocus 挂载、wss 信令、房间注册表、UDP 发现
  client/     前端（React + Vite + TipTap）
scripts/
  gen-cert.ts    生成 SAN 证书
  serve-p2p.ts   方案 A 启动器
  serve-full.ts  方案 B 启动器
```

## 界面功能

- 首页：设置显示名、输入短码加入、新建房间、查看活跃房间列表
- 编辑器：加粗/斜体/标题/列表/引用/代码块/分隔线，协作撤销重做
- 实时协同：远程光标带名字标签、在线人员列表
- 状态指示：连接状态与"已同步"分离显示，断网即时变为"重连中"并给出手动重连
- 模式切换：服务器模式 / P2P 直连，切换时本地内容不丢
- 流量面板：单次编辑字节数与累计量，同时显示 IndexedDB 缓存状态

## 开发

```bash
npm test            # 单元测试与服务端集成测试
npm run typecheck   # 类型检查
npm run build:client  # 构建前端到 packages/client/dist
npm run test:rooms  # 构建后可选，使用两个独立浏览器进程做本机联调
```

`test:rooms` 默认使用 Edge，可设置 `BROWSER_PATH` 指向本机 Chromium 系浏览器。请先确保浏览器信任 localhost 开发证书。测试用临时端口和独立数据目录，不启动 UDP 通告。测试会故意输入一次错误口令，也会模拟断线后的重新认证，服务端出现对应的拒绝日志属于预期行为。

## 当前未实现

- WebDAV 备份（F9）
- 在线收集表（F14）、选课配额裁决（F15）
- 从版本历史恢复正文（已有回放预览）

## 离线能力（PWA）

已接入 `vite-plugin-pwa`。首次访问后页面壳被缓存，**服务器关闭后刷新页面仍能打开**，
本地内容从 IndexedDB 恢复。

前提条件（缺一不可）：

1. HTTPS（`window.isSecureContext` 为真）
2. 证书被浏览器信任（自签名证书需先导入信任库，否则 SW 注册抛 SecurityError）

侧边栏「离线能力」面板会显示当前状态，不必靠猜。

> 注意：API 与 WebSocket 不会被缓存，避免显示过期的房间列表；只有页面壳走缓存。

## 已知边界

- 浏览器没有 UDP/mDNS API，"打开页面自动发现同网段用户"不可行；改为服务端 UDP 通告 + 扫码/房间列表。
- 名额/唯一性等业务约束不能交给 CRDT：并发合并会静默破坏容量限制，必须由服务端裁决。
- P2P 建连成本随人数增长；20 人时写入延迟约 885ms，此时应切到方案 B。

## 许可证

[MIT](./LICENSE) © coLANwrite contributors

可自由使用、修改、再分发，包括商业用途；再分发时请保留版权与许可声明。

### 日志

服务端日志默认写 stdout，错误写 stderr，交给 systemd/journald 或重定向文件即可。

```bash
LOG_LEVEL=debug npm run dev:full      # error | warn | info | debug（默认 info）
LOG_FORMAT=json npm run dev:full      # text | json（默认 text）
```

- `app.audit`：建房、关房、改名、删除（含操作者 admin/owner）
- `app.auth`：鉴权通过、口令错误、房间关闭/不存在、限流封禁
- `app.api` / `app.http`：管理令牌失败、创建者凭证失败、非法请求、静态资源异常
- 日志不会记录口令、令牌、正文或请求体内容

公网部署仍建议保留 Nginx access log；应用层日志未做文件轮转，建议交给 journald 或外部日志系统。

### 自定义管理令牌

`/admin` 的管理令牌默认随机生成并打印在启动日志里。长期使用时可以固定下来：

```bash
ADMIN_TOKEN=my-long-admin-token npm run dev:full
npm run dev:full -- --admin-token=my-long-admin-token
```

Windows 双击 `start.cmd` 时会提示输入管理令牌；直接回车则自动生成。
令牌至少 8 个字符，过短会退回随机令牌并打印警告。不要把令牌提交到仓库。
