# 工作流 B · 传输与服务端（历史归档）

> **历史归档，不再维护为现行契约或状态源。** 文中的 REST 表、`/api/info` 样例、身份 token/CORS 描述与待办状态记录的是当时快照；现行接口以 `packages/shared/src/` 与 `packages/server/src/` 源码、[decisions.md](../decisions.md) 为准，详见 [plan/README.md](./README.md)。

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
| GET | `/api/join/:code` | 统一短码解析：`{kind:'room', code, title, hasPassword, closed}` / `{kind:'collect', code, title}` / `{kind:'enroll', code, title}`；不返回列定义/名单/凭证，未知 404、非法 400 |
| POST | `/api/enroll/systems` | 创建选课系统 `{title, courses?}` → 201 `{system, ownerToken}`；仅此响应返回一次创建者凭证，服务端只存摘要 |
| GET | `/api/enroll/systems/:id/public` | 脱敏公开快照 `{state}`：`system` 含生命周期 `phase/startAt/startedAt/closedAt`，课程容量/已选/剩余/版本，无名单；未开始/已结束仍可查看课程；带有效 `Authorization: Bearer <identityToken>` 时 `viewer` 仅含本人选课状态，无效 token 返回 401 `IDENTITY_REQUIRED` |
| POST | `/api/enroll/systems/:id/identify` | 预留身份识别 `{studentId, displayName?, credential?}` → 委托可注入 `EnrollIdentityVerifier`；成功返回短期内存 `identityToken` 与身份信息 |
| POST | `/api/enroll/systems/:id/enroll` / `/drop` | `{courseId, identityToken, nonce}`；学号只从 token 解析（忽略请求体 `studentId`），缺失/失效 token 返回 401；业务失败 FULL/DUPLICATE/NOT_ENROLLED/NOT_STARTED/CLOSED 等返回 200，非法/NONCE_REUSED 400，不存在 404 |
| GET | `/api/enroll/systems/:id/admin` | 仅创建者 Bearer；完整管理快照（含完整 roster 与课程定义） |
| POST | `/api/enroll/systems/:id/courses` | 仅创建者；添加课程 `{id,title,capacity}` → 201 `{course}`，重复 409 |
| POST | `/api/enroll/systems/:id/courses/:cid/update` / `/remove` | 仅创建者；编辑标题/容量（容量不得低于已选人数）或移除空名单课程，冲突 409，不存在 404 |
| POST | `/api/enroll/systems/:id/start` | 仅创建者 Bearer；手动开始选课（`pending→open`，已开始幂等，已结束 409），返回 `{system}` 并广播 |
| POST | `/api/enroll/systems/:id/schedule` | 仅创建者 Bearer；`{startAt: number\|null}` 设置/取消定时开始（仅 `pending` 且 `startAt` 必须晚于当前时间；到点自动开放并广播），返回 `{system}` |
| POST | `/api/enroll/systems/:id/close` | 仅创建者 Bearer；关闭选课（`pending/open→closed`，幂等但不可重新开始），返回 `{system}` 并广播 |
| POST | `/api/enroll/systems/:id/delete` | 仅创建者 Bearer；删除整个系统（含课程、名单、nonce、内存身份 token）并关闭该系统的 `/enroll-ws` 订阅；不存在 404 |
| GET | `/api/admin/rooms` | 需管理令牌；返回 `{rooms, collectForms, enrollSystems, stats, runtime}`，应用摘要不含凭证/名单/行数据，旧版存档带 `hasOwner:false` |
| DELETE | `/api/admin/collect-forms/:id` | 需管理令牌；按表单队列删除收集表并清理全部分片 `.ydoc` 与连接，持久化失败 503 |
| DELETE | `/api/admin/enroll-systems/:id` | 需管理令牌；按系统队列删除选课系统并断开实时订阅，清理 `enroll.json` 中系统与 nonce，持久化失败 503 |
| GET | `/api/forms` | 固定 403：收集表列表默认仅创建者可见（改由本机创建记录/短码访问） |
| POST | `/api/forms` | 创建收集表 `{title, columns}` → 201 `{form, ownerToken}`；服务端分配短码/列 ID（c1…）并只存凭证摘要 |
| GET | `/api/forms/:id/public` | 填写者最小表头 `{form: {id,title,columns}}`（无分片数、无行、无汇总） |
| POST | `/api/forms/:id/responses` | 填写者提交 `{answers, author?}`；服务端校验、串行分配分片并经 Hocuspocus `DirectConnection` 写入 Y.Doc → 201 `{ok,responseId,createdAt}` |
| GET | `/api/forms/:id` | 仅创建者 Bearer；表定义 `{form}` |
| GET | `/api/forms/:id/shards` | 仅创建者 Bearer；`{ formId, shardCount, shards: [{index, docName, rows}] }`，行数来自活跃文档或 `.ydoc` |
| POST | `/api/forms/:id/shards/next` | 仅创建者 Bearer；`{afterIndex}` 并发安全地共享/新增下一分片；过期索引返回 409 + 当前 `shardCount` |
| GET | `/api/forms/:id/summary` | 仅创建者 Bearer；服务端跨全部分片汇总（总行数、填写人数、数字和/均值、选项计数、时间范围） |

