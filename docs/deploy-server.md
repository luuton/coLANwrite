# 后端部署到云服务器

> 本文示例在参考验证环境（阿里云 Ubuntu 26.04 / 2 核 1.7G）上完整验证过。
> 流量与内存数字为某次参考实测或量级估算，会随版本、依赖与负载变化，**以实际构建/安装/运行结果为准**。

---

## 一、资源要求

| 项 | 最低建议 | 参考验证环境（非最低配置） |
| --- | --- | --- |
| 系统 | Ubuntu 22.04+ | Ubuntu 26.04 |
| CPU | 1 核 | 2 核 |
| 内存 | 1 GB | 1.7 GB |
| 磁盘 | 2 GB | 40 GB（可用 25 GB） |
| Node | 22.6+ | 22.23.5 |
| 带宽 | 2 Mbps | 2 Mbps |

> “参考验证环境”只是某次验证使用的机器配置，不代表最低要求；生产请按并发与文档规模留出余量。

**内存参考**：内存占用随并发连接数、文档规模与版本变化。旧版本曾在 500 并发（2000 行文档）下测得
服务端 RSS 约 437 MB，仅供参考；1 GB 内存适合小规模使用，正式部署建议监控实际 RSS。

---

## 二、流量成本（重要）

如果服务器是按流量计费或有月额度，先看这张表（均为量级参考，以实际为准）：

| 操作 | 流量 | 频率 |
| --- | --- | --- |
| `git clone`（--depth 1） | 随仓库大小变化（约 MB 量级） | 每次部署 |
| 生产依赖安装（`--omit=dev`） | 以实际安装结果为准（明显小于含 devDependencies 的全量安装） | 每次部署 |
| 证书生成 | 0 | 一次 |
| **协同编辑** | 某次实测约 40 B/字（随内容、压缩与 TLS 开销变化） | 持续 |

### 协同流量的量级估算

某次实测：输入 200 个中文字，CRDT 增量约 4 KB（约 20 B/字），
加 WebSocket 帧头与 TLS 开销后约 **40 B/字**（仅作估算基准，实际以监控为准）。

按此估算：

| 场景 | 月流量（估算） |
| --- | --- |
| 10 人，每天 1 小时，每人 1 字/秒 | ~43 GB |
| 30 人，每天 2 小时，每人 2 字/秒 | ~494 GB |

**结论**：小规模使用（10 人内、偶发）流量可控；
大规模长期使用会撞额度上限。

### 省流量的做法

1. **只装生产依赖**：用下文 workspace 形式 `npm ci --omit=dev ...`，不要安装 devDependencies
2. **`git clone --depth 1`**：只拉最新提交
3. **前端放 Cloudflare**：静态资源走免费 CDN，不占服务器流量
4. **不要在这台机器上跑构建**：`npm run build:client` 需要大量开发依赖（vite、tiptap 等），会额外消耗流量与磁盘

---

## 三、部署步骤

