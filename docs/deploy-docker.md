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

换网络或公网 IP 后，在宿主机重新执行 `npm run cert`，再 `docker compose restart`。
私钥不要打进镜像，也不要提交仓库。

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

## 只启动后端

页面由 Cloudflare Pages 等静态站提供时，可以让容器不提供静态页：

```yaml
services:
  colanwrite:
    command: ["node", "--experimental-strip-types", "scripts/serve-full.ts", "--no-static"]
```

前端用 `?server=https://<主机IP>:8843` 指向后端（或经 Nginx 的 443）。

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
