# 技术决策记录

本文件记录经过实测验证的关键决策，避免后续重复踩坑。完整论证见 [project.md](../project.md)。

## ADR-001：全栈 TypeScript

**决策**：前端、服务端、脚本统一使用 TypeScript。

**理由**：Yjs、y-protocols、TipTap、Hocuspocus、y-webrtc 均为 TS 原生实现，协同协议是私有二进制格式。
换语言意味着重写 YATA 算法与感知协议，不可行。

## ADR-002：抽象层 createProvider(mode)

**决策**：全部协作逻辑经由 `packages/shared/src/createProvider.ts`，UI 不直接接触底层 provider。

**理由**：两套 provider 的事件名与语义不同（Hocuspocus 的 status 是字符串枚举，
y-webrtc 的是布尔值），必须在适配器里归一化，否则切换模式时 UI 全面崩坏。

## ADR-003：证书必须被系统信任

**决策**：首次运行自动生成本地 CA（`ca.pem`）与由它签发的服务器证书；服务器证书 SAN 覆盖
本机所有 IPv4、`localhost`、`127.0.0.1`、主机名与 `PUBLIC_HOST`，并要求人工把 CA 导入信任库一次。
换 IP 时自动用同一 CA 重签服务器证书（运行期间也会热替换），客户端无需重新导入。

**理由**：实测确认——HTTPS 下若证书未被信任，`crypto.subtle` 可用但 **Service Worker 注册抛 SecurityError**，
PWA 离线能力完全失效。这是项目"服务器退场"叙事的前提，不能省。
校园网 DHCP 会让 IP 每次启动变化，如果每次重签都换一张自签名证书，就必须反复导入信任；
使用固定本地 CA 后，只需信任一次，之后 IP 变化对证书而言是透明的。

## ADR-004：自建 wss 信令

**决策**：不用 y-webrtc 官方 `bin/server.js`，自建 `packages/server/src/signaling.ts`。

**理由**：官方实现内部写死 `http.createServer`，无 TLS 选项。
而 HTTPS 页面禁止连接 `ws://`（混合内容），因此必须提供 `wss://`。
自建量为四种消息（subscribe/unsubscribe/publish/ping），成本低、可控。

## ADR-005：P2P 清空 STUN

**决策**：`peerOpts: { config: { iceServers: [] } }`。

**理由**：simple-peer 默认访问 `stun.l.google.com` 与 `stun.twilio.com`，
与"不依赖公网"目标冲突，且在无外网环境会拖慢建连。
实测确认局域网内清空 ICE 服务器后仍可直连（host candidate 足够）。

## ADR-006：P2P 测试必须用独立浏览器进程

**决策**：验收与测试一律用独立浏览器进程，不接受"同浏览器多标签"的结果。

**理由**：同浏览器的标签页通过 BroadcastChannel 直接通信，绕开 WebRTC。
表现为 `bcConns > 0` 且 `webrtcConns === 0`，会造成"P2P 成功"的假象。

## ADR-007：提供显式 reconnect()

**决策**：`CollabProvider.reconnect()` 为必需接口，实现为销毁重建。

**理由**：自动重连行为不可依赖。实测矩阵：

| 环境 | 服务端重启后自动恢复 |
| --- | --- |
| 浏览器 + wss | 通常可以 |
| 浏览器 + ws | 可以 |
| Node ws + 自签名 wss | **可能永久卡死** |
| Node ws + 明文 ws | 可以 |

由于存在卡死路径，接口上提供确定性的恢复手段，UI 在长时间 reconnecting 时自动兜底。

## ADR-008：名额类业务不走 CRDT

**决策**：选课、投票等有配额约束的功能，由服务端串行裁决，CRDT 只存展示数据。

**理由**：实测确认。容量为 1 时两人并发选课：
- `Y.Array` 追加 → 2 条记录（超额）
- `Y.Map` 学号为 key → 2 个 key（超额）
- `Y.Map` 计数器 +1 → 计数=1、名单=2（账实不符）

第三种最危险：双方本地都收到"成功"，合并后规则被静默破坏，且无法撤回已发出的提示。

