# 纯 P2P 信令后端部署（Cloudflare 橙云）

> 适用场景：后端**只做 P2P 信令介绍**，不承载文档数据。
> 橙云代理在这个场景下可以使用，但前提是 **SSL 模式与源站证书匹配、源站回源端口可达**；
> 源站位于中国大陆时橙云回源可能返回 525，备选方案见下文（灰云 + Let's Encrypt）。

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

某次实测：信令连接建立后长期保持，每 15 秒一次心跳。
数据通道建立后，Cloudflare 只承担心跳与后续新成员的介绍流量。

因此橙云的免费额度（10 万请求/天）对信令用途通常是足够的。

---

## 二、架构

```text
浏览器 A ──┐
           ├── WSS(信令) ──► Cloudflare 橙云 ──► 服务器:443
浏览器 B ──┘                    │
           └── WebRTC 数据通道 ──┘（点对点，不经 Cloudflare）
```

**Cloudflare 只看到信令流量。文档内容、光标位置全程不经过它。**

> 走 `https://<后端子域>`（默认 443 入口）时，Cloudflare 回源连接源站 **443**；
> 如果想让源站监听 8443，访问地址必须显式带 `:8443`（即 `https://<后端子域>:8443`），
> Cloudflare 才会回源到源站 8443。橙云**不会**把 443 入口自动转发到源站 8443。

---

## 三、必须满足的条件

| 条件 | 说明 |
| --- | --- |
| 子域 A 记录指向服务器 IP | 如 `<后端子域> → <服务器公网IP>` |
| **开启橙云代理** | 目的：隐藏源站 IP、自动 HTTPS |
| 源站监听正确的回源端口 | **443 入口**（`https://<后端子域>`）：源站必须监听 **443**；**8443 入口**（`https://<后端子域>:8443`）：源站必须监听 **8443**，且访问地址带端口 |
| 安全组放行对应端口 | 443 入口放行 443；8443 入口放行 8443，否则浏览器侧报 522/000 |
| 源站有证书 | SSL 模式为 Full 时必须；Full(strict) 需可信证书（Let's Encrypt / Cloudflare Origin CA） |
| 源站链路可达 | 源站位于中国大陆时，橙云回源可能出现 525 等握手/链路问题，见第八节 |

### 最容易踩的坑：回源端口

Cloudflare 橙云的 HTTPS 回源支持特定端口（443、2053、2083、2087、2096、8443 等），
并且**按访问入口端口回源**：访问 `https://域名`（443）时默认连源站 443。

实测现象：

```text
服务器只监听 8443，访问 https://<后端子域>（443 入口）→ HTTP 000 / 回源失败
服务器监听 443（或访问 https://<后端子域>:8443 且服务器监听 8443）→ 正常
```

选择建议：

- 想去掉端口、让用户直接访问 `https://<后端子域>`：Nginx 监听 443（本文默认方案）；
- 想保留 8443：把前端「服务地址」写成 `https://<后端子域>:8443`（或使用其他受支持的入口端口）；
- 不要把「443 入口 + 源站只监听 8443」混用，两者必须匹配。

---

## 四、部署步骤

### 1. DNS

```text
类型: A
名称: <后端子域名>
内容: <服务器公网IP>
代理状态: 已代理（橙色云朵）
```

验证解析到 Cloudflare：

```bash
nslookup <后端子域>
# 应返回 Cloudflare 的 IP（不是你的服务器公网 IP），说明是 CF 代理
```

### 2. 证书

橙云模式下浏览器看到的是 Cloudflare 的证书，但**回源这一段仍需源站证书**：

- SSL 模式 = **Flexible**：源站可以只有 HTTP（不推荐，明文回源）
- SSL 模式 = **Full**：源站需有证书，但可以是自签名
- SSL 模式 = **Full (strict)**：源站证书必须可信（Let's Encrypt / Cloudflare Origin CA 等）

急用可先 **Full** 配合项目自带的证书生成：

