# Docker 部署

单进程、纯 JS 依赖、无数据库，适合容器化。镜像内包含前端构建产物、协同服务、信令和 API。

## 前置条件

- Docker 24+ 与 Compose v2
- 宿主机已生成证书：`npm run cert`（公网服务器用 `PUBLIC_HOST=... npm run cert`）
- 宿主机已有 `packages/server/certs/cert.pem` 与 `key.pem`

## 启动

```bash
cp docker.env.example .env
chmod 600 .env
# 编辑 .env，至少修改 ADMIN_TOKEN

docker compose build
docker compose up -d
docker compose logs -f
```

默认只绑定 `127.0.0.1:8843`，由宿主机 Nginx 终止 TLS 并对外。
容器内部仍使用 HTTPS，证书从宿主机只读挂载。

如果要从其他机器直接访问，可改成 `"8443:8443"`，但公网部署建议保留 Nginx 限流。

## 与现有 systemd 部署切换

```bash
systemctl stop colanwrite
systemctl disable colanwrite

cd /opt/colanwrite
docker compose up -d --build
```

Nginx 配置不需要改：它仍然代理到 `https://127.0.0.1:8843`。
回滚时 `docker compose down` 后重新 `systemctl enable --now colanwrite`。

## 数据

房间登记与正文在命名卷 `colanwrite-data`，挂载到 `/app/packages/server/data`。

```bash
# 查看卷
docker volume inspect colanwrite-data

# 备份（先停容器）
docker compose stop
docker run --rm -v colanwrite-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/colanwrite-data.tar.gz -C /data .
docker compose start
```

删除卷会同时删除所有房间与正文。

## 更新

```bash
cd /opt/colanwrite
git pull
docker compose build --pull
docker compose up -d
```

镜像构建会执行 `npm ci` 和 `npm run build:client`。首次构建需要下载基础镜像与依赖，
之后会复用 Docker 层缓存。

## 证书

证书目录以只读方式挂载：

```yaml
volumes:
  - ./packages/server/certs:/app/packages/server/certs:ro
```

换网络或公网 IP 后，在宿主机重新执行 `npm run cert`（保留本地 CA，只重签服务器证书），
再 `docker compose restart`。便携版/本机启动会自动续签，但容器内证书目录只读，
因此 compose 中设置了 `COLANWRITE_AUTO_CERT: "0"`，由宿主机负责证书更新。
私钥不要打进镜像，也不要提交仓库。

如果后端域名使用 DPanel / acme.sh 签发的 Let's Encrypt 证书，可以让 Nginx 直接引用
证书目录，并配置宿主机定时任务：证书变化后执行 `nginx -t && systemctl reload nginx`。
后端容器可以继续使用内部 Origin 证书，Nginx 对上游关闭校验即可。

## 局域网发现

Docker 默认桥接网络无法把 UDP 广播送到局域网，因此 compose 中：

```yaml
COLANWRITE_DISCOVERY: "0"
```

短码、二维码与房间列表不受影响。若必须保留 UDP 通告，Linux 上可用：

```yaml
network_mode: host
```

此时要删掉 `ports` 映射，并自行处理端口冲突。

## 选择运行模式

同一镜像通过环境变量 `COLANWRITE_MODE` 选择后端形态，修改后重启容器即可：

| 模式 | 页面 | `/api` | `/collab` | `/signaling` | 说明 |
| --- | --- | --- | --- | --- | --- |
| `full`（默认） | ✅ | ✅ | ✅ | ✅ | 完整服务，适合服务器模式 |
| `backend` | — | ✅ | ✅ | ✅ | 只提供后端，页面由静态站托管 |
| `p2p` | ✅ | — | — | ✅ | P2P 模式，服务器可退场 |
| `signal` | — | — | — | ✅ | 仅 P2P 握手 |

示例：

```yaml
environment:
  PORT: "8443"
  COLANWRITE_MODE: "full"   # full | backend | p2p | signal
```

修改后：

```bash
docker compose up -d
curl -sk https://127.0.0.1:8843/api/info | grep '"mode"'
```

说明：

- 模式在容器启动时确定，可通过 `/api/info` 的 `mode` 字段确认
- `signal` 模式不提供 `/api`、`/collab` 与静态页，管理入口也不可用
- Nginx 配置无需随模式变化，仍代理 `127.0.0.1:8843`
- 当前服务器使用 `signal`；切到 `full` 后 `/admin`、房间 API、服务器模式恢复

## 只启动后端

页面由 Cloudflare Pages 等静态站提供时，可以让容器不提供静态页：

```yaml
services:
  colanwrite:
    command: ["node", "--experimental-strip-types", "scripts/serve-full.ts", "--no-static"]
```

前端用 `?server=https://<主机IP>:8843` 指向后端（或经 Nginx 的 443）。

## 仅 P2P 信令

如果只需要 P2P 握手，不需要服务器模式、房间 API 和静态页，用仓库里的
`docker-compose.signal.yml`：

```bash
docker compose -f docker-compose.signal.yml up -d --build
```

- 只提供 `/signaling`
- `/api/*` 返回 404
- 健康检查使用 TCP 连接，不再请求 `/api/health`
- 前端 P2P 模式在本地生成房间短码，不依赖房间 API
- 证书仍需挂载；私钥不要让容器以外的人读取

## ARM / 树莓派

镜像基于 `node:22-alpine`，依赖为纯 JS，可原生构建：

```bash
docker build -t colanwrite:arm .
```

跨架构构建：

```bash
docker buildx build --platform linux/arm64 -t colanwrite:arm64 .
```

## 注意

- `.env` 含管理令牌，权限 600，已在 `.gitignore` 中忽略
- 容器以 `node` 用户运行；命名卷会自动继承镜像内目录权限
- 使用绑定挂载数据目录时，需要保证 UID 1000 可写
- 日志走 stdout：`docker compose logs -f`；也可设置 `LOG_FORMAT=json`

## 接入 Dockge

Dockge 默认从 `/opt/stacks/<名称>/compose.yaml` 读取栈。把本项目的 compose 放到该目录即可自动出现在 Dockge 面板。

只跑后端的栈示例：

```yaml
services:
  colanwrite:
    image: colanwrite:latest
    build:
      context: /opt/colanwrite
      dockerfile: Dockerfile
    container_name: colanwrite
    restart: unless-stopped
    command: ["node", "--experimental-strip-types", "scripts/serve-full.ts", "--no-static"]
    ports:
      - "127.0.0.1:8843:8443"
    env_file:
      - ./colanwrite.env
    environment:
      PORT: "8443"
      COLANWRITE_DISCOVERY: "0"
    volumes:
      - /opt/colanwrite/packages/server/certs:/app/packages/server/certs:ro
      - /opt/colanwrite/packages/server/data:/app/packages/server/data
```

要点：

- `colanwrite.env` 保存 `ADMIN_TOKEN` 与 `LOG_LEVEL`，权限 600，不要提交
- 数据目录建议直接绑定原 `packages/server/data`，迁移时先 `chown -R 1000:1000`
- 证书目录只读挂载；私钥权限需让容器内 UID 1000 可读（`root:1000 640`）
- 只绑回环，由宿主机 Nginx 继续代理到 `127.0.0.1:8843`
- 从 systemd 切换前先 `systemctl stop/disable colanwrite`，避免端口冲突
- Dockge 刷新后可在列表看到 `colanwrite` 栈，可执行 start/stop/update
