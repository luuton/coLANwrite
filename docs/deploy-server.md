# 后端部署到云服务器

> 在阿里云 Ubuntu 26.04 / 2 核 1.7G 上完整验证过。
> 流量按实测标注，便于判断额度消耗。

---

## 一、资源要求

| 项 | 最低 | 实测环境 |
| --- | --- | --- |
| 系统 | Ubuntu 22.04+ | Ubuntu 26.04 |
| CPU | 1 核 | 2 核 |
| 内存 | 1 GB | 1.7 GB |
| 磁盘 | 2 GB | 40 GB（可用 25 GB） |
| Node | 22.6+ | 22.23.5 |
| 带宽 | 2 Mbps | 实测 2 Mbps |

**内存实测**：500 并发连接时服务端 RSS 约 437 MB，1.7 GB 内存足够。

---

## 二、流量成本（重要）

如果服务器是按流量计费或有月额度，先看这张表：

| 操作 | 流量 | 频率 |
| --- | --- | --- |
| `git clone`（--depth 1） | ~1.3 MB | 每次部署 |
| `npm install --omit=dev` | ~40 MB | 每次部署 |
| 证书生成 | 0 | 一次 |
| **协同编辑** | **约 40 B/字** | 持续 |

### 协同流量的真实数字

实测：输入 200 个中文字，CRDT 增量约 4 KB（20 B/字），
加 WebSocket 帧头与 TLS 开销后约 **40 B/字**。

按此估算：

| 场景 | 月流量 |
| --- | --- |
| 10 人，每天 1 小时，每人 1 字/秒 | ~43 GB |
| 30 人，每天 2 小时，每人 2 字/秒 | ~494 GB |

**结论**：小规模使用（10 人内、偶发）流量可控；
大规模长期使用会撞额度上限。

### 省流量的做法

1. **用 `--omit=dev` 安装**：41 MB vs 全量 178 MB，省 77%
2. **`git clone --depth 1`**：只拉最新提交
3. **前端放 Cloudflare**：静态资源 5.2 MB 走免费 CDN，不占服务器流量
4. **不要在这台机器上跑构建**：`npm run build:client` 需要 300+ 个开发依赖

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

```bash
npm install --omit=dev --no-audit --no-fund
```

实测：93 个包，41 MB，约 6 秒。

> **不要**用 `npm ci`：它会安装 devDependencies，
> 包含 vite、tiptap 等 300+ 个包，浪费 130 MB 以上流量。

### 4. 生成证书（关键）

**云服务器的公网 IP 不在网卡上**（NAT 映射），
自动生成的证书只含内网地址，浏览器会判定证书不匹配并拒绝连接。

必须显式指定公网地址：

```bash
PUBLIC_HOST=47.96.238.237 npm run cert
```

支持域名和多地址：

```bash
PUBLIC_HOST=colanwrite.example.com npm run cert
PUBLIC_HOST=47.96.238.237,colanwrite.example.com npm run cert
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

**为什么用 systemd 而不是 nohup**：实测 `nohup ... &` 在 SSH 会话结束时
会被 SIGTERM 杀掉（日志显示「正在关闭...」）。systemd 能保证进程常驻、
崩溃自动重启、日志进 journal。

### 6. 放行安全组端口（必须手工做）

阿里云默认只开放 22、80、443 等少数端口。**8443 需要在控制台放行**：

```
控制台 → 云服务器 ECS → 实例 → 安全组 → 配置规则
→ 入方向 → 手动添加
协议类型: 自定义 TCP
端口范围: 8443/8443
授权对象: 0.0.0.0/0
```

**命令行无法代替这一步**：安全组是云平台层面的，服务器内部的
`ufw` / `iptables` 没开也不影响——是外部的网络 ACL 在拦截。

验证是否放行（在本地机器执行）：

```bash
node -e "
const net = require('net');
const s = net.connect({ host: '你的公网IP', port: 8443, timeout: 6000 });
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

### 从小部访问

```bash
curl -sk --max-time 10 https://你的公网IP:8443/api/health
```

看到 `{"ok":true,...}` 就说明全链路通了。

### 前端接入

在 Cloudflare 页面的「服务端」面板填：

```
47.96.238.237:8443
```

或域名：

```
https://colanwrite.example.com
```

---

## 五、常见问题

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| 本机 200，外网超时 | 安全组未放行 | 控制台添加 8443 入方向规则 |
| 连接被拒 `证书不匹配` | SAN 缺公网 IP | `PUBLIC_HOST=<IP> npm run cert` 后重启 |
| `npm run cert` 报找不到 selfsigned | 用 `--omit=dev` 装但 selfsigned 曾归在 devDeps | 本项目已修复（移入 dependencies），更新代码即可 |
| 服务起来又没了 | nohup 被 SIGTERM | 改用 systemd |
| 页面连不上，无明确报错 | HTTPS 页面连 http 后端 | 后端必须是 https，前端填 https 地址 |
| 内存吃紧 | 并发过多 | 实测 500 连接/437 MB，先 `free -m` 确认 |

---

## 六、与 Cloudflare 的分工

推荐组合：

```
用户
 ├── HTTPS ──► Cloudflare Pages（页面，免费无限流量）
 └── WSS ────► 云服务器:8443（协同，消耗服务器流量）
```

这样 5.2 MB 的静态资源不占服务器带宽，只有协同流量产生费用。

配置前端指向后端：Cloudflare 页面里填「服务端」地址即可，
或在 URL 上加 `?server=47.96.238.237:8443`。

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
npm install --omit=dev --no-audit --no-fund
systemctl restart colanwrite
```
