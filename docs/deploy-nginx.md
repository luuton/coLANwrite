# Nginx 反向代理与防护

> 在参考验证环境（Ubuntu 26.04 云服务器）上验证通过。解决三件事：
> **TLS 终止、限流限连接、不暴露 Node 原始端口**。
> 下文的请求数、并发数与限流数字均为某次实测结果，会随机器、并发与配置变化，仅作量级参考。

---

## 一、为什么需要 Nginx

直接对公网暴露 Node 服务有三个问题：

| 问题 | 某次实测情况 | Nginx 的作用 |
| --- | --- | --- |
| 无连接数限制 | 150 个 WebSocket 全部建立成功 | `limit_conn` 每 IP 限 20 |
| 无请求速率限制 | 可无限请求 API | `limit_req` 每秒 10 次 |
| Node 直连公网 | 攻击面大 | 只绑 `127.0.0.1` |

部署后某次实测：**50 个快速请求中 28 个返回 429**，限流生效。

---

## 二、架构

```
公网 ──8443──► Nginx（TLS 终止、限流）
                  │
                  └──8843（仅回环）──► Node（协同 + API + 静态）
```

**关键点**：Node 仍走 HTTPS（项目原本就是），
所以 Nginx 到后端也要用 `https://` + `proxy_ssl_verify off`
（后端是自签名证书）。用 `http://` 会得到 502
——`upstream prematurely closed connection`。

---

## 三、端口规划

| 端口 | 用途 | 暴露范围 |
| --- | --- | --- |
| 8443 | Nginx 对外 | 公网（需安全组放行） |
| 8843 | Node 内部 | 仅回环 |

**为什么示例用 8443 而不是 80/443**：80/443 是公网 Web 常用端口，常被其他站点或服务占用，且监听 80/443
往往需要额外权限或与已有站点协调。这里用 8443 作为自定义入口，既避开冲突也避开常见扫描。
如果云服务器上 80/443 空闲，可以直接让 Nginx 监听 443（配合 Cloudflare 橙云时回源默认走 443）；
改成其他端口时同步修改安全组放行规则。Node 内部端口仍保持 8843 仅回环。

---

## 四、安装与配置

### 1. 安装

```bash
apt-get install -y nginx
```

> Ubuntu 默认配置会尝试监听 80，若被占用会启动失败。
> 我们随后会替换配置，先不用管。

### 2. 把 Node 移到内部端口

在同一个 systemd 服务的 `[Service]` 节加入 `Environment=COLANWRITE_TRUSTED_PROXIES=127.0.0.1`。此例的 Nginx 通过 `127.0.0.1:8843` 连接 Node。保留端口的回环绑定。纯局域网直连时无需设置可信代理。

```bash
sed -i 's/^Environment=PORT=.*/Environment=PORT=8843/' \
  /etc/systemd/system/colanwrite.service
systemctl daemon-reload
systemctl restart colanwrite
```

### 3. 写入 Nginx 配置

```bash
cat > /etc/nginx/sites-available/colanwrite <<'EOF'
# 每 IP 请求速率：10 次/秒，突发 20
limit_req_zone $binary_remote_addr zone=cw_req:10m rate=10r/s;
# 每 IP 并发连接数
limit_conn_zone $binary_remote_addr zone=cw_conn:10m;

# WebSocket 升级
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 8443 ssl;
    listen [::]:8443 ssl;
    server_name _;

    ssl_certificate     /opt/colanwrite/packages/server/certs/cert.pem;
    ssl_certificate_key /opt/colanwrite/packages/server/certs/key.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    client_max_body_size 2m;
    client_body_timeout 15s;
    client_header_timeout 15s;
    server_tokens off;

    # 全局：每 IP 最多 20 并发连接
    limit_conn cw_conn 20;

    # WebSocket：不走请求速率限制（长连接），靠 limit_conn 约束
    location ~ ^/(collab|signaling|enroll-ws) {
        proxy_pass https://127.0.0.1:8843;
        proxy_ssl_verify off;          # 后端是自签名证书
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }

    location /api/ {
        limit_req zone=cw_req burst=20 nodelay;
        limit_req_status 429;
        proxy_pass https://127.0.0.1:8843;
        proxy_ssl_verify off;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location / {
        limit_req zone=cw_req burst=40 nodelay;
        limit_req_status 429;
        proxy_pass https://127.0.0.1:8843;
        proxy_ssl_verify off;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
EOF

ln -sf /etc/nginx/sites-available/colanwrite /etc/nginx/sites-enabled/colanwrite
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl restart nginx
```