> 旧的全局 `/api/enroll` 与 `POST /api/enroll/drop` 已移除（返回 404）；选课/退课统一走系统短码路由。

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
| `/collab` | Hocuspocus 协同通道（收集表分片文档走同一通道，文档名为 `collect-<短码>-shard-<n>`） |
| `/signaling` | y-webrtc 信令（`subscribe`/`unsubscribe`/`publish`/`ping`） |
| `/enroll-ws?system=<短码>` | F15 选课系统脱敏公开快照广播：必须带有效系统短码（缺失/未知 404），连接即发 `enroll-state`，仅向同系统连接广播成功变更（`viewer:null`、无名单/他人学号）；不接收客户端写消息。路径独立于页面 `/enroll` |

### 命名规则（三线共用）

**文档名 = 短码**。曾用 `room-${code}` 前缀，
导致注册表键与前端标识不一致、在线人数永远为 0，已统一。

收集表分片文档名 = `collect-<收集表短码>-shard-<n>`，属于受管的 `collect-*` 命名空间：
只允许已登记且 `n < shardCount` 的分片通过协同鉴权；不进入房间注册表、不统计在线人数、
不受房间关闭/口令逻辑与孤儿文档回收影响。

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
- [x] **F15 名额裁决服务（多系统 + 隐私默认）**：`enroll.ts` 按选课系统 Promise 串行队列原子判定 `used < capacity && !roster.includes`，每系统独立课程/名单/版本；nonce 幂等缓存按 `${systemId}:${nonce}` 隔离（每系统上限 2000、TTL 24h、持久化，加载跳过过期条目），成功变更先原子写 `enroll.json`（v2）再广播；持久化失败回滚内存/名单/nonce 并返回 503；`ownerHash` 摘要校验创建者管理接口；公开快照/WS 只发容量与本人状态，完整名单仅 admin 接口；`EnrollIdentityVerifier`/`LocalPlaceholderIdentityVerifier` 预留身份识别接口，`identityToken` 仅内存 TTL 2h 绑定系统；v1 数据迁移为隐藏存档 `ARCH24`
- [x] **F14 收集表服务端（默认私有）**：`forms.ts` 校验标题/列定义（最多 20 列、选项去重且最多 20 个）并分配 `c1…` 列 ID，持久化 `forms.json`（v2 + `ownerHash`，原子替换、失败回滚）；公开仅表头 + HTTP 响应提交（复用单元格校验、串行分片、`appendCollectRow` DirectConnection 写入）；创建者接口 Bearer 鉴权；分片分配协议并发安全；`collect-rows.ts` 读取活跃 Hocuspocus 文档并回退 `.ydoc`；服务端跨片汇总；旧 v1 表单成为不可访问存档

