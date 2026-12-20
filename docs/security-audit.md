# 安全审计记录

> 对房间与管理功能的系统性检查。每条都经过实测，不靠代码阅读推断。
> 标注「已修复」的项有对应回归测试。

---

## 一、已修复

### 1. GET 房间详情会创建房间（高危）

**现象**：管理员删除某房间后，任何人 `GET /api/rooms/<短码>` 就能把它重建出来。

**实测**：

```
删除 924T9D → 200
GET /api/rooms/924T9D → 200（返回新房间）
管理列表含该码 → true，且 hasOwner: false
```

**影响**：产生「无主房间」——没有创建者凭证（创建者关不掉）、
没有口令，成为无法管理的孤儿记录。反复请求可无限堆积。

**根因**：详情接口用了 `registry.ensure(code)`，而 `ensure` 的语义是「取或创建」。

**修复**：改为 `registry.get(code)` 只查询；已关闭房间返回 410 而非 200。

**验证**：删除后 GET 返回 404，管理列表不再出现该码。

---

### 2. 删除房间不清理磁盘文件（中）

**现象**：`DELETE /api/admin/rooms/:code` 只从注册表摘掉记录，
`packages/server/data/<短码>.ydoc` 永久残留。

**实测**：写入 1015 字节后删除，文件仍在。

**影响**：

- 磁盘被悄悄占满（每房间约 1KB～数百 KB）
- 短码池为 31^6 ≈ 8.9 亿，虽难碰撞，但一旦复用会**恢复旧内容**

**修复**：删除时同步 `unlink` 文件，返回 `fileRemoved` 标记。

---

## 二、已确认安全（无需改动）

| 检查项 | 结果 |
| --- | --- |
| 管理接口无令牌 | 401 |
| 管理接口错误令牌 | 401 |
| 伪造 ownerToken 关闭他人房间 | 403 |
| 用其他房间的 token 关闭 | 403 |
| 已关闭房间重连 | denied |
| 已关闭房间不出现在公开列表 | 是 |
| ownerToken 泄露到列表/详情/管理接口 | 否 |
| 管理列表泄露口令摘要 | 否 |
| 管理列表泄露 ownerHash | 否 |
| 路径穿越 `/api/rooms/../../etc` | 400（短码校验拦截） |
| 超长标题 | 截断至 80 字符 |
| 请求体超过 1MB | 拒绝 |
| 无主房间直连（未走创建流程） | 拒绝（`ALLOW_ANON_ROOM` 默认关闭） |
| 大写路径 `/API/ADMIN` | 落到静态页回退，非真实绕过 |

---

## 三、已缓解项与剩余限制（2026-12-18 加固后）

### 1. 应用层限流（已补齐基础防护）

旧记录：连续 10 次错误管理令牌、错误房间口令均无应用层惩罚。现状态：

- 房间 WebSocket 口令错误已按 `IP|房间` 冷却（`AuthThrottle`，默认 5 次/60 秒 → 5 分钟）；
- 管理令牌失败按来源 IP 冷却（`ADMIN_MAX_FAILURES`/`ADMIN_WINDOW_MS`/`ADMIN_BLOCK_MS`），超限返回 429 + `Retry-After`；
- 房间创建者 close/title 与收集表/选课创建者接口失败按 `IP|资源` 冷却，选课 `identify` 失败按 `IP|系统` 冷却；
- 选课/收集表应用层接口使用令牌桶按动作限流（`RATE_LIMIT_*` 可调），同一资源 `.xlsx`/`.csv` 导出共用互斥；收集表单表有总行数上限，
  提交支持幂等令牌，识别与导出等输入有长度/大小上限。`.xlsx` 按 text/inlineStr 写入不生成公式；`.csv` 对文本值做公式注入防护（危险前缀前置单引号），
  导出仍只允许创建者 Bearer，并记录含 `format` 的实际写出字节审计。

**剩余限制**：所有限流/冷却状态仅在单进程内存中，重启清零且多实例不共享；NAT 后大量学生共享 IP 时阈值需按规模调整；
仍建议保留 Nginx `limit_req` 作为外层兜底；房间口令仍建议 8 位以上，管理令牌务必用 32 位以上随机串。

### 2. 管理令牌存在浏览器 localStorage（已改为 sessionStorage + 网络限制）

`/admin` 页面已改为仅把管理令牌保存在当前标签页 `sessionStorage`（旧 localStorage 记录自动迁移并清除），关闭标签页需重新输入；
同时应用层对 `/admin`、`/admin/*`、`/api/admin/*` 默认只允许内网/回环来源（经本机回环代理按 X-Forwarded-For 首段判定），
`ADMIN_ALLOW_PUBLIC=1` 才能显式放开；`/api/admin/*` 仍需管理令牌。

**剩余限制**：XSS 或恶意扩展仍可在标签页会话期间读取令牌；Nginx 侧的限制与管理入口隔离仍建议保留，公网入口优先走 VPN/Tailscale。