```bash
PUBLIC_HOST=<后端子域> npm run cert
```

更推荐给源站配可信证书（Cloudflare Origin CA，或 Let's Encrypt 等公共证书）并保持 **Full (strict)**。
若使用 Let's Encrypt，让 Nginx 直接引用证书文件（例如 `/etc/letsencrypt/live/<后端子域>/fullchain.pem` 与
`privkey.pem`），续期后在部署钩子中执行 `nginx -t && systemctl reload nginx`；此时不要再运行 `npm run cert` 覆盖证书。

### 3. Nginx 加 443 监听

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    # 仅当也使用 8443 入口（https://<后端子域>:8443）或内网调试时才需要下面两行
    listen 8443 ssl;
    listen [::]:8443 ssl;

    server_name <后端子域> _;

    # 自签示例；使用 Let's Encrypt 时改为 /etc/letsencrypt/live/<后端子域>/fullchain.pem 与 privkey.pem
    ssl_certificate     /opt/colanwrite/packages/server/certs/cert.pem;
    ssl_certificate_key /opt/colanwrite/packages/server/certs/key.pem;
    # …其余 location 与限流配置见 deploy-nginx.md
    # 注意 WebSocket location 需同时覆盖 /signaling（通常 ^/(collab|signaling|enroll-ws)）
}
```

```bash
nginx -t && systemctl reload nginx
ss -tln | grep ':443 '
```

> 若是从 `deploy-nginx.md` 的 8443 示例改过来：把 `listen 8443 ssl;` 改为 `listen 443 ssl;`（并加 `[::]:443`），
> 安全组放行 443；Nginx 到 Node 的内部 `proxy_pass https://127.0.0.1:8843` 不需要改。

### 4. 安全组放行 443

```text
控制台 → ECS → 安全组 → 入方向 → 添加
协议: 自定义 TCP
端口: 443/443
授权对象: 橙云回源 IP 段（可从 Cloudflare 公布列表维护）或 0.0.0.0/0
```

> 橙云回源使用 Cloudflare 的 IP 段，无法只填某一个固定 IP；
> 简化配置可先对 0.0.0.0/0 开放，或按 Cloudflare 公布的 IP 段维护白名单。
> 使用 8443 入口时改为放行 8443，并可结合安全组白名单收紧。
> 橙云隐藏了真实 IP，但源站 443/8443 仍需对 Cloudflare 回源可达。

### 5. 验证

```bash
# 1. 服务器本地
curl -sk https://127.0.0.1/api/health

# 2. 经 Cloudflare（浏览器级证书，无警告）
curl -s https://<后端子域>/api/health

# 3. WebSocket
node -e "
const { WebSocket } = require('ws')
const ws = new WebSocket('wss://<后端子域>/signaling')
ws.on('open', () => { console.log('信令经 CF: OK'); ws.close() })
ws.on('error', e => console.log('失败:', e.message))
"
```

### 6. 注意验证缓存陷阱

`/api/health` 可能被 Cloudflare 缓存，导致「回源已失败但请求仍返回 200」的假象。
验证时用不会被缓存的路径或加随机查询参数：

```bash
curl -s "https://<后端子域>/api/rooms?t=$(date +%s)"
```

---

## 五、前端接入

在 Cloudflare Pages 部署的前端里，打开左侧「服务」面板 →「设置」，在「服务地址」填：

```text
<后端子域>
```

或 URL 参数：

```text
https://<前端域名>/?server=<后端子域>&mode=p2p
```

**注意**：

- 使用 443 入口时填 `<后端子域>`（不带端口）；
- 使用 8443 入口时填 `<后端子域>:8443`；
- 不要出现「入口 443、源站只监听 8443」的混配。

---

## 六、橙云与灰云的取舍