## ADR-009：局域网发现放服务端

**决策**：服务端用 `dgram` 广播自身信息，客户端通过 `/api/rooms` 或扫码加入。

**理由**：浏览器没有任何 UDP / mDNS API，
"打开页面自动发现同网段用户"在纯前端不可能实现。原方案不可行，已替换。

## ADR-010：单端口复用

**决策**：一个 HTTPS 端口同时承载静态页、`/collab`、`/signaling`、`/api`。

**理由**：部署只需一个端口、一张证书，演示时少一个失败点。
Hocuspocus 内部自建 http 服务且无 https 选项，
解法是把它绑在内网回环随机端口，由外层 TLS 服务转发 `request` 与 `upgrade`。
实测确认两种模式在同一端口下均可正常工作。

## ADR-011：F15 名额状态单进程串行 + 原子持久化

**决策**：名额状态不进入 Yjs；由单进程内的 `EnrollService` 按**选课系统**（多系统，独立短码）维护 Promise 串行队列，
在队列内原子判定容量与名单，成功后同步原子写入 `enroll.json` 再广播快照。
nonce 幂等缓存按 `${systemId}:${nonce}` 隔离并随状态持久化（每系统上限 2000、TTL 24 小时，加载时跳过过期条目）。
写操作只走 HTTP；`/enroll-ws?system=<短码>` 只做只读**脱敏公开快照**广播（无名单、无他人学号，`viewer:null`，
按系统过滤客户端），路径刻意避开页面 `/enroll`。文件升级为 v2：每个系统保存 `ownerHash`；
旧版 v1 数据迁移为无凭证存档短码 `ARCH24`（`ownerHash:null`），默认不公开、不可管理。

**理由**：CRDT 无法表达"最多 N 个"的全局约束（见 ADR-008）。串行队列实现简单且并发安全；
把落盘放在广播之前，失败时回滚内存、名单与 nonce 并返回 503，客户端不会看到未持久化的成功。
`/enroll-ws` 若复用 `/enroll` 会与 SPA 页面路由/开发代理冲突。客户端用 pending 叠加 +
按课程 `version` 合并快照实现乐观展示与回滚，脱敏 WS 帧的 `viewer:null` 不覆盖本机身份状态；
传输层重试复用同一 nonce 保证网络重试幂等。
**限制**：多实例部署不共享名额，需单实例运行或未来外置共享存储。

## ADR-012：F14 收集表的列 ID、分片与汇总边界

**决策**：
- 列定义由服务端分配不可变 ID（`c1…`），元数据保存于 `forms.json`；数据行只存在分片 Y.Doc 的
  `Y.Array('rows')`（每行 `Y.Map`），避免元数据与行争用同一文档。
- 主分片 3000 行，追加分片目标 500 行（最多 1000 片）；分片文档名 `collect-<短码>-shard-<n>`。
- 分片分配走 `POST /api/forms/:id/shards/next`（`afterIndex`）：并发竞态时共享同一新分片，
  过期索引返回 409 + `shardCount` 让客户端刷新重试。
- 删除用 `_deleted` 墓碑而非物理删除；显示按 `_createdAt` 升序、`_id` 兜底，不信任 Y.Array 物理顺序。
- 客户端只按需懒加载分片（虚拟表格滚动到底部触发）；跨全部分片的汇总统计由服务端
  `/api/forms/:id/summary` 读取活跃文档或 `.ydoc` 完成，不要求客户端加载全部分片。
- `collect-*` 是受管 Hocuspocus 命名空间（`mustExist`）：仅登记表单且已开放的分片可连接，
  不进入房间注册表、在线人数、口令/关闭与孤儿回收逻辑。