- [x] **选课生命周期**：`enroll.json` v2 系统记录持久化 `phase/startAt/startedAt/closedAt`（缺字段旧 v2 兼容为 `open`，新系统默认 `pending`）；新增创建者 `POST /api/enroll/systems/:id/{start,schedule,close}`，按系统队列原子持久化并广播；250ms 扫描到点自动开始（失败回滚下轮重试，服务关闭清理定时器）；`enroll`/`drop` 在未开始/已结束返回 `NOT_STARTED`/`CLOSED`，公开快照始终可查看课程、结束后可凭身份查看本人结果
- [x] **统一短码与后台应用管理**：`/api/join/:code` 统一解析文档房间/收集表/选课系统；文档房间、收集表、选课系统分配短码时跨命名空间避让；`/admin` 列表纳入 `collectForms`/`enrollSystems` 摘要，并支持 `DELETE /api/admin/collect-forms/:id` 与 `DELETE /api/admin/enroll-systems/:id`；收集表删除经 Hocuspocus `dropDocument` 抑制延迟落盘、卸载文档并清理全部分片 `.ydoc`；选课系统删除清理 nonce/身份 token 并关闭对应 `/enroll-ws` 连接；新增创建者 `POST /api/enroll/systems/:id/delete`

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
- [x] 后续若频繁出现替换失败，记录服务端错误码及发生时间，再结合 Windows 文件句柄工具定位具体占用者。保留单进程独占数据目录的限制。（2026-12-18：错误日志统一补充 `code`/`syscall`，收集表与选课持久化失败记录结构化事件。）

- [x] **UDP 通告的客户端接收**：`npm run discover` 被动接收通告，启动终端打印大厅二维码
- [x] 同一局域网两台设备验证通告、扫码、短码兜底和 P2P 退场（2026-12-18 用户真机复测通过：UDP 通告/扫码进房、短码手输兜底、P2P 等「已同步」后关服务继续协同、只读观察者，五项均正常）
- [x] **多实例部署约束**：当前仅支持单进程独占房间登记、文档目录与全部内存状态；已在部署/运维文档明确单实例约束，不提供多实例共享状态方案（2026-12-18）
- [x] **服务能力声明（F16）**：`GET /api/info` 与 `/api/health` 在所有模式可用；UDP 通告扩展仍待做
- [x] HTTP/2 或 WebSocket 压缩（大文档时节省带宽）：三个 WebSocket 端点（`/collab`、`/signaling`、`/enroll-ws`）启用 per-message-deflate（RFC 7692），默认开启、`WS_COMPRESSION=0` 可关闭（2026-12-18）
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
- 2026-12-17 · Claude · [契约变更] 新增 F14/F15 服务端：`GET/POST /api/enroll`、`POST /api/enroll/drop`、`GET /enroll-ws` 升级路径（广播只读快照，页面上是 `/enroll` 避免冲突）；`GET/POST /api/forms`、`GET /api/forms/:id`、`GET /api/forms/:id/shards`、`POST /api/forms/:id/shards/next`、`GET /api/forms/:id/summary`。收集表分片文档 `collect-<短码>-shard-<n>` 纳入 Hocuspocus 受管命名空间（`mustExist`），不污染房间注册表/孤儿回收/在线人数。权限：名额与分片权威状态均为单实例；`forms.json` / `enroll.json` 均原子落盘失败回滚，接口 503。新增 9+2 条 F15、5+2 条 F14 服务端/API/WS 测试，全量 296 测试、typecheck 与无头 Edge 冒烟通过。 · feature

- 2026-12-17 · Claude · [契约变更] F14/F15 隐私默认与多系统改造：停用全局 `/api/enroll`，新增 `/api/enroll/systems`、`/systems/:id/{public,identify,enroll,drop,admin,courses,courses/:cid/update,courses/:cid/remove}`；WS 改为 `/enroll-ws?system=<短码>` 按系统广播脱敏公开快照；`EnrollIdentityVerifier` 可经 `StackOptions.enrollIdentityVerifier` 注入，默认 `LocalPlaceholderIdentityVerifier`（provisional）。收集表创建返回一次性 `ownerToken`，公开接口仅 `/api/forms/:id/public` 与 `/responses`，其余 owner API 需 Bearer；`forms.json`/`enroll.json` 升级 v2 保存 `ownerHash` 摘要，旧 v1 成为隐藏存档；Hocuspocus 收集表口令改走 `ownerHash`，无凭证遗留哨兵拒绝。新增/重写 12 条 enroll 服务、4 条 enroll HTTP/WS、5 条客户端乐观合并测试，全量 303 测试、typecheck、`build:client` 与无头 Edge 新功能冒烟通过。