### 3. 身份识别、允许名单与创建者凭证

- 选课身份默认 verifier 在 `NODE_ENV=production` 下 fail-closed（未配置真实认证时拒绝识别），非生产使用占位实现；
  显式 `COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1` 可启用占位演示。真实 SSO/OIDC/SAML 需部署方通过 `enrollIdentityVerifier` 注入。
- 创建者可配置最多 2000 个学号的允许名单（仅管理接口可见，公开只暴露 `allowlistEnabled`），名单外学号识别被拒绝。
- 选课身份 token 改为无状态 HMAC-SHA256 签名（常量时间校验），绑定系统短码与 `instanceId`，服务重启后仍可校验；
  签名密钥保存在模式 `0600` 的 `enroll.identity-keyring.json`（不包含学号/token/短码），或使用 `COLANWRITE_ENROLL_IDENTITY_SECRET`
  固定密钥（不落盘密钥环）；过期、篡改、错系统、系统删除或同短码重建均拒绝。密钥环损坏拒绝启动，丢失后旧 token 失效。
  选课状态快照带 SHA-256 校验和，变更追加到 fsync 的 `enroll.wal`（校验和、残行截断、压实失败保留 WAL 可恢复），
  收集表元数据快照 `forms.json` 同样带校验和，变更追加到 fsync 的 `forms.wal`（按表单最小差异、残行截断、压实失败保留 WAL），
  持久化失败回滚内存并返回 503。
- 创建者凭证仍只在创建时返回一次并保存在用户浏览器；新增由当前持有者主动生成的一次性转移码（10 分钟、内存摘要保存、
  单次使用、兑换后轮换摘要使旧凭证失效），无后台绕过后门；转移码服务重启失效，原设备凭证已丢失时仍无法恢复。
- 正则配置改为更严格安全子集（拒绝反向引用/后行断言/Unicode 属性/嵌套量词/重复分支/过大重复等），但仍是保守启发式，
  不等同于完整 ReDoS 证明或 worker 超时隔离。

**剩余限制**：密钥环文件与固定密钥属于高敏感材料，备份/文件系统权限需按密钥保护；当前没有在线 HTTP 密钥轮换接口，
`rotateIdentityKey()` 需通过服务代码调用；共享 `COLANWRITE_ENROLL_IDENTITY_SECRET` 时可跨实例验证 token，但选课名额/状态仍不支持多实例共享。
学生端浏览器 `sessionStorage` 保存签名 token 直到过期/退出，XSS 或本机共用浏览器仍可能冒用期间的会话。

### 4. 房间列表公开

`GET /api/rooms` 无需鉴权，返回所有活跃房间的短码与标题。

**这是设计选择**（用于首页房间列表），但意味着攻击者能直接拿到短码，
只需爆破口令而非短码 + 口令。

**应对**：若房间都设了口令，短码泄露影响有限；
敏感场景可考虑关闭房间列表（需改前端）。

### 5. 关闭房间不清理磁盘

`close` 只标记状态，磁盘文件保留（设计上为了短时间内容错）。
只有 `remove` 才删文件。

**应对**：管理面板定期清理长期关闭的房间。

### 6. 审计日志（已实现应用层基础审计）

应用层已记录以下事件，默认写 stdout（error 写 stderr），设置 `LOG_FILE` 时可写入文件并按大小轮转：

- `app.audit`：建房、关房（创建者/管理员）、改名、删除、选课识别成功/失败（只记录 reason/provider/IP，不含学号或 credential）、
  收集表设置/列/单行修改与删除/压实、创建者凭证失败、一次性转移码签发与兑换
- `app.auth`：鉴权通过、口令错误、房间关闭/不存在、限流封禁
- `app.api`：管理令牌失败/冷却、管理入口来源拒绝、创建者凭证失败/冷却、应用层限流、导出占用、非法请求体、持久化失败
- 口令、令牌、转移码明文、正文、请求体、学号与认证票据一律不记录

**配置**：`LOG_LEVEL=error|warn|info|debug`（默认 `info`），`LOG_FORMAT=text|json`；
可选 `LOG_FILE` 文件输出与 `LOG_MAX_BYTES`/`LOG_MAX_FILES` 轮转（文件默认 `0600`，写失败回退 stderr）。
公网部署仍建议保留 Nginx access log，两者互补；也可继续交给 journald 或外部日志系统。

---

## 四、复现方式

```bash
# 1. 起服务
ADMIN_TOKEN=test12345678 npm run dev:full

# 2. 建房间并写入数据，然后删除
curl -sk -X POST https://127.0.0.1:8443/api/rooms \
  -H 'Content-Type: application/json' -d '{"title":"t"}'
# 删除（用返回的 code）
curl -sk -X DELETE https://127.0.0.1:8443/api/admin/rooms/<code> \
  -H 'Authorization: Bearer test12345678'

# 3. 验证磁盘文件已清理
ls packages/server/data/
```