- **默认私有（v2 更新）**：`forms.json` v2 每条记录增加 `ownerHash`（只存创建者 token 的 SHA-256 摘要）；
  创建响应是唯一一次返回明文 `ownerToken` 的时机，客户端仅存本机 `localStorage`。
  `GET /api/forms` 列表默认 403；创建者读取表定义、分片清单/分配、汇总均在服务端校验 `Authorization: Bearer <ownerToken>`。
  填写者只能访问 `GET /api/forms/:id/public`（只含 `id/title/columns`）和 `POST /api/forms/:id/responses`
  （服务端复用单元格校验、串行分配分片，经 Hocuspocus `DirectConnection` 写入 `rows`，返回回执）。
  Hocuspocus 协同连接的口令校验改用 `ownerHash`；旧 v1 无 `ownerHash` 的表单加载为遗留存档，
  使用不可匹配哨兵拒绝协同连接，且不可公开/管理。创建者管理视图强制服务器协同模式。

**理由**：列 ID 稳定可避免改表头导致行数据错位；分片保持单文档增量大小可控；
墓碑在大表删除时避免 Y.Array 物理索引变化引发的并发错位；服务端汇总让客户端无需承载全量数据。
默认私有避免局域网内任何人凭短码读取填写内容或汇总；填写者走 HTTP 提交无需持有协同口令或接触 Y.Doc。
**限制**：创建/加入收集表需要 HTTP 元数据接口；P2P 模式仅同步行数据，元数据仍需可达的 HTTP 服务；
创建者凭证不提供找回，清除浏览器数据后无法恢复管理视图。


## ADR-013：收集表与选课默认私有、创建者凭证本机保存

**决策**：两项应用默认采用"只有创建者可见全部内容，参与者只获得必要信息"：
- 服务端只为新创建的资源生成一次 64 位 hex 创建者 token，返回给调用方后只保存 `hashPassword(token)` 摘要；
  客户端把 `{id, token, title, createdAt}` 存本机 `localStorage`（收集表 `colanwrite:ownedCollectForms`、
  选课系统 `colanwrite:ownedEnrollSystems`），管理接口统一用 `Authorization: Bearer`。
- 旧版数据没有创建者凭证：v1 收集表 / v1 选课状态加载为 `ownerHash:null` 的隐藏存档，保留文件内容但不对公开/创建者接口列出、
  不公开、不可管理、不可协同/选课（选课存档短码为 `ARCH24`），新的写操作会把文件升级为 v2；仅服务端后台 `/admin` 会以
  `hasOwner:false` 摘要列出以便管理员清理。
- 隐私默认在 UI 同步表达：收集表创建者工作区带"创建者视图 · 仅你可见全部内容"标识并只展示复制填写链接；
  填写页无 Y.Doc/无表格/无汇总；选课学生端不显示管理入口、他人学号或完整名单，管理后台路由 `/enroll/admin` 独立。

**理由**：短码/房间号只适合定位资源，不应等价于读取全部填写内容或名单的权限；服务端只存摘要可避免数据目录泄漏即拿到管理权。
将凭证保存在本机与现有房间所有者凭证模型一致，无需账号系统即可立即落地私密默认。
**限制**：创建者凭证丢失后无法找回（故意设计，不提供后门）；多设备管理需要后续导出/导入或账号体系。
采用完整服务并需要 `/api/forms`、`/api/enroll/systems`，P2P-only 模式无法创建/管理这两类应用。

## ADR-014：选课系统多系统隔离、管理后台/学生端分离与身份识别接口

**决策**：
- `/api/enroll/systems` 创建独立系统（6 位短码 + 标题 + 可选初始课程），每个系统独立课程、名单、版本与串行队列，
  WebSocket 为 `/enroll-ws?system=<短码>`，只向同系统连接推送 `publicSnapshot`（脱敏），未知系统升级请求 404。
- 管理接口 `/api/enroll/systems/:id/admin` 与课程 CRUD（添加/编辑/移除；容量不能低于已选人数；仅空名单课程可移除）
  必须通过创建者凭证；完整名单只在管理接口返回。学生端 `/enroll?system=<短码>` 只调用公开接口，`viewer` 仅包含
  当前身份自己的学号、显示名与已选课程，不包含其他学生。