| | 橙云（代理） | 灰云（仅 DNS） |
| --- | --- | --- |
| 源站 IP | 隐藏 | 暴露 |
| 证书 | Cloudflare 提供 | 需自己签 Let's Encrypt |
| WebSocket | 支持，但受免费版限制 | 直连，无额外限制 |
| 流量 | 计入 CF 额度 | 直连服务器带宽 |
| 适合 | 纯信令（流量小），且 **SSL 模式与源站证书匹配、源站回源端口可达** | ws 模式（数据量大），或橙云回源异常（如大陆源站 525）时的备选 |
| 需放行端口 | 443（或所选入口端口） | 8443（或自定义） |

**结论**：

- 只做 P2P 信令且橙云回源正常 → **橙云**（本文方案；注意 SSL 模式、源站证书与回源端口匹配）
- 需要稳定直连、也跑 ws 协同，或源站位于大陆导致橙云 525 → **灰云 + Let's Encrypt**（见 [deploy-server.md](./deploy-server.md) / [deploy-nginx.md](./deploy-nginx.md)）

---

## 七、已知限制

| 限制 | 影响 | 应对 |
| --- | --- | --- |
| 免费版 WebSocket 有空闲/时长限制 | 长连接可能被断 | lib0 有自动重连，用户基本无感 |
| 橙云回源端口需与监听一致 | 混配会导致回源失败 | 443 入口监听 443，8443 入口监听 8443（本文第三节） |
| 免费版每天 10 万请求 | 信令心跳计入 | 纯信令远低于上限 |
| WebRTC 数据不经 CF | 跨 NAT 可能连不通 | 需 TURN 服务器（项目未实现） |
| Cloudflare 不保证 WebSocket 的 SLA | 极端情况下断连 | 保留灰云方案作为退路 |
| 大陆源站 + 橙云可能 525 | 回源 TLS/链路失败 | 改用灰云 + Let's Encrypt，或排查橙云回源路径 |

---

## 八、SSL 模式与源站证书（实测踩坑）

橙云回源时 Cloudflare 必须与源站建立 TLS，**SSL 模式决定源站证书要求**：

| SSL 模式 | 源站证书要求 | 自签名可用？ |
| --- | --- | --- |
| Flexible | 无需（明文回源） | — |
| **Full** | 有证书，不校验 | ✅ |
| **Full (strict)** | 必须可信（Let's Encrypt / CF Origin CA） | ❌ 报 525 |

某次实测：源站用项目自带的 `CN=colanwrite.local` 自签证书，
在 Full (strict) 下所有请求稳定返回 **HTTP 525（SSL Handshake Failed）**。

解法：

1. 把 SSL 模式改为 **Full**（设置简单，但 CF 到源站不验证书）
2. 用 **Cloudflare Origin CA** 证书（专为此设计，开启橙云时生效）
3. 改用 **DNS only（灰云）+ Let's Encrypt 等公共证书**：浏览器可正常通过严格 TLS 校验，前端 `fetch` 与 `wss` 均可用；
   适合作为橙云异常（尤其源站位于中国大陆时可能 525）时的备选/回退。注意灰云不隐藏源站 IP，且证书需自行续期并重载 Nginx。

如果坚持橙色云且证书已可信仍 525，需要单独排查 Cloudflare 到源站的握手与链路路径（大陆源站常见），
此时源站证书与端口反而不再是主要问题。

---

## 九、参考部署拓扑

> 以下是验证时的拓扑结构示意。真实域名与 IP 不写入仓库，
> 用 `<前端域名>` / `<后端子域>` / `<服务器公网IP>` 代替。

```text
前端:  <前端域名>      → Cloudflare Pages（HTTPS）
后端:  <后端子域>      → <服务器公网IP>:443（橙云）
服务器: 参考验证环境 Ubuntu 26.04，Nginx:443/8443 → Node:8843
```

前端「服务」面板的「服务地址」填 `<后端子域>`（使用 443 入口时不带端口）。
如改为灰云直连，则在「服务地址」填 `https://<后端子域>`（Nginx 监听 443 或自定义端口）并配置 Let's Encrypt 证书。
