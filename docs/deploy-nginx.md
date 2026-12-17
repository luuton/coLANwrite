# Nginx 反向代理与防护

> 在阿里云 Ubuntu 26.04 上实测通过。解决三件事：
> **TLS 终止、限流限连接、不暴露 Node 原始端口**。

---

## 一、为什么需要 Nginx

直接对公网暴露 Node 服务有三个问题：

| 问题 | 实测情况 | Nginx 的作用 |
| --- | --- | --- |
| 无连接数限制 | 150 个 WebSocket 全部建立成功 | `limit_conn` 每 IP 限 20 |
| 无请求速率限制 | 可无限请求 API | `limit_req` 每秒 10 次 |
| Node 直连公网 | 攻击面大 | 只绑 `127.0.0.1` |

部署后实测：**50 个快速请求中 28 个返回 429**，限流生效。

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

**为什么不是 80/443**：本机 Tailscale 已占用 80，
且这两个端口由其他服务使用。8443 空闲，且避开常见扫描。

---

## 四、安装与配置

### 1. 安装

```bash
apt-get install -y nginx
```

> Ubuntu 默认配置会尝试监听 80，若被占用会启动失败。
> 我们随后会替换配置，先不用管。

### 2. 把 Node 移到内部端口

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
    location ~ ^/(collab|signaling) {
        proxy_pass https://127.0.0.1:8843;
        proxy_ssl_verify off;          # 后端是自签名证书
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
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
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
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
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
EOF

ln -sf /etc/nginx/sites-available/colanwrite /etc/nginx/sites-enabled/colanwrite
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl restart nginx
```

### 4. 放行安全组

```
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

实测输出：`22 个 200，28 个 429`。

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
但令牌保存在浏览器 localStorage，一旦被 XSS 或恶意扩展获取即可失守。

**最基本的第二道防线：只允许内网或指定 IP 访问。**

在 server 块内、其他 location 之前插入：

```nginx
# 管理面板：仅允许内网与指定 IP
location ~ ^/(admin|api/admin) {
    allow 127.0.0.1;
    allow 192.168.0.0/16;      # 内网
    allow 10.0.0.0/8;
    # 若需从固定公网 IP 访问，加一行：
    # allow 203.0.113.42;
    deny all;

    limit_req zone=cw_req burst=10 nodelay;
    limit_req_status 429;

    proxy_pass https://127.0.0.1:8843;
    proxy_ssl_verify off;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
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
systemctl edit colanwrite
# 加入：
#   [Service]
#   Environment=ADMIN_TOKEN=换成你自己的长随机串
systemctl daemon-reload && systemctl restart colanwrite

# 方式二：不配置，服务启动时随机生成并打印到日志
journalctl -u colanwrite -n 30 | grep -A 3 "管理面板"
```

**令牌泄漏后**：改环境变量并重启，旧令牌立即失效。

## 七、口令与限流的分工

两者防的是不同威胁，都要有：

| 机制 | 防什么 | 在哪配置 |
| --- | --- | --- |
| 房间口令 | 陌生人进入你的房间读写内容 | 应用层（创建房间时设） |
| 限流 `limit_req` | 接口被刷、暴力猜口令 | Nginx |
| 限连接 `limit_conn` | 连接数耗尽（DoS） | Nginx |
| 安全组白名单 | 完全不让陌生人访问 | 云平台 |
| 管理面板 IP 白名单 | 管理接口被越权访问 | Nginx |
| 管理令牌 | 管理接口需要凭证 | 应用层 |

**限流对暴力猜口令很重要**：房间口令没有应用层的失败计数，
靠 Nginx 的每秒 10 次限制，6 位短码 + 口令的组合爆破成本大幅上升。

---

## 八、常见问题

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| `bind() to 0.0.0.0:80 failed` | 80 被占用（本机是 Tailscale） | 用 8443，或关掉占用者 |
| 502 `upstream prematurely closed connection` | Node 是 HTTPS，Nginx 用了 `http://` | 改 `proxy_pass https://` |
| 502 且 `proxy_ssl_verify` 报错 | 后端自签名证书 | 加 `proxy_ssl_verify off` |
| WebSocket 连上就断 | 缺 Upgrade 头或超时太短 | 检查 `map` 与 `proxy_read_timeout` |
| 429 太频繁 | 突发值偏小 | 调大 `burst` |
| 公网仍不通 | 安全组未放行 | 控制台添加 8443 规则 |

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