- 预留身份识别接口：`EnrollIdentityVerifier { name, provisional, verify(context) }`，
  可由 `StackOptions.enrollIdentityVerifier` 注入替换；默认 `LocalPlaceholderIdentityVerifier` 仅校验学号格式并标记
  `provisional:true`。`POST /api/enroll/systems/:id/identify` 成功返回短效 `identityToken`；选课/退课必须携带
  `identityToken`（服务端从 token 解析学号，忽略请求体自报 `studentId`），带身份的公开查询用 `Authorization: Bearer`。
  身份 token 只存服务端内存（TTL 2 小时、最多 5000 个、按系统绑定），不落盘，重启后需重新识别。
- 前端把身份 token 存 `sessionStorage`、学号输入存 `localStorage`；收到 401 时清掉本机会话身份并回到识别表单。
  管理后台 `/enroll/admin?system=<短码>` 在浏览器缺少本机创建者凭证时只显示"仅创建者可见"，不请求管理接口。

**理由**：把完整名单从学生端与广播帧移除，使公开短码只能用于选课和看名额；身份接口抽象让占位实现可平滑替换为
校园统一认证/SSO，同时不改变选课裁决或前端协议；短效内存 token 避免把学号或认证票据长期持久化。
**限制**：占位实现不验证真实身份，仅用于局域网演示/联调；接入真实认证需要实现 verifier 并在识别请求中提供相应票据字段。

## ADR-015：统一短码入房入口、应用房间纳入服务端后台与选课系统删除

**决策**：
- 大厅主页不再展示“局域网协作小工具”直达分块，收集表/选课页面之间不互相转跳；所有 6 位短码统一从“加入房间”输入。
  服务端 `GET /api/join/:code` 按同一命名空间解析并返回 `kind`（`room` / `collect` / `enroll`）与最小标题信息（房间另含
  `hasPassword`/`closed`），不返回列定义、名单或凭证。客户端按类型跳转：文档房间沿用口令/观察者流程；收集表跳转
  `/collect?form=<短码>`（由本机凭证决定创建者工作区或填写者视图）；选课系统本机有创建者凭证时进入 `/enroll/admin?system=`，
  否则进入 `/enroll?system=` 学生端。服务端分配文档房间、收集表、选课系统短码时互相检查已占用集合，避免跨类型撞码；
  旧数据可能已存在的撞码由解析优先级处理（房间/收集表/选课系统）。
- 服务端后台 `/api/admin/rooms` 响应扩展为 `{ rooms, collectForms, enrollSystems, stats, runtime }`，管理令牌可查看两类应用摘要
  （旧版无凭证存档以 `hasOwner:false` 显示），`stats` 增加 `collectForms`/`enrollSystems` 计数；新增管理删除路由
  `DELETE /api/admin/collect-forms/:id` 与 `DELETE /api/admin/enroll-systems/:id`。`/admin` 增加两张管理表与确认删除操作。
- 删除收集表由 `CollectService.deleteForm` 与填写提交共用表单队列，先移除记录并原子持久化（失败回滚），成功后逐个调用
  Hocuspocus `dropDocument(分片文档名)`：断开连接、抑制延迟落盘、卸载内存文档并删除 `.ydoc`，避免残留数据或短码复用时旧内容复活。
- 删除选课系统由 `EnrollService.deleteSystem` 与选课/课程变更共用系统队列，整体清理课程、名单、状态版本、该系统 nonce 与
  内存身份 token 并持久化（失败回滚），成功后通知监听者：`/enroll-ws` 广播逻辑发现系统不存在时主动关闭对应连接。
- 创建者独立后台增加系统删除：`POST /api/enroll/systems/:id/delete`（创建者 Bearer），允许连同有名单的系统整体删除；前端二次确认时
  显示课程/名单数量，成功后移除本机 `colanwrite:ownedEnrollSystems` 中该记录并回到 `/enroll/admin` 列表。
- `/enroll/admin` 列表页“我创建的选课系统”提供单条删除、全选与批量删除：逐项调用创建者删除接口并二次确认；成功或服务端 404 时移除
  本机 `colanwrite:ownedEnrollSystems` 记录，部分失败时保留失败项并在页面提示原因。列表卡片悬停使用边框/底色反馈而不再平移元素，
  同时对列表与条目约束横向溢出并允许长标题任意换行，避免窄屏或长内容出现横向滚动条。