### 1. 安装 Node

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y nodejs
node -v   # 应 >= 22.6
```

### 2. 拉取代码

```bash
mkdir -p /opt && cd /opt
git clone --depth 1 --branch master https://github.com/luuton/coLANwrite.git colanwrite
cd colanwrite
```

### 3. 安装生产依赖

本项目是 npm workspace（根目录 + `packages/*`），后端运行需要 `@colanwrite/server`、`@colanwrite/shared`
以及根目录的生产依赖（如 `node-forge`、`uqr`、`ws`）。在仓库根执行：

```bash
npm ci --omit=dev --workspace @colanwrite/server --workspace @colanwrite/shared --include-workspace-root
```

- `--workspace` 限定只安装后端与共享包，`--include-workspace-root` 同时安装根目录生产依赖；
- `npm ci` 按 `package-lock.json` 精确安装，`--omit=dev` 跳过所有 devDependencies；
- 安装包数量、体积与耗时随版本和依赖树变化，以实际安装输出为准。

> **不要**用不带过滤的 `npm ci` 或普通全量安装：那会装上 vite、tiptap 等开发依赖，浪费流量与磁盘。
> 也不要只在子目录安装而漏掉根目录生产依赖（否则 `npm run cert` 会缺 `node-forge`）。

### 4. 生成证书（关键）

**云服务器的公网 IP 不在网卡上**（NAT 映射），
自动生成的证书只含内网地址，浏览器会判定证书不匹配并拒绝连接。

必须显式指定公网地址：

```bash
PUBLIC_HOST=<服务器公网IP> npm run cert
```

支持域名和多地址：

```bash
PUBLIC_HOST=<域名> npm run cert
PUBLIC_HOST=<服务器公网IP>,<域名> npm run cert
```

验证证书是否正确：

```bash
node -e "
const {X509Certificate} = require('node:crypto');
const fs = require('fs');
const c = new X509Certificate(fs.readFileSync('packages/server/certs/cert.pem'));
console.log(c.subjectAltName);
"
```

输出里应能看到你的公网 IP 或域名。

> 如果域名使用 Let's Encrypt 等外部证书，请不要用 `npm run cert` 覆盖，改为让 Nginx 引用外部证书，
> 见 [deploy-nginx.md](./deploy-nginx.md) 与 [deploy-docker.md](./deploy-docker.md)。

### 5. 用 systemd 托管

```bash
cat > /etc/systemd/system/colanwrite.service <<'EOF'
[Unit]
Description=coLANwrite collaboration server
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/colanwrite
Environment=PORT=8443
Environment=NODE_ENV=production
ExecStart=/usr/bin/node --experimental-strip-types scripts/serve-full.ts
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now colanwrite
systemctl status colanwrite --no-pager
```

> 如果前面套 Nginx，按 [deploy-nginx.md](./deploy-nginx.md) 把 `Environment=PORT=` 改为 `8843` 并重启服务，
> 只绑定/暴露内部端口。本文后续示例仍以直连 8443 为例。

**为什么用 systemd 而不是 nohup**：实测 `nohup ... &` 在 SSH 会话结束时
会被 SIGTERM 杀掉（日志显示「正在关闭...」）。systemd 能保证进程常驻、
崩溃自动重启、日志进 journal。

### 6. 放行安全组端口（必须手工做）

云服务商默认只开放 22、80、443 等少数端口。**8443 需要在控制台放行**：

```text
控制台 → 云服务器 ECS → 安全组 → 配置规则
→ 入方向 → 手动添加
协议类型: 自定义 TCP
端口范围: 8443/8443
授权对象: 优先填写你的常用公网 IP / 办公室出口 IP / VPN 出口；临时需要全开可填 0.0.0.0/0，验证后收紧
```

**命令行无法代替这一步**：安全组是云平台层面的，服务器内部的
`ufw` / `iptables` 没开也不影响——是外部的网络 ACL 在拦截。

验证是否放行（在本地机器执行）：

```bash
node -e "
const net = require('net');
const s = net.connect({ host: '<服务器公网IP>', port: 8443, timeout: 6000 });
s.on('connect', () => { s.destroy(); console.log('可达 ✅'); });
s.on('timeout', () => { s.destroy(); console.log('超时，安全组未放行'); });
"
```

---

## 四、验证部署

### 服务端自检

```bash
systemctl is-active colanwrite        # active
ss -tln | grep 8443                   # LISTEN 0.0.0.0:8443
curl -sk https://127.0.0.1:8443/api/health   # {"ok":true,...}
```

### 从外部访问

```bash
curl -sk --max-time 10 https://<服务器公网IP>:8443/api/health
```

看到 `{"ok":true,...}` 就说明全链路通了。

### 前端接入

在 Cloudflare 页面的「服务」面板点「设置」，在「服务地址」中填：

```text
<服务器公网IP>:8443
```

或域名：

```text
https://<域名>
```

---

## 五、常见问题

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| 本机 200，外网超时 | 安全组未放行 | 控制台添加 8443 入方向规则（优先白名单/VPN） |
| 连接被拒 `证书不匹配` | SAN 缺公网 IP | `PUBLIC_HOST=<服务器公网IP> npm run cert` 后重启 |
| `npm run cert` 报找不到 `node-forge` | 用 `--omit=dev` 安装时漏掉根目录生产依赖（证书生成依赖根 `package.json` 的 `node-forge`） | 按上文 workspace 命令安装（含 `--include-workspace-root`），或重新执行该命令 |
| 服务起来又没了 | nohup 被 SIGTERM | 改用 systemd |
| 页面连不上，无明确报错 | HTTPS 页面连 http 后端，或后端证书不受信任 | 后端必须是 https，前端填 https 地址；按「打开服务地址（信任证书）/（检查证书）」先接受证书 |
| 内存吃紧 | 并发过多或文档过大 | 先 `free -m` 与监控确认；旧版本某次 500 并发参考值约 437 MB，仅作量级参考，以实际负载为准 |
| 证书续期后仍看到旧证书 | Nginx 未重载 | 续期钩子执行 `nginx -t && systemctl reload nginx` |

---

## 六、与 Cloudflare 的分工

推荐组合：

```text
用户
 ├── HTTPS ──► Cloudflare Pages（页面，免费）
 └── WSS ────► 云服务器:8443（协同，消耗服务器流量）
```

这样静态资源由 Cloudflare 免费 CDN 承载，不占服务器带宽，只有协同流量产生费用。

配置前端指向后端：Cloudflare 页面的「服务」面板中填写服务地址即可，
或在 URL 上加 `?server=<服务器公网IP>:8443`。

如果后端域名放在 Cloudflare 橙云后面，注意源站证书与回源端口要求，
以及大陆源站可能遇到 525；备选方案与说明见 [deploy-p2p-relay.md](./deploy-p2p-relay.md)。

---

## 七、运维命令

```bash
systemctl status colanwrite     # 状态
systemctl restart colanwrite    # 重启（改证书后必须）
journalctl -u colanwrite -f     # 实时日志
journalctl -u colanwrite -n 50  # 最近 50 行

# 更新代码
cd /opt/colanwrite
git fetch --depth 1 origin master && git checkout -B master FETCH_HEAD
npm ci --omit=dev --workspace @colanwrite/server --workspace @colanwrite/shared --include-workspace-root
systemctl restart colanwrite
```
