# 工作流 B · 传输与服务端

> **主责**：TLS 单端口复用、Hocuspocus 挂载、自建信令、房间 API、局域网通告
> **主目录**：`packages/server/`、`scripts/`
> **分支**：`stream-b`

---

## 1. 职责边界

### 属于本线

- `packages/server/src/stack.ts` — 单端口服务，承载页面/collab/signaling/api
- `packages/server/src/collab-factory.ts` — Hocuspocus 挂载、持久化、连接数
- `packages/server/src/signaling.ts` — 自建 wss 信令
- `packages/server/src/room.ts` — 短码与房间注册表
- `packages/server/src/http-api.ts` — REST 接口
- `packages/server/src/discovery.ts` — UDP 局域网通告
- `packages/server/src/tls.ts` — 证书
- `scripts/*` — 启动器与工具

### 不属于本线

- `packages/shared/src/provider/*` — 归 A
- `packages/client/*` — 归 C
- 但 `http-api.ts` 的接口形状属于**公共契约**，改动需通知 C

---

## 2. 接口约定（公共契约）

### REST 接口

| 方法 | 路径 | 返回 |
| --- | --- | --- |
| GET | `/api/health` | `{ ok: true, ts }` |
| GET | `/api/info` | 服务身份、协议版本、能力与端点；无需鉴权 |
| GET | `/api/lan-addresses` | 本机同源访问，返回非回环 IPv4 列表（`addresses`）、带网卡名的 `entries` 与证书未覆盖的地址 `missing` |
| GET | `/api/rooms` | `{ rooms: RoomSummary[] }` |
| POST | `/api/rooms` | `{ code, name, title }`（201） |
| GET | `/api/rooms/:code` | `{ code, name, title, users }` |

```ts
interface RoomSummary {
  code: string       // 6 位短码，即文档名
  title: string
  users: number      // 实时在线人数
  updatedAt: number
}
```

### WebSocket 路径

| 路径 | 用途 |
| --- | --- |
| `/collab` | Hocuspocus 协同通道 |
| `/signaling` | y-webrtc 信令（`subscribe`/`unsubscribe`/`publish`/`ping`） |

### 命名规则（三线共用）

**文档名 = 短码**。曾用 `room-${code}` 前缀，
导致注册表键与前端标识不一致、在线人数永远为 0，已统一。

---

## 3. 已完成

- [x] 单端口 TLS 复用（页面 + `/collab` + `/signaling` + `/api`）
- [x] Hocuspocus 挂载（转发 `request` 与 `upgrade`）
- [x] **自建 wss 信令**（官方 `bin/server.js` 写死 http，无 TLS）
- [x] 服务端文档持久化（`onStoreDocument` / `onLoadDocument` 落盘）
- [x] 房间注册表与短码分配（防碰撞、空闲回收）
- [x] 实时在线人数（`connected` / `onDisconnect` 钩子上报连接数）
- [x] 证书生成与自动续签：本地 CA（`ca.pem`）长期保留，服务器证书 SAN 覆盖本机全部 IPv4、`localhost`、`127.0.0.1`、主机名与 `PUBLIC_HOST`；换 IP 时启动及运行期间（默认 15s 检查、异步生成密钥、热替换 TLS 上下文）自动用同一 CA 重签；外部证书不覆盖；支持 `COLANWRITE_CERT_DIR`
- [x] 启动自检（端口占用 / 缺证书 / 缺构建，给可操作提示）
- [x] `stop` 脚本（支持多端口）
- [x] Windows 一键启停（`start.cmd` / `stop.cmd` / `rebuild.cmd`）
- [x] **只读观察者强制执行**：在 `connectionConfig.readOnly` 上写入权限；ws 实测 `ro:` scope 为 `readonly`，同步写入不落库。注意当前 Hocuspocus 版本不能只返回 `{ readOnly: true }`

## 4. 跨源部署支持（B 线相关）

前端可托管在静态站（Cloudflare Pages 等），协同服务在另一台机器上。
这要求服务端满足：

