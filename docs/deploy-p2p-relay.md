# 纯 P2P 信令后端部署（Cloudflare 橙云）

> 适用场景：后端**只做 P2P 信令介绍**，不承载文档数据。
> 此时 Cloudflare 橙云代理是合适的，理由与限制见下文。

---

## 一、为什么这个方案可行

P2P 模式下，后端只做「介绍人」，工作量与 ws 模式有本质差别：

| 项 | ws 模式 | **p2p 模式** |
| --- | --- | --- |
| 后端承载 | **全部文档数据** | 仅 SDP / ICE 交换 |
| 每字编辑流量 | 约 40 B 经后端 | **0**（走 WebRTC 直连） |
| 文档内容经过后端 | 是 | **否** |
| 光标 / awareness | 经后端 | 经 WebRTC 直连 |
| 连接生命周期 | 长期保持 | 长期保持（用于发现新对端） |
| 心跳 | — | 每 15 秒 ping/pong |

**关键实测数据**：信令连接建立后长期保持，每 15 秒一次心跳。
数据通道建立后，Cloudflare 只承担心跳与后续新成员的介绍流量。

因此橙云的免费额度（10 万请求/天）对信令用途是足够的。

---

## 二、架构

```
浏览器 A ──┐
           ├── WSS(信令) ──► Cloudflare 橙云 ──► 服务器:443
浏览器 B ──┘                    │
           └── WebRTC 数据通道 ──┘（点对点，不经 Cloudflare）
```

**Cloudflare 只看到信令流量。文档内容、光标位置全程不经过它。**

---

## 三、必须满足的条件

| 条件 | 说明 |
| --- | --- |
| 子域 A 记录指向服务器 IP | 如 `colanwriteapi.luuton.cn → 47.96.238.237` |
| **开启橙云代理** | 目的：隐藏源站 IP、自动 HTTPS |
| 服务器监听 **443** | ⚠️ Cloudflare 回源默认走 443，不会转发到 8443 |
| 安全组放行 **443** | 否则橙云回源失败，浏览器侧报 522/000 |
| 源站有证书 | SSL 模式为 Full 时必须；Full(strict) 需可信证书 |

### 最容易踩的坑：回源端口

Cloudflare 橙云**只回源到 443/2053/2083/2087/2096/8443 等特定端口**，
且默认用 443。若服务器只在 8443 监听，橙云回源会直接失败。

实测现象：

```
服务器只监听 8443  → colanwriteapi.luuton.cn 请求 HTTP 000
服务器加上 443 监听 → 恢复正常
```

---

## 四、部署步骤

### 1. DNS

```
类型: A
名称: colanwriteapi
内容: <服务器公网 IP>
代理状态: 已代理（橙色云朵）
```

验证解析到 Cloudflare：

```bash
nslookup colanwriteapi.example.com
# 应返回 104.x / 172.x 段，说明是 CF 的 IP
```

### 2. 证书

橙云模式下浏览器看到的是 Cloudflare 的证书，但**回源这一段仍需源站证书**：

- SSL 模式 = **Flexible**：源站可以只有 HTTP（不推荐，明文回源）
- SSL 模式 = **Full**：源站需有证书，但可以是自签名
- SSL 模式 = **Full (strict)**：源站证书必须可信（Let's Encrypt 等）

推荐 **Full**，配合项目自带的证书生成：

```bash
PUBLIC_HOST=colanwriteapi.example.com npm run cert
```

### 3. Nginx 加 443 监听

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    listen 8443 ssl;          # 保留：便于内网直连调试
    listen [::]:8443 ssl;

    server_name colanwriteapi.example.com _;

    ssl_certificate     /opt/colanwrite/packages/server/certs/cert.pem;
    ssl_certificate_key /opt/colanwrite/packages/server/certs/key.pem;
    # …其余 location 与限流配置见 deploy-nginx.md
}
```

```bash
nginx -t && systemctl reload nginx
ss -tln | grep ':443 '
```

### 4. 安全组放行 443

```
控制台 → ECS → 安全组 → 入方向 → 添加
协议: 自定义 TCP
端口: 443/443
授权对象: 0.0.0.0/0（橙云回源 IP 不固定，需全开）
```

> 橙云回源使用 Cloudflare 的 IP 段，无法用固定白名单，
> 因此 443 必须对公网开放。这也是橙云没有减少暴露面、
> 但**隐藏了真实 IP** 的原因。

### 5. 验证

```bash
# 1. 服务器本地
curl -sk https://127.0.0.1/api/health