**理由**：短码是全局入口，统一解析让用户无需记忆多个入口或页面跳转；服务端后台需要覆盖所有短码资源，否则遗留应用数据无法清理；
删除是破坏性操作，必须显式确认并在服务端原子持久化后级联清理连接、内存状态与磁盘文件。
**限制**：旧数据跨类型短码冲突没有自动迁移，解析按固定优先级；后台删除不可恢复，多实例部署仍需单实例独占数据目录。

## ADR-016：选课系统生命周期（定时/手动开始、关闭与个人结果）

**决策**：
- 每个选课系统增加持久化生命周期字段 `phase`（`pending` 未开始 / `open` 进行中 / `closed` 已结束）、
  `startAt`（定时开始时间）、`startedAt`、`closedAt`；新建系统默认 `pending`，旧版 v2 文件缺少生命周期字段时按 `open`
  兼容加载，避免升级后已有系统突然停用。
- 管理后台创建者接口新增 `POST /api/enroll/systems/:id/start`（手动立即开始，已开始幂等，已结束 409）、
  `POST /api/enroll/systems/:id/schedule`（`{startAt: number|null}`，仅未开始可设置/取消且必须晚于当前时间）、
  `POST /api/enroll/systems/:id/close`（未开始或进行中可关闭，关闭后不可重新开始）。均要求创建者 Bearer，
  与选课/课程操作共用系统串行队列并原子持久化，失败回滚 503，成功后向 `/enroll-ws` 广播新公开快照。
- 服务端以 250ms 轮询扫描到点的 `pending` 定时系统并自动转为 `open`（`startedAt` 记录计划时间），广播一次；
  持久化失败回滚并在下一轮重试。读取快照与选课裁决也会处理到点状态，重启后按持久化字段恢复定时。
- 未开始/已结束阶段学生仍可读取公开快照查看课程（`GET /public` 与 WS 首帧）；`enroll`/`drop` 在未开始返回
  `NOT_STARTED`、已结束返回 `CLOSED`（HTTP 仍为 200 业务裁决），不修改名额。身份识别在任何阶段保留，
  结束后可重新识别查看 `viewer.enrolled`（个人选课结果）；学生端在未开始/已结束禁用操作按钮，并在结束后展示个人结果卡片。

**理由**：教师需要先准备课程再开放选课，避免创建即被抢课；定时开始必须跨重启可靠并可实时通知学生端；
结束后既冻结名额变更，又要保留学生查看本人结果的隐私边界。以服务端队列/持久化保证生命周期变更与选课裁决不会竞态。
**限制**：关闭后不支持重新开始；关闭前已发出的旧 nonce 重放仍返回原幂等结果（不改变名单）；定时轮询精度约 250ms。

## ADR-017：学生标识正则可视化配置、真正 Excel 导出与本地 MCP