| 需求 | 现状 |
| --- | --- |
| API 允许跨源 | ✅ `Access-Control-Allow-Origin: *` 已配置 |
| WebSocket 允许跨源 | ✅ WSS 不受 CORS 限制 |
| 证书受浏览器信任 | ✅ 本地 CA 导入信任库一次后，换 IP 自动重签服务器证书（CA 不变）；外部证书由部署方维护 |

**注意**：`Access-Control-Allow-Origin: *` 只适合无凭据的公开接口。
以后接入鉴权（F12 只读观察者）时，必须改为按 Origin 白名单返回，
否则带凭据的跨源请求会被浏览器拒绝。

## 5. 待办

- [x] 排查 Windows 偶发 `EPERM`。2026-12-13 使用独立进程持有目标文件，复现 `rename` 权限错误。增加仅限 Windows 替换步骤的有限重试，短锁释放后同次保存可恢复，持续失败仍回滚。历史故障的具体占用进程未能追溯。
- [ ] 后续若频繁出现替换失败，记录服务端错误码及发生时间，再结合 Windows 文件句柄工具定位具体占用者。保留单进程独占数据目录的限制。

- [x] **UDP 通告的客户端接收**：`npm run discover` 被动接收通告，启动终端打印大厅二维码
- [ ] 同一局域网两台设备验证通告、扫码、短码兜底和 P2P 退场
- [ ] **多实例部署**：目前仅支持单进程独占房间登记与文档目录
- [x] **服务能力声明（F16）**：`GET /api/info` 与 `/api/health` 在所有模式可用；UDP 通告扩展仍待做
- [ ] HTTP/2 或 WebSocket 压缩（大文档时节省带宽）
- [x] 优雅退出（等待 `onStoreDocument` 落盘，回收空闲连接）

### 服务能力声明（已实现）

目标：服务端能明确说明"提供什么"，而不是靠客户端猜。用于前端能力降级、部署检查、
Docker / 监控探针，以及第三方工具发现。

```http
GET /api/info
```

```json
{
  "service": "colanwrite",
  "protocol": 1,
  "version": "0.1.0",
  "capabilities": {
    "static": true,
    "collab": true,
    "signaling": true,
    "rooms": true,
    "password": true,
    "readonly": true,
    "export": ["md", "html", "pdf"]
  },
  "endpoints": {
    "api": "/api",
    "collab": "/collab",
    "signaling": "/signaling"
  }
}
```

约束：

- 无需鉴权，但绝不能包含管理令牌、房间口令、在线人数、磁盘路径
- `static` 反映是否由本进程提供页面；`--no-static` 时为 `false`
- `export` 只声明前端支持的能力，不代表服务端生成文件
- 旧服务端返回 404 时，客户端按基础能力运行
- `/api/health` 保持最小响应，监控探针不要依赖能力字段
- UDP 通告可追加 `protocol` 与 `capabilities`，但报文长度仍需受限

验收：完整模式、`--no-static`、P2P 模式分别返回一致且正确的能力；重启后版本稳定；
`npm run discover` 能显示协议版本；日志中不出现敏感字段。

---

## 6. 关键约束（踩过的坑）

| 约束 | 说明 |
| --- | --- |
| **必须用 CJS 加载 Hocuspocus 与 Yjs** | 见下方详述 |
| **HTTPS 页面不能连 `ws://`** | 必须 `wss://`（`ws://localhost` 例外） |
| **证书需被系统信任** | 否则 Service Worker 注册失败 |
| **端口占用要主动清理** | 已内置自检，但仍需 `npm run stop` |
| **API 绝不进 Service Worker 缓存** | 已在 `vite.config.ts` 的 denylist 中 |

### 为什么必须用 CJS

```ts
// collab-factory.ts 中的正确写法
const require = createRequire(import.meta.url)
const { Server } = require('@hocuspocus/server')
const Y = require('yjs')
```

`@hocuspocus/server` 同时提供 CJS 与 ESM 入口。混用会加载两份 Yjs，
产生两个不同的 `Y.Doc` 类，导致 `instanceof` 失效与隐蔽异常。
实测表现为启动时打印 `Yjs was already imported` 警告。

同理，服务端不要从 `@colanwrite/shared` 主入口导入
（会连带加载浏览器端的 provider 代码与 ESM Yjs），
只导入 `@colanwrite/shared/protocol`。

---

## 7. 验证方法