**关于证书路径**：上面的示例引用项目自签证书
`/opt/colanwrite/packages/server/certs/cert.pem` 与 `key.pem`，适合公网 IP / 自签演示。
如果后端域名使用 Let's Encrypt 等外部证书，把 `ssl_certificate` / `ssl_certificate_key` 改为外部证书路径
（例如 `/etc/letsencrypt/live/<域名>/fullchain.pem` 与 `/etc/letsencrypt/live/<域名>/privkey.pem`），
不要让 `npm run cert` 覆盖它们；续期成功后在部署钩子或定时任务中执行 `nginx -t && systemctl reload nginx`。
此时 Nginx 到 Node 的 `proxy_pass https://127.0.0.1:8843` 仍可继续使用项目自签/Origin 证书，
保留 `proxy_ssl_verify off` 即可（内部回环流量，仅做传输加密）。申请证书时域名需解析到服务器
（HTTP-01 需临时占用 80，DNS-01 不依赖 80）；若前置 Cloudflare 橙云，回源默认走源站 443，必须监听 443。

### 4. 放行安全组

```text
控制台 → ECS → 安全组 → 入方向 → 添加
协议: 自定义 TCP
端口: 8443/8443
授权对象: 建议填你的常用 IP，而非 0.0.0.0/0
```

---

## 五、验证

在**服务器上**执行：

```bash
curl -sk https://127.0.0.1:8443/api/health     # 经 nginx → {"ok":true}
curl -sk https://127.0.0.1:8843/api/health     # 直连 node → 同样结果
```

限流验证（50 个请求应有部分 429）：

```bash
for i in $(seq 1 50); do
  curl -sk -o /dev/null -w "%{http_code} " https://127.0.0.1:8443/api/health
done; echo
```

某次实测输出：`22 个 200，28 个 429`。

WebSocket 与口令（在项目目录跑，需要依赖）：

```bash
cd /opt/colanwrite
node -e "
const { WebSocket } = require('ws')
const ws = new WebSocket('wss://127.0.0.1:8443/collab', { rejectUnauthorized: false })
ws.on('open', () => { console.log('WSS 经 nginx: OK'); ws.close() })
ws.on('error', e => console.log('WSS 失败:', e.message))
"
```

---

## 六、保护管理面板（必须做）

`/admin` 与 `/api/admin/*` 能关闭任意房间、删除文档房间，以及删除收集表与选课系统。虽然需要管理令牌，
且前端已改为只把令牌保存在当前标签页 `sessionStorage`（关闭标签页后需重新输入，旧 localStorage 记录会自动清除），
但标签页会话期间仍可能被 XSS 或恶意扩展读取，因此仍需要第二道防线。

**应用层默认已限制管理入口来源**：`/admin`、`/admin/*` 与 `/api/admin/*` 默认只允许回环/私有/链路本地/ULA 来源。
Node 默认用直连地址做限流和管理来源检查。仅当连接来自 `COLANWRITE_TRUSTED_PROXIES` 指定的地址或 CIDR 时，才从 `X-Forwarded-For` 右侧跳过已知代理，选出客户端地址。转发链缺失或不合法时，管理入口会拒绝请求。Nginx 示例用 `$remote_addr` 重写此头。
因此公网来源默认会得到 403，即使 Nginx 配了 `allow` 也需要在应用层放行：

- 优先不暴露管理入口到公网，远程管理走 Tailscale / SSH 隧道；
- 固定公网 IP 可同时配置 Nginx `allow` 与应用层 `ADMIN_ALLOWED_IPS` / `ADMIN_ALLOWED_CIDRS`（逗号分隔）；
- 仅在明确接受风险时才设置 `ADMIN_ALLOW_PUBLIC=1` 放开全部来源。

**最基本的第二道防线：只允许内网或指定 IP 访问。**

在 server 块内、其他 location 之前插入：

```nginx
# 管理面板：仅允许内网与指定 IP
location ~ ^/(admin|api/admin) {
    allow 127.0.0.1;
    allow 192.168.0.0/16;      # 内网
    allow 10.0.0.0/8;
    # 若需从固定公网 IP 访问，加一行，并把同一地址加入应用层 ADMIN_ALLOWED_IPS / ADMIN_ALLOWED_CIDRS：
    # allow 203.0.113.42;
    deny all;

    limit_req zone=cw_req burst=10 nodelay;
    limit_req_status 429;

    proxy_pass https://127.0.0.1:8843;
    proxy_ssl_verify off;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

**注意**：如果用了 Cloudflare 橙云，`$remote_addr` 是 Cloudflare 的 IP，
上述 allow 规则会失效。此时需要：

1. 用 Cloudflare 的真实 IP 段（`set_real_ip_from` + `real_ip_header CF-Connecting-IP`）
2. 或在 Cloudflare 上配 WAF 规则限制 `/admin` 路径
3. 或干脆不把管理面板暴露到公网

**最稳妥的做法**：管理面板只在内网访问（`allow 192.168.0.0/16; deny all;`），
需要远程管理时走 Tailscale / SSH 隧道。

### 管理令牌怎么配

```bash
# 方式一：环境变量（推荐，重启后不变）
# 令牌至少 8 位可启动；推荐 32 位以上随机串（8-31 位启动日志会告警）
systemctl edit colanwrite
# 加入：
#   [Service]
#   Environment=ADMIN_TOKEN=换成你自己的长随机串
systemctl daemon-reload && systemctl restart colanwrite

