# 运维手册

日常启动、数据、日志与管理令牌。首次部署见 [deploy-server.md](./deploy-server.md)。

## 一键脚本

| 脚本 | 平台 | 作用 |
| --- | --- | --- |
| `start.cmd` | Windows | 检查依赖/证书/构建；缺 Node 时可下载便携版，然后启动完整服务 |
| `start.cmd p2p` | Windows | 以方案 A（P2P，仅信令）启动 |
| `start.sh` | Linux/macOS | 同上；支持 `--no-build`、`--admin-token=值` |
| `start.sh p2p` | Linux/macOS | P2P 模式 |
| `start-backend.sh` / `start-backend.cmd` | Linux / Windows | 只启动后端（API + 协同 + 信令） |
| `stop.cmd` / `stop.sh` | Windows / Linux | 停止服务并清理端口 |
| `rebuild.cmd` / `rebuild.sh` | Windows / Linux | 重新构建前端 |

Linux/macOS 首次使用先加执行权限：

```bash
chmod +x start.sh stop.sh rebuild.sh
```

启动时会提示输入管理令牌，直接回车则自动生成。`stop.sh` 默认只结束
`node ... serve-full/p2p` 进程；端口被其他程序占用时需显式加 `--force`。

## 只启动后端

页面放在 Cloudflare Pages 等静态站时，本机只需要 API、协同和信令：

```bash
npm run dev:backend        # 不构建、不提供静态页
./start-backend.sh         # Linux/macOS
start-backend.cmd          # Windows
start.cmd backend          # 也等价
```

如果只需要 P2P 握手（没有页面、房间 API 与协同服务）：

```bash
npm run dev:signal
```

此时只有 `/signaling` 可用，`/api/*` 返回 404。
前端用 `?server=https://<主机IP>:8443` 或大厅「服务端」面板指向后端。
后端仍使用 HTTPS，页面与后端都必须是 `https/wss`，否则会被混合内容规则拦截。

## 端口与进程

```bash
npm run stop                  # 停止占用 8443 的服务
PORT=8447 npm run stop        # 停止指定端口
PORT=8443,8447 npm run stop   # 一次停止多个端口
PORT=8444 npm run dev:full    # 换端口启动
```

前端独立开发（热更新）：

```bash
npm run dev:client   # Vite 开发服务器，API、协同与信令转发到本机 8443
```

注意：只开 `dev:client` 不能提供协作服务，多人联调要用 `dev:full`。

## 数据与备份

完整服务默认把数据写到 `packages/server/data/`：

- `rooms.json`：房间短码、标题、口令摘要、房主凭证摘要、关闭状态
- `<短码>.ydoc`：Yjs 文档快照

重启后恢复登记与正文，在线人数从零统计。备份时先停服，再复制整个目录。
`COLANWRITE_DATA_DIR` 可指定独立目录，不要让多个实例共写。

Windows 上文件被短暂占用时，注册表保存会重试原子替换（最多约 150ms）。
持续失败会保留旧文件并回滚内存修改，接口返回 503；不要把失败的操作当成已保存。

## 服务能力声明

`GET /api/info` 无需鉴权，任何模式下可用：

```bash
curl -sk https://<主机>:8443/api/info
```

返回服务名、协议版本、版本号、运行模式、能力与端点：

```json
{
  "service": "colanwrite",
  "protocol": 1,
  "version": "0.1.0",
  "mode": "signaling",
  "capabilities": {
    "static": false,
    "collab": false,
    "signaling": true,
    "rooms": false,
    "roomPassword": false,
    "readonly": false,
    "persistence": false,
    "export": ["md", "html", "pdf"]
  },
  "endpoints": {
    "info": "/api/info",
    "health": "/api/health",
    "api": null,
    "collab": null,
    "signaling": "/signaling"
  }
}
```

- `mode`：`full` / `backend` / `p2p` / `signaling`
- `/api/health` 与 `/api/info` 始终可用
- 房间 API 只在 `rooms: true` 时提供
- 不会返回房间、在线人数、令牌、口令或磁盘路径
- 前端 `/status` 会展示这些能力；当 `collab: false` 时，编辑页自动使用 P2P 并禁用服务器模式切换

## 日志

默认写 stdout，错误写 stderr：

```bash
LOG_LEVEL=debug npm run dev:full   # error | warn | info | debug（默认 info）
LOG_FORMAT=json npm run dev:full   # text | json（默认 text）
```

主要 scope：

- `app.audit`：建房、关房、改名、删除（actor=owner/admin）
- `app.auth`：鉴权通过、口令错误、房间关闭/不存在、限流封禁
- `app.api` / `app.http`：管理令牌失败、凭证失败、非法请求、静态资源异常
- `app.signaling` / `app.discovery` / `app.store`：连接、心跳、UDP 通告、存储重试

日志不会记录口令、令牌、正文或请求体。未做文件轮转，建议交给 journald/syslog 或外部日志系统；
公网部署仍保留 Nginx access log。

## 管理令牌

`/admin` 可以关闭任意房间，令牌必须保管好。默认随机生成并打印一次，也可以固定：

```bash
ADMIN_TOKEN=my-long-admin-token npm run dev:full
npm run dev:full -- --admin-token=my-long-admin-token
```

- 长度 8–128
- 启动参数不合法会直接退出
- 环境变量过短会打印 `app.admin token-too-short` 并退回随机令牌
- 不要把令牌提交到仓库

## Tailscale 管理入口

当前后端只提供 P2P 信令，没有房间 API 与 `/admin`，因此 Tailscale 的 `:8088` 管理入口已移除。
服务器管理继续使用 Dockge（`:5001`）与 DPanel（`:8807`）。

## 局域网发现

服务端每 3 秒通过 UDP 41234 广播大厅和最多 10 个房间的预览。

```bash
npm run discover                 # 等待 7 秒接收通告
COLANWRITE_DISCOVERY=0 npm run dev:full   # 关闭通告
```

收不到通告时，用二维码或手动输入短码，不影响协作。