```bash
npm run typecheck
npm test
npm run stop && npm run dev:full
```

启动后应**没有** Yjs 重复导入警告。然后：

```bash
curl -sk https://127.0.0.1:8443/api/health
curl -sk https://127.0.0.1:8443/api/rooms
```

在线人数验证：三个浏览器进入同一房间，`users` 应为 3；关闭其一应降为 2。

---

## 8. 进度日志

2026-12-13 · LH · Windows 注册表原子替换遇到 EPERM、EACCES、EBUSY 时，复用已刷盘临时文件，按 10、20、40、80ms 最多重试四次。明确的永久错误及目录目标直接失败。保留旧文件、内存回滚和 HTTP 503，终端补充系统错误码。同步等待合计最多 150ms，实际请求时间另含 I/O 与调度。已有短锁、持续锁和故障注入验证。

2026-12-13 · LH · 注册表改为直接读取，仅 ENOENT 视为尚未创建。读取权限失败会阻止初始化，避免覆盖为新空表。新增八项确定性回归，完整测试 163 项通过。

> 追加记录，不要删除历史。

- `2026-11 · 单端口复用、Hocuspocus、自建信令、房间 API 完成` · 初始实现
- `2026-11 · 修复在线人数永远为 0：接入连接数钩子，统一文档名为短码` · bugfix
- `2026-11 · 统一 CJS 加载，消除 Yjs 双实例警告` · bugfix
- `2026-11 · 新增启动自检、stop 脚本、Windows 一键启停` · tooling
- `2026-11 · 连接即自动注册房间，直接通过 URL 进入的房间也会出现在列表` · bugfix
- `2026-11 · [配合契约变更] 确认跨源部署下 CORS 已满足；
  记录"鉴权接入时需改为 Origin 白名单"的待办` · docs
- `2026-11 · 修复只读权限未生效：直接写入 connectionConfig.readOnly；实测 ro 用户写入不落库` · bugfix
- 2026-12-12 · LH · [契约变更] 新增 `GET /api/lan-addresses`，仅本机直连的同源页面可读 `{ addresses: string[], missing: string[] }`。missing 列出本机证书未覆盖的地址。原房间接口不变。
- 2026-12-12 · LH · 完整服务启用房间索引原子保存和恢复。独立目录实测两次重启，标题、正文、口令、归属及关闭状态均保留。统一信号处理，回收未发出请求的预连接，退出后原端口可重新使用。通告接收已通过本机回环测试。
- 2026-12-12 · LH · 沿用 `36007d5` 的 `connectionConfig.readOnly` 鉴权方式。新增 WS 集成测试，验证观察者写入被拒绝后仍能接收编辑者的修改。
- 2026-12-12 · LH · [契约变更] WS 使用共享的口令前缀转义规则。`/signaling?announceFirst=1` 让发出首条公告的订阅者开始接收广播，防止同时入房时双方都发起 WebRTC 协商。未带此参数的普通订阅行为不变。
- 2026-12-13 · 计划：新增 `GET /api/info` 服务能力声明，UDP 通告附加版本与能力 · plan
- 2026-12-13 · 实现 `GET /api/info` 与多模式能力字段（full/backend/p2p/signaling）；`/api/info`、`/api/health` 在仅信令模式也保留 · feature
- 2026-12-15 · [契约变更] 本地 CA + 自动续签：`ensureTlsMaterial` 首次创建 CA/服务器证书，启动或运行期间检测 SAN/有效期，换 IP 自动重签并热替换 TLS 上下文；外部证书不覆盖；启动检测 CA 信任状态并提示各平台导入命令；密钥改为异步生成，Windows 原子替换有限重试；便携版证书目录通过 `COLANWRITE_CERT_DIR` 独立为 `certs/`。`/api/lan-addresses` 新增 `entries: { address, name }[]`（保留 `addresses`）。新增测试覆盖外部证书、不可写目录、多网卡排序去重与热替换。 · feature
- 2026-12-15 · 启动输出为每个 IP 增加网卡识别名（`[以太网]` / `[Radmin VPN]` / `[Tailscale]`），`localIPv4Entries()` 供启动脚本、`/api/lan-addresses` 与邀请弹窗共用。 · feature
