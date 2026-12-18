# 公网部署现状

> 记录已完成的部署与验证结果。配置细节见各专项文档。

---

## 一、当前架构

```
用户浏览器
  │
  ├── HTTPS ──► Cloudflare Pages（前端静态站，待部署）
  │
  └── WSS ────► <服务器公网IP>:8443
                  │
                  ├── Nginx（TLS 终止、限流）
                  │     limit_req 10r/s, limit_conn 20/IP
                  │
                  └── Node :8843（仅回环）
                        协同 / 信令 / API
```

## 二、已部署与验证

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 服务器 | ✅ 运行中 | 阿里云 Ubuntu 26.04，2 核 1.7G |
| Node 22.23.5 | ✅ | systemd 托管，开机自启 |
| 证书 | ✅ | SAN 含公网 IP <服务器公网IP> |
| Nginx | ✅ | 8443 对外 → 8843 内部 |
| 安全组 8443 | ✅ | 已放行 |
| 房间口令 | ✅ | 空/错口令拒绝，正确放行 |
| 限流 | ✅ | 60 请求中 25 个 429，3 秒后恢复 |
| 前端静态站 | ✅ 已部署 | Cloudflare Pages（具体域名见内部记录） |
| 后端子域 | ⚠️ 证书问题未解 | 独立子域走橙云，Full(strict) 下自签证书报 525 |
| 后端服务 | ⏸️ 已关闭 | 验证完毕，`colanwrite`/`nginx` 均已 disable |

## 三、实测验证结果

### 公网 HTTP API

```
GET https://<服务器公网IP>:8443/api/health
→ {"ok":true,"ts":...}   HTTP 200，耗时 83ms
```

### 公网 WebSocket + 口令

| 场景 | 结果 |
| --- | --- |
| 空口令连接带锁房间 | denied ✅ |
| 错误口令 | denied ✅ |
| 正确口令 | synced ✅ |
| 双端内容同步 | ✅ |

### 限流（公网实测）

```
60 个并发请求: 200=35, 429=25
等待 3 秒后: 200（自动恢复）
```

## 四、资源占用

| 指标 | 当前值 |
| --- | --- |
| Node 内存 | 46 MB |
| 系统内存 | 796 MB / 1735 MB |
| nginx 日志 | 36 KB |
| 运行服务 | colanwrite, nginx, docker(4 容器), tailscaled |

**流量**：单次部署约 41 MB（`--omit=dev`）。
协同编辑约 40 B/字，估算见 [deploy-server.md 第二节](./deploy-server.md)。

## 五、接入方式

前端（无论部署在哪）在「服务端」面板填：

```
<服务器公网IP>:8443
```

或 URL 参数：

```
https://你的前端地址/?server=<服务器公网IP>:8443
```

## 六、待办

1. **部署前端到 Cloudflare**（见 deploy-cloudflare.md）
2. **考虑后端也用域名 + Let's Encrypt**
   当前用自签名证书，浏览器会警告。配真证书后完全无摩擦。
3. **安全组收紧来源**
   当前授权对象若为 `0.0.0.0/0`，建议改为常用 IP 段。

## 七、运维命令

```bash
# 服务
systemctl status colanwrite nginx
systemctl restart colanwrite
journalctl -u colanwrite -f

# 更新代码
cd /opt/colanwrite
git fetch --depth 1 origin dev && git checkout -B dev FETCH_HEAD
npm install --omit=dev --no-audit --no-fund
systemctl restart colanwrite

# 证书（换 IP 后必须重生成）
PUBLIC_HOST=<服务器公网IP> npm run cert
systemctl restart colanwrite && systemctl reload nginx
```

## 八、安全现状评估（以下为 2026-12-13 旧部署快照；应用层加固见 [security-audit.md](./security-audit.md)）

| 威胁 | 当时防护 | 后续应用层补充 |
| --- | --- | --- |
| 陌生人读写房间 | 房间口令 | 房间口令错误已有按 `IP\|房间` 冷却 |
| 弱口令爆破 | Nginx 限流 10r/s | 应用层管理/创建者/识别失败冷却 + 令牌桶，重启清零需与 Nginx 配合 |
| 连接数耗尽 | limit_conn 20/IP | 同左 |
| 接口刷量 | limit_req | 应用层按动作令牌桶、导出互斥 |
| 端口扫描 | 非标准端口 8443 | 同左；管理入口默认仅内网/回环来源 |
| 浏览器管理令牌 | 旧版 localStorage | 已改为仅 `sessionStorage`，旧记录自动清除 |