- 2026-12-17 · Claude · [契约变更] 统一短码入房与后台应用管理：新增 `GET /api/join/:code`（房间/收集表/选课系统统一解析）；新增 `POST /api/enroll/systems/:id/delete`、`DELETE /api/admin/collect-forms/:id`、`DELETE /api/admin/enroll-systems/:id`；`GET /api/admin/rooms` 扩展 `collectForms`/`enrollSystems`/`stats.collectForms`/`stats.enrollSystems`；跨类型短码分配互相避让；收集表删除与提交共用队列并经 `dropDocument` 清理全部分片文档；选课系统删除清理 nonce/身份 token 并关闭 `/enroll-ws` 连接。新增 2 条服务端集成测试与 3 条客户端解析测试，全量 308 测试、typecheck、`build:client` 与无头 Edge 冒烟通过。

- 2026-12-17 · Claude · [契约变更] 选课生命周期与定时/手动开始关闭：`EnrollSystem` 增加 `phase/startAt/startedAt/closedAt`；`GET /public` 始终返回课程，未开始/已结束返回 `system.phase`；`POST /enroll|drop` 新增业务失败 `NOT_STARTED`/`CLOSED`；新增 `POST /api/enroll/systems/:id/{start,schedule,close}`（创建者 Bearer）。`EnrollService` 250ms 扫描到点自动开始并广播/持久化，重启恢复；`enroll.json` 保持 v2 兼容旧记录（缺字段按 `open`）。学生端未开始/结束禁用操作并展示阶段横幅，结束后显示个人选课结果；管理后台增加状态卡片、手动开始、定时保存/取消、关闭确认。新增生命周期服务/API/客户端单测共 5 条，全量 313 测试、typecheck、`build:client` 与无头 Edge 生命周期冒烟通过。

- 2026-12-17 · Claude · [契约变更] 学生标识正则规则、XLSX 导出与本地 MCP：`EnrollSystem` 增加 `studentIdPattern/studentIdHint`（整串匹配、≤120/80 字符、旧数据默认回退、`setStudentIdRule` 仅在变化时持久化/广播），`identify` 与 verifier 返回学号校验规则、`drop` 不重验新规则以保留旧名单退课；新增 `POST /api/enroll/systems/:id/identity-config` 与 `GET .../export.xlsx`（选课/收集表）owner 鉴权，`shared/src/xlsx.ts` 零依赖 STORED ZIP+OOXML 生成器与 `server/src/excel-export.ts`；新增 `packages/mcp` 零依赖 stdio JSON-RPC 服务（`npm run mcp`，支持 CA、owner 映射、导出落盘）。新增规则/导出/MCP 测试，全量 326 测试、typecheck、`build:client` 通过；文档见 `docs/decisions.md` ADR-017、`docs/mcp.md`、`docs/excel-export.md`、`docs/optimization-roadmap.md`。

- 2026-12-18 · Claude · [契约变更] WebSocket 压缩：新增 `wsCompression.ts`，`/collab`（经 Hocuspocus `websocketOptions`/crossws 适配器）、`/signaling`、`/enroll-ws` 默认启用 per-message-deflate（阈值 1024 字节，双向无上下文接管，并发压缩上限 10），`WS_COMPRESSION=0|false|off|no|disabled` 或 `StackOptions.wsCompression` 可关闭；`/api/info` 的 `capabilities` 新增 `websocketCompression`。新增 4 条测试覆盖配置解析、信令/选课/协同握手协商、大负载压缩往返与关闭开关。 · feature
- 2026-12-18 · wula-Jin · 真机复测通过（用户）：局域网同网段手机 + 电脑验证 1.1–1.5 五项（`npm run discover` 通告/大厅二维码、扫码进房、短码手输兜底、P2P 退场、只读观察者），全部正常；B 线「跨设备验证」进行中项清零，仅剩「多实例部署」未开始（名额与收集表为单实例权威的已知限制）。 · test