**决策**：
- 选课系统 `EnrollSystem` 增加 `studentIdPattern`（默认 `^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$`）与 `studentIdHint`（最多 80 字，空串表示无自定义提示），并随 `enroll.json` v2 持久化；旧 v2 缺失字段时回退默认规则/空提示，保证已有系统平滑升级。正则按整串匹配（统一编译为 `^(?:<pattern>)$`），限制 120 字符，禁止换行/控制字符，并对嵌套/重复量词做保守拒绝（如 `(a+)+`、`(\w*)*`、`(a|aa)+`），避免异常回溯。
- 共享层保留通用 `normalizeStudentIdCandidate`（仅去首尾空白、长度 ≤64、拒绝控制字符）供持久化名单/响应/nonce 使用，规则校验由系统 `studentIdPattern` 负责：`identify` 先校验输入再交给 `EnrollIdentityVerifier`，verifier 返回的学号仍必须匹配规则；规则变更不回改旧名单，已选学生仍可 `drop`，但 `enroll` 必须匹配当前规则，避免规则收紧后旧学生被困在名单里。创建者通过 `POST /api/enroll/systems/:id/identity-config`（Bearer）调用 `setStudentIdRule`：有变化才递增 `stateVersion`、持久化并广播；公开快照随广播同步新规则与提示。
- 前端管理后台增加“学生标识校验规则（可视化配置）”卡片：预设定式、正则输入与实时校验状态、示例输入实时匹配测试、学生端提示输入、保存与恢复默认正则；学生端显示当前规则与提示（无提示时对默认规则显示旧说明，对自定义规则显示“需完整匹配”说明），输入/提交使用同一共享校验函数。
- Excel 导出采用零依赖真正的 Office Open XML `.xlsx`：`packages/shared/src/xlsx.ts` 手写 STORED ZIP（CRC32、本地头、中央目录、EOCD、固定时间戳可复现）与 OOXML 文件（Content_Types、rels、workbook、styles、worksheets）；字符串用 inlineStr（XML 转义、去控制字符、32767 截断），数字/布尔用原生单元格，表头加粗、冻结首行、估算列宽，并校验工作表名（≤31、非法字符、重名）与文件名清洗。服务端 `excel-export.ts` 组装选课结果（系统信息/课程汇总/选课名单）与收集表结果（填写数据/统计汇总/选项统计，排除墓碑行、复用一次扫描的 `exportData` 统计）。
- 新增创建者导出路由 `GET /api/enroll/systems/:id/export.xlsx` 与 `GET /api/forms/:id/export.xlsx`（Bearer 创建者凭证；401/403/404 语义复用 owner 鉴权），响应统一 `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`、ASCII 回退与 RFC 5987 UTF-8 `Content-Disposition`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 并暴露 Content-Disposition；成功后写审计事件 `enroll-exported` / `collect-exported`。前端管理后台/创建者工作区提供“导出 Excel”按钮，经 Blob 与隐藏 anchor 下载；服务端文件名保留代码/标题净化结果。
- 新增 `packages/mcp` 本地 stdio MCP 服务（`npm run mcp`），使用按行分隔 JSON-RPC 2.0，实现 `initialize`、通知静默、`ping`、`tools/list`、`tools/call`；stdout 只写协议，stderr 输出诊断（`COLANWRITE_MCP_DEBUG=1`）。零第三方依赖，用 `node:http/https` 调用服务端（支持自签本地 CA：`COLANWRITE_CA_FILE`，本机回环无 CA 时放宽校验，`COLANWRITE_TLS_INSECURE` 仅作显式兜底）；管理令牌只从 `COLANWRITE_ADMIN_TOKEN` 读取，owner 凭证可传工具参数或从 `COLANWRITE_OWNER_TOKENS`/`COLANWRITE_OWNER_TOKENS_FILE` 的 `<kind>:<短码>` 或短码映射解析；导出工具写入 `COLANWRITE_EXPORT_DIR` 或 `savePath` 并只返回路径/文件名/字节数，避免 base64 污染上下文。

**理由**：教师需要按班级实际学号格式（纯数字、邮箱、带字母前缀等）配置规则，并能可视化测试后再应用到学生端；保留旧名单退课能力是避免“改规则导致学生无法退课”的公平性要求。真正 `.xlsx` 可被 Excel/WPS/LibreOffice 直接打开且数字列可统计，零依赖实现避免沉重依赖与联网；一次扫描导出保证导出与汇总口径一致。MCP 让本地 AI 助手能安全地管理房间、收集表、选课系统与导出，且凭证不进入工具参数/日志。

**限制**：正则危险结构校验是保守启发式，不等同于形式化安全证明（复杂模式可后续引入 worker 超时或安全正则引擎）；身份识别仍是占位实现，任意匹配正则的标识都可识别，生产需接入真实 verifier。`.xlsx` 采用 STORED 压缩且一次性在内存构造，超大工作簿会占用较多内存/体积；不支持 Excel 交互式表格、筛选、日期数值/图表。MCP 仅提供本地 stdio，不提供远程传输；本机凭证映射文件需自行限制权限，创建者凭证丢失后仍无找回后门。