**仍需注意**：

- 房间口令通过 WebSocket token 传输，依赖 TLS 保护。自签名证书下用户会看到警告，
  需先接受才能建立连接。
- 应用层限流/冷却/转移码/提交幂等缓存只在单进程内存中，重启清零且多实例不共享；选课状态使用 `enroll.json` + `enroll.wal`、收集表元数据使用 `forms.json` + `forms.wal` 与 `0600` 身份密钥环（均属单实例数据目录权威），备份/迁移需一并保留（备份前先停服以压实 WAL）；Nginx 仍应保留为传输层兜底。
- 该部署当前为仅信令模式（无房间 API 与管理面板），以上防护以运行完整服务时为准。

## 九、最近一次后端部署（2026-12-13）

| 项 | 结果 |
| --- | --- |
| 代码 | 本地工作树通过 tar 覆盖 `/opt/colanwrite`，保留 `certs/` 与 `data/` |
| 依赖 | 未在服务器重装，仅补了缺失的 `uqr` |
| 服务 | `colanwrite.service` 已 enable + start，`/etc/colanwrite.env` 保存持久管理令牌（600） |
| Nginx | `nginx` 已 enable + start，443/8443 → 127.0.0.1:8843 |
| 外部验证 | 443/8443 `/api/health` 200、页面 200、管理令牌校验 200 |
| 信令 | wss `/signaling` ping/pong 正常 |
| 协同 | 外部浏览器建房、显示「已同步」、写入成功；测试房间已删除 |
| 资源 | Node RSS 约 75 MB |

注意：这次直接用本地工作树覆盖，服务器仓库仍停在旧提交且有本地修改。
后续更新建议先在本地提交并推送，再在服务器用 `git fetch` + `git reset --hard`（先备份 `data/` 与 `certs/`），
或在服务器 `git stash` 后 pull。不要直接 `git pull` 覆盖未知本地改动。

## 十、后端迁移到 Docker / Dockge（2026-12-13）

| 项 | 结果 |
| --- | --- |
| 运行方式 | `colanwrite` 容器，Dockge 栈 `/opt/stacks/colanwrite` |
| 模式 | 通过 `COLANWRITE_MODE` 切换，当前为 `signal`（仅 P2P 信令） |
| 端口 | `127.0.0.1:8843 -> 8443`，Nginx 配置不变 |
| 数据 | 数据卷保留；仅信令模式不再读写房间正文 |
| 证书 | 原 Cloudflare Origin 证书只读挂载 |
| 令牌 | 栈目录 `colanwrite.env`（600） |
| 验证 | 容器 healthy；`/signaling` ping/pong 正常；`/api/info` 返回 `mode: signal`；房间 API 404 |
| systemd | 已 stop + disable，保留作为回滚路径 |
| 管理页 | 已移除；仅信令模式没有房间 API |

注意：Dockge 栈与 systemd 服务不能同时启动；回滚时先 `docker compose down`，再启用 systemd。

## 十一、后端证书切换为 Let's Encrypt（2026-12-13）

| 项 | 结果 |
| --- | --- |
| 证书来源 | DPanel 内置 acme.sh，Cloudflare DNS-01 |
| 覆盖域名 | 后端子域（单域名，非通配符） |
| 签发机构 | Let's Encrypt |
| 有效期 | 约 90 天，到期自动续期 |
| Nginx | 直接引用 DPanel 的 `fullchain.cer` 与私钥 |
| 续期 reload | 宿主机 `/usr/local/bin/colanwrite-cert-reload.sh` + `/etc/cron.d/colanwrite-cert` |
| 后端容器 | 内部 TLS 仍用原 Origin CA 证书，Nginx `proxy_ssl_verify off` |

**重要**：后端子域必须使用 **DNS only（灰云）**。实测橙色云代理会返回 Cloudflare 525，
而灰云 + Let's Encrypt 证书在浏览器中可正常通过严格 TLS 校验，前端 `fetch` 与 `wss` 均可用。

如果坚持橙色云，需要单独排查 Cloudflare 到源站的握手路径（大陆源站常见），
此时源站证书与端口反而不再是主要问题。

## 十二、Tailscale 管理入口（已移除）

后端切换为仅 P2P 信令后，房间 API 与 `/admin` 不再存在，因此：

- 已执行 `tailscale serve --http=8088 off`
- 已删除 Nginx `127.0.0.1:8088` 管理页 server 块
- Tailscale 主页面移除了 coLANwrite 卡片

服务器管理仍可用 Dockge（`:5001`）与 DPanel（`:8807`）。
