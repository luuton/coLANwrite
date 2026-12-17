# 故障排查

## 先看这三个地方

1. 浏览器打开 `/status` 连接诊断，自动检测环境、API、协同、信令与 ICE 候选
2. 主机打开 `https://localhost:8443/api/health`，应返回 `{"ok":true,...}`
3. 服务端终端或日志文件，按 `app.auth` / `app.api` / `app.http` 查看原因

## 更新后打不开，或能进编辑器但一直离线

1. 先保留未同步的文字，不要清空站点数据。停止旧实例（Ctrl+C，或 Windows 双击 `start.cmd`）。
2. 依次执行 `npm ci`、`npm run build:client`、`npm run dev:full`。仅开前端开发服务器无法提供协作服务。
3. 主机先访问 `/api/health`；其他设备再访问 `https://<主机局域网IP>:8443/api/health`。
   本机通、其他设备超时需要检查地址、端口、防火墙与 Wi-Fi 是否允许设备互访。
4. 接口可达但仍不同步：检查「服务端」是否指向当前主机，开发者工具里 `/collab` 的 WebSocket 是否连通。
   浏览器可以从缓存加载编辑器，未同步的内容只有本机可见。

## 常见启动错误

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| 首次双击提示 `npm.cmd` 不存在 | Node/npm 未在 PATH，或 npm 只有 shim | 安装 Node.js 22 LTS 后重开窗口；`where npm` 应能找到 |
| `EADDRINUSE ... 8443` | 旧进程未退出 | `npm run stop`，或 `PORT=8444 npm run dev:full` |
| `未找到证书` | 首次运行且证书目录不可写，自动生成失败 | 确认 `packages/server/certs/` 可写后运行 `npm run cert` |
| 校园网每次启动 IP 不同 | DHCP 重新分配地址 | 无需操作：启动及运行期间自动用同一本地 CA 重签证书；首次信任 `ca.pem` 即可 |
| 页面 404 / 空白 | 前端未构建 | `npm run build:client` |
| 证书警告 | 本地 CA 未被信任 | 导入 `ca.pem`，见下节 |
| 方案 A 下服务器模式显示已离线 | 方案 A 只有信令，没有协同服务 | 用 P2P 模式，或改用 `dev:full` |
| P2P 一直同步中 | 对端未进入同一房间，或被 mDNS 混淆 | 确认短码一致；见下节 |

## 双击脚本提示 npm.cmd 或 npm 不存在

`rebuild.cmd` 以前硬编码 `call npm.cmd`。如果 npm 是 Volta 等提供的 `npm.exe` shim，
或者 Node 不在双击窗口的 PATH 中（nvm/fnm、安装后未重启 Explorer），就会报这个错。

当前脚本已经改为：

- 用 `call npm`，由 PATHEXT 自动选择 `.cmd` / `.exe`
- 启动前执行 `ensure-node.cmd`，自动补常见 Node 安装目录
- 新电脑没有 Node 时，会询问是否下载**便携版 Node 22 LTS** 到 `%LOCALAPPDATA%\coLANwrite
ode`，无需管理员权限（约 30 MB 下载）
- 拒绝下载或下载失败时，明确提示手动安装
- 区分「缺 Node」与「缺 npm」，给出具体处理建议

新电脑推荐流程：

1. 双击 `start.cmd`
2. 出现下载提示时选择 `Y`
3. 安装完成后会自动继续安装依赖、生成证书、构建前端
4. 如果网络无法访问 nodejs.org，可手动安装 Node.js 22 LTS 后重开窗口

仍失败时：

1. 安装 Node.js 22 LTS（自带 npm），关闭并重新打开资源管理器或重启
2. 在 cmd 中执行 `where node` 和 `where npm`，两者都应返回路径
3. nvm-windows：先 `nvm use 22`，确认 `%NVM_SYMLINK%` 指向当前版本
4. 只在 Git Bash 中安装的 Node 对 cmd 不可见；请安装 Windows 版 Node，或在 Git Bash 里用 `./start.sh`

## 跨设备 P2P 连不上

症状：手机和电脑都能进房间、都显示在线人数，但内容不同步。

原因：Chrome/Edge 把 WebRTC 本地 IP 替换成随机 `.local` 主机名（mDNS 混淆）。
同机测试可解析，跨设备经常失败。

确认：打开 `/status`，如果候选地址是 `xxxx.local` 而不是 `192.168.x.x`，就是这个问题。

解决（任选其一）：

```bash
npm run open:p2p    # 用带正确参数的浏览器启动，仅影响本次会话
```

或手动启动浏览器：

```text
msedge.exe --disable-features=WebRtcHideLocalIpsWithMdns
```

或改用服务器模式（推荐跨设备使用）。

手机浏览器通常不能加启动参数。跨设备演示时让电脑端带参数启动，手机正常访问即可。

## 导入证书

不导入也能用（手动点过警告页），但每次重启浏览器都会再提示，且无法注册 Service Worker。

首次运行服务会自动生成**本地 CA** `ca.pem` 和由它签发的服务器证书 `cert.pem`。
只需信任 `ca.pem` 一次：