# 2. 经 Cloudflare（浏览器级证书，无警告）
curl -s https://colanwriteapi.example.com/api/health

# 3. WebSocket
node -e "
const { WebSocket } = require('ws')
const ws = new WebSocket('wss://colanwriteapi.example.com/signaling')
ws.on('open', () => { console.log('信令经 CF: OK'); ws.close() })
ws.on('error', e => console.log('失败:', e.message))
"
```

---

## 五、前端接入

在 Cloudflare Pages 部署的前端里，「服务端」面板填：

```
colanwriteapi.example.com
```

或 URL 参数：

```
https://colanwrite.luuton.cn/?server=colanwriteapi.luuton.cn&mode=p2p
```

**注意**：橙云提供的是标准 443，所以填地址时**不要带 8443 端口**。

---

## 六、橙云与灰云的取舍

| | 橙云（代理） | 灰云（仅 DNS） |
| --- | --- | --- |
| 源站 IP | 隐藏 | 暴露 |
| 证书 | Cloudflare 提供 | 需自己签 Let's Encrypt |
| WebSocket | 支持，但受免费版限制 | 直连，无额外限制 |
| 流量 | 计入 CF 额度 | 直连服务器带宽 |
| 适合 | 纯信令（流量小） | ws 模式（数据量大） |
| 需放行端口 | 443 | 8443（或自定义） |

**结论**：
- 只做 P2P 信令 → **橙云**（本文方案）
- 也跑 ws 协同 → **灰云 + Let's Encrypt**（见 deploy-server.md）

---

## 七、已知限制

| 限制 | 影响 | 应对 |
| --- | --- | --- |
| 免费版 WebSocket 有空闲/时长限制 | 长连接可能被断 | lib0 有自动重连，用户基本无感 |
| 橙云回源到 443，不支持任意端口 | 必须监听 443 | 本文步骤 3 |
| 免费版每天 10 万请求 | 信令心跳计入 | 纯信令远低于上限 |
| WebRTC 数据不经 CF | 跨 NAT 可能连不通 | 需 TURN 服务器（项目未实现） |
| Cloudflare 不保证 WebSocket 的 SLA | 极端情况下断连 | 保留灰云方案作为退路 |

---

## 八、SSL 模式与源站证书（实测踩坑）

橙云回源时 Cloudflare 必须与源站建立 TLS，**SSL 模式决定源站证书要求**：

| SSL 模式 | 源站证书要求 | 自签名可用？ |
| --- | --- | --- |
| Flexible | 无需（明文回源） | — |
| **Full** | 有证书，不校验 | ✅ |
| **Full (strict)** | 必须可信（Let's Encrypt / CF Origin CA） | ❌ 报 525 |

**实测现象**：源站用项目自带的 `CN=colanwrite.local` 自签证书，
在 Full (strict) 下所有请求稳定返回 **HTTP 525（SSL Handshake Failed）**。

两个解法：

1. 把 SSL 模式改为 **Full**（设置简单，但 CF 到源站不验证书）
2. 用 **Cloudflare Origin Certificate**（15 年期，专为此设计，推荐）

### 一个容易被误导的验证陷阱

最初测 `/api/health` 返回 200，误以为配置成功。实际是 **Cloudflare 缓存了
那次响应**，真实回源一直失败。

验证时应使用不会被缓存的路径或加随机参数：

```bash
curl -s "https://api.example.com/api/rooms?t=$(date +%s)"
```

---

## 九、当前部署实例（luuton.cn）

```
前端:  colanwrite.luuton.cn       → Cloudflare Pages（橙云）
后端:  colanwriteapi.luuton.cn    → 47.96.238.237:443（橙云）
服务器: 阿里云 Ubuntu 26.04, Nginx:443/8443 → Node:8843
```

前端「服务端」填 `colanwriteapi.luuton.cn`（不带端口）。

**当前状态**：后端服务已关闭（验证完毕后停用），
`colanwrite` 与 `nginx` 均已 `disable`，443/8443 端口不再监听。
需要时用 `systemctl enable --now colanwrite nginx` 恢复。