# 方式二：不配置，服务启动时随机生成并打印到日志
journalctl -u colanwrite -n 30 | grep -A 3 "管理面板"
```

**令牌泄漏后**：改环境变量并重启，旧令牌立即失效。

应用层对管理令牌错误已做来源冷却：默认 60 秒内 5 次失败封禁 5 分钟并返回 429 + `Retry-After`
（`ADMIN_MAX_FAILURES` / `ADMIN_WINDOW_MS` / `ADMIN_BLOCK_MS` 可调）。Nginx 限流仍建议保留。

## 七、口令与限流的分工

两者防的是不同威胁，都要有：

| 机制 | 防什么 | 在哪配置 |
| --- | --- | --- |
| 房间口令（建议 ≥8 位） | 陌生人进入你的房间读写内容 | 应用层（创建房间时设） |
| 应用层令牌桶/失败冷却 | 接口被刷、暴力猜口令、猜创建者/管理令牌 | 应用层（`RATE_LIMIT_*` / `ADMIN_*` / `OWNER_*` 可调） |
| 限流 `limit_req` | 外层流量削峰、挡住应用层之前的洪水 | Nginx |
| 限连接 `limit_conn` | 连接数耗尽（DoS） | Nginx |
| 安全组白名单 | 完全不让陌生人访问 | 云平台 |
| 管理面板 IP 白名单 | 管理接口被越权访问 | 应用层默认内网限制 + Nginx + `ADMIN_ALLOWED_*` |
| 管理令牌（推荐 ≥32 位随机） | 管理接口需要凭证 | 应用层（`sessionStorage` 保存） |

**限流对暴力猜口令仍然重要**：应用层已有房间口令/管理令牌/创建者凭证/身份识别失败冷却与导出互斥，
但这些状态只存在于单进程内存，重启会清零，且不能替代 Nginx 在传输层挡流量；
两层配合可以显著提高 6 位短码 + 弱口令的在线爆破成本。

**单实例部署约束**：后台只能运行**一个** Node 服务进程并独占数据目录（systemd 单进程、PM2 `fork` 模式；不要用 `cluster` 多 worker、
不要在同一 Nginx `upstream` 里挂多个后端）。房间、选课名额、收集表元数据、创建者转移码、身份 token、限流/冷却与导出互斥状态
均为单实例权威或单进程内存，多实例不共享，可能出现 404、重复扣名额、凭证失效或同一数据目录互相覆盖。
数据备份/恢复（含 WAL 压实与身份密钥环）见 [operations.md](./operations.md) 的「数据与备份」，安全审计见 [security-audit.md](./security-audit.md)。

---

## 八、常见问题

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| `bind() to 0.0.0.0:80 failed` | 80 被其他服务占用（Debian/Ubuntu 默认站点也监听 80） | 用 8443/443 等空闲端口，或先释放/停用占用进程 |
| 502 `upstream prematurely closed connection` | Node 是 HTTPS，Nginx 用了 `http://` | 改 `proxy_pass https://` |
| 502 且 `proxy_ssl_verify` 报错 | 后端自签证书 | 加 `proxy_ssl_verify off` |
| WebSocket 连上就断 | 缺 Upgrade 头或超时太短 | 检查 `map` 与 `proxy_read_timeout` |
| `/enroll` 实时推送一直重连 | `/enroll-ws` 未走 WebSocket 升级代理 | WebSocket location 加入 `/enroll-ws`（与 `/collab`、`/signaling` 并列）并保留长超时 |
| Cloudflare 橙云返回 525（SSL Handshake Failed） | 回源 TLS 握手失败：源站证书不被 Full (strict) 信任，或橙云回源端口与源站监听不一致（默认回源 443）；大陆源站还可能因链路/策略触发 525 | 改用 Full，或给源站配 Cloudflare Origin CA / Let's Encrypt 可信证书；确认源站监听 443；若大陆源站橙云仍异常，改用 DNS only（灰云）+ Let's Encrypt 直连 |
| 证书续期后浏览器仍看到旧证书 | 续期后 Nginx 未重载 | 在续期钩子/定时任务执行 `nginx -t && systemctl reload nginx` |
| 429 太频繁 | 突发值偏小 | 调大 `burst` |
| 公网仍不通 | 安全组未放行 | 控制台添加入口端口规则 |

---

## 九、运维

```bash
nginx -t                              # 改配置后必查
systemctl reload nginx                # 平滑重载
tail -f /var/log/nginx/access.log     # 访问日志
tail -f /var/log/nginx/error.log      # 错误日志

# 查看被限流的请求
grep ' 429 ' /var/log/nginx/access.log | tail -20
```