```bash
# Windows（当前用户，无需管理员）
certutil -user -addstore Root "packages/server/certs/ca.pem"

# macOS
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain packages/server/certs/ca.pem

# Debian / Ubuntu
sudo cp packages/server/certs/ca.pem /usr/local/share/ca-certificates/colanwrite-ca.crt
sudo update-ca-certificates

# Fedora
sudo trust anchor --store packages/server/certs/ca.pem

# Linux 上的 Chrome / Chromium（使用 NSS 数据库）
certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n "coLANwrite Local CA" \
  -i packages/server/certs/ca.pem
```

之后换网络/IP（校园网 DHCP、休眠唤醒、切换 Wi-Fi）时，服务会用同一张 CA 在 15 秒内自动重签
`cert.pem` 并热替换 TLS 上下文，`ca.pem` 不变，因此**不需要重新导入或运行 `npm run cert`**。
启动时也会检测当前用户的信任库：如果 `ca.pem` 尚未导入，会提示对应平台的导入命令。

- 旧版本导入过 `cert.pem` 的，请改为导入 `ca.pem`（旧的 `cert.pem` 已升级为由本地 CA 签发）。
  确认无误后可删除旧的自签名信任记录：
  - Windows：`certutil -user -delstore Root "colanwrite.local"`（或按旧证书 SHA-1 指纹删除）
  - macOS：在「钥匙串访问」中搜索 `colanwrite.local` 并删除
- 补签失败或目录只读时，可手动执行 `npm run cert`（保留 CA）或 `npm run cert -- --reset-ca`
  （重置 CA，所有设备需重新导入）。手动 `npm run cert` 会强制重签并覆盖 `cert.pem`，
  外部证书（Let's Encrypt 等）部署不要执行。
- `start.cmd` / `start.sh` 只在 `cert.pem` 或 `key.pem` 缺失时生成证书，不会覆盖外部证书
  （如挂载的 Let's Encrypt）；外部证书由部署方自行轮换。
- 证书文件在 `packages/server/certs/`（便携版在根目录 `certs/`，可用 `COLANWRITE_CERT_DIR`
  覆盖），`ca-key.pem` 与 `key.pem` 私钥不要外发。

## 跨源后端不弹证书提示

现象：静态站页面填入后端地址后一直连不上，控制台出现证书错误，但页面上看不到可点击的
「继续访问」证书页面。

原因：`fetch` 与 WebSocket 不会显示证书警告，只有顶层导航才会。

处理顺序：

1. 打开「服务端」设置，点「打开服务器地址（检查证书）」；
2. 在新窗口的证书提示页选择继续访问；
3. 回到原页面保存并刷新，再看 `/status`；
4. 若仍失败，说明浏览器拒绝后台请求，需要给后端配受信任证书：
   - Cloudflare Origin CA 必须开启橙云代理，SSL 模式设为 Full (strict)；
   - DNS only（灰云）直连 Origin CA 会显示不受信任；
   - 或改用 Let's Encrypt 等公共证书。

顶层访问一次只在部分浏览器、当前会话内有效，不能替代受信任证书。

更稳妥的做法是给后端签发 Let's Encrypt 证书，并让该子域保持 **DNS only（灰云）**。
实测橙色云代理到大陆源站可能返回 Cloudflare 525；灰云 + 公共证书可以正常通过严格 TLS。

## 云备份（WebDAV）失败

云备份在编辑页侧栏「云备份」设置，由浏览器直接请求你填写的 WebDAV，不经过 coLANwrite 服务端；
地址、用户名、密码/令牌只保存在本机浏览器的 `localStorage`。可在「设置」里清除配置。

| 提示 | 常见原因与处理 |
| --- | --- |
| HTTP 401 / 403 | 用户名、密码或应用令牌不对，或账号没有目标目录的读写权限 |
| HTTP 404 | 恢复时文件不存在（先备份），或地址/目标路径错误 |
| HTTP 409 | 目标路径的父目录不存在。默认路径在 WebDAV 根目录；要写到子目录请先在 WebDAV 中创建目录 |
| HTTP 405 | 填写的地址不是支持 PUT/GET 的 WebDAV 目录 |
| 网络失败（提示 CORS） | 浏览器无法区分网络不通与 CORS 拦截。确认地址可达，并让 WebDAV 返回 `Access-Control-Allow-Origin`（当前页面来源）、`Access-Control-Allow-Methods: PUT, GET, OPTIONS`、`Access-Control-Allow-Headers: Authorization, Content-Type` |
| 当前页面 HTTPS 但 WebDAV 填了 http:// | 浏览器按混合内容拦截。改用 https:// 的 WebDAV；本地演示可在 http 页面测试 |

恢复操作是 CRDT 合并而不是覆盖：远端快照会与当前文档合并，不会删除本地已有内容；如果远端文件损坏
会先校验失败并保持当前文档不变。恢复的修改会同步给在线协作者。观察者可以备份，但不能恢复。
密码/令牌使用 Basic 认证，仅在 HTTPS（或本机 http 调试）下使用；HTTP 会明文传输凭据。

## 安全问题

公网部署至少要做：

1. 房间设置口令（否则知道短码即可读写）
2. 前面套 Nginx 限流
3. 限制 `/admin` 只允许内网访问

审计结论见 [security-audit.md](./security-audit.md)，反向代理配置见 [deploy-nginx.md](./deploy-nginx.md)。
