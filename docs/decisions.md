# 技术决策记录

本文件记录经过实测验证的关键决策，避免后续重复踩坑。背景与实测数据见 [project.md](../project.md)，功能操作与当前限制见各专题文档；**最后核对：2026-12-21，v0.5.0（dev @ `c949b38`）**。

> 状态说明：未标注“已取代/已更新”的 ADR 仍然有效；历史 ADR 中与后续加固冲突的限制，以 **ADR-020** 及源码/测试为准（已在对应条目内注明）。ADR-020 同时记录 2026-12-18/19 的连续加固与补丁，作为决策/变更档案保留。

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
**限制**：创建者凭证丢失后无法找回（故意设计，不提供后门）；多设备管理可通过 ADR-020 的一次性转移码换机并轮换旧凭证，仍没有账号体系或找回后门。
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
  身份 token 默认使用 HMAC-SHA256 无状态签名并绑定系统与实例（默认 TTL 2 小时，密钥存于 `0600` 密钥环或环境变量），**已被 ADR-020 更新**：不再仅存内存，服务重启后仍可校验，删除系统或同短码重建会拒绝旧 token（初版“仅内存、重启需重新识别”已不适用）。
- 前端把身份 token 存 `sessionStorage`、学号输入存 `localStorage`；收到 401 时清掉本机会话身份并回到识别表单。
  管理后台 `/enroll/admin?system=<短码>` 在浏览器缺少本机创建者凭证时只显示"仅创建者可见"，不请求管理接口。

**理由**：把完整名单从学生端与广播帧移除，使公开短码只能用于选课和看名额；身份接口抽象让占位实现可平滑替换为
校园统一认证/SSO，同时不改变选课裁决或前端协议；短效签名 token 避免把学号或认证票据长期持久化。
**限制**：占位实现不验证真实身份，仅用于局域网演示/联调；生产环境默认 fail-closed（`NODE_ENV=production`，ADR-020），接入真实认证需要实现 verifier 并在识别请求中提供相应票据字段。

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
- Excel 导出采用零依赖真正的 Office Open XML `.xlsx`：`packages/shared/src/xlsx.ts` 手写 ZIP（CRC32、本地头、中央目录、EOCD、固定时间戳可复现；**已被 ADR-020 更新**：支持 DEFLATE 压缩与分块流式写入，默认同步 API 仍可用 STORED）与 OOXML 文件（Content_Types、rels、workbook、styles、worksheets）；字符串用 inlineStr（XML 转义、去控制字符、32767 截断），数字/布尔用原生单元格，表头加粗、冻结首行、估算列宽，并校验工作表名（≤31、非法字符、重名）与文件名清洗。服务端 `excel-export.ts` 组装选课结果（系统信息/课程汇总/选课名单）与收集表结果（填写数据/统计汇总/选项统计，排除墓碑行、复用一次扫描的 `exportData` 统计）。
- 新增创建者导出路由 `GET /api/enroll/systems/:id/export.xlsx` 与 `GET /api/forms/:id/export.xlsx`（Bearer 创建者凭证；401/403/404 语义复用 owner 鉴权），响应统一 `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`、ASCII 回退与 RFC 5987 UTF-8 `Content-Disposition`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff` 并暴露 Content-Disposition；成功后写审计事件 `enroll-exported` / `collect-exported`。前端管理后台/创建者工作区提供“导出 Excel”按钮，经 Blob 与隐藏 anchor 下载；服务端文件名保留代码/标题净化结果。
- 新增 `packages/mcp` 本地 stdio MCP 服务（`npm run mcp`），使用按行分隔 JSON-RPC 2.0，实现 `initialize`、通知静默、`ping`、`tools/list`、`tools/call`；stdout 只写协议，stderr 输出诊断（`COLANWRITE_MCP_DEBUG=1`）。零第三方依赖，用 `node:http/https` 调用服务端（支持自签本地 CA：`COLANWRITE_CA_FILE`，本机回环无 CA 时放宽校验，`COLANWRITE_TLS_INSECURE` 仅作显式兜底）；管理令牌只从 `COLANWRITE_ADMIN_TOKEN` 读取，owner 凭证可传工具参数或从 `COLANWRITE_OWNER_TOKENS`/`COLANWRITE_OWNER_TOKENS_FILE` 的 `<kind>:<短码>` 或短码映射解析；导出工具写入 `COLANWRITE_EXPORT_DIR` 或 `savePath` 并只返回路径/文件名/字节数，避免 base64 污染上下文。

**理由**：教师需要按班级实际学号格式（纯数字、邮箱、带字母前缀等）配置规则，并能可视化测试后再应用到学生端；保留旧名单退课能力是避免“改规则导致学生无法退课”的公平性要求。真正 `.xlsx` 可被 Excel/WPS/LibreOffice 直接打开且数字列可统计，零依赖实现避免沉重依赖与联网；一次扫描导出保证导出与汇总口径一致。MCP 让本地 AI 助手能安全地管理房间、收集表、选课系统与导出，且凭证不进入工具参数/日志。

**限制**（已按后续迭代更新）：正则校验已升级为安全正则子集校验（ADR-020），仍缺少 worker/RE2 超时隔离；身份识别生产环境默认 fail-closed，真实认证需接入 verifier。`.xlsx` 服务端默认 DEFLATE 并支持流式响应，浏览器异步导出支持 DEFLATE/STORED 回退，交互式表格/AutoFilter/日期与数字语义格式/收集表下拉验证/浏览器本地 dataValidations 已实现（ADR-020、ADR-022）；超大工作簿仍整体驻留内存，仍不支持公式引擎、图表/透视/条件格式；共享层 ZIP64 与服务端跨资源流式归档已补齐（ADR-022）。MCP 默认本地 stdio，另提供可选 Streamable HTTP 专用令牌传输（ADR-022），未内置 OAuth；本机凭证映射文件需自行限制权限，创建者凭证丢失后仍无找回后门。

## ADR-018：电子表格独立房间类型、Yjs 稀疏网格与 .xlsx 导入导出

**决策**：
- 共享协议新增 `RoomKind = 'doc' | 'sheet'`（`packages/shared/src/protocol.ts`），房间类型在创建时确定且之后不可更改。`POST /api/rooms` 可带可选 `kind`（省略默认 `doc`，非法值 400），创建响应、`GET /api/rooms`、`GET /api/rooms/:code`、管理列表与 `/api/join/:code` 均返回类型（`kind` / 管理列表 `kind` / 短码解析 `roomKind`）；旧服务端缺省字段时客户端按 `doc` 兼容。房间列表、邀请弹层与管理后台显示「表格」标签，邀请链接带 `type=sheet`。服务器模式短码入房以服务端解析出的类型为准；P2P 手动输入短码默认按文档房间处理，新建或邀请时携带类型。
- `rooms.json` 升级为 v2：房间记录增加 `kind`；加载同时接受 v1/v2，v1 缺少 `kind` 的记录按 `doc` 兼容读取，之后写回 v2；其他格式/版本错误仍拒绝加载。表格房间继续使用 `<短码>.ydoc` 落盘，并复用短码、口令、观察者、邀请、P2P/服务器模式、离线缓存与服务端持久化。
- 数据模型（`packages/shared/src/sheet.ts`）：`doc.getArray('sheets')`（`Y.Array`）→ 每个工作表是 `Y.Map`（`id`、`name`、`colCount`、`rows`），`rows` 是 `Y.Array<Y.Map<SheetCell>>`；每个行 `Y.Map` 的 key 是列序号字符串（`'0'`、`'1'`…），value 是原始标量 `string | 有限 number | boolean`。空单元格不存 key（稀疏），设为 `null` 时删除 key；字符串去除非法 XML 控制字符并截断到 32767 个 UTF-16 码元（不拆代理对）；以 `=` 开头的字符串按普通文本保存。只保存用户输入的原始标量，**不保存派生值**，当前没有公式引擎。改一个单元格只写对应行 `Y.Map` 的一个 key；同一单元格并发写入由 Yjs 收敛为单个值（不是逐字符合并）。插入/删除列按行平移该行 `Y.Map` 的列 key（O(行数) 局部写入），行增删走 `Y.Array`。工作表名清洗控制字符与 `\ / ? * [ ] :`、去首尾单引号、截断 31 字符、大小写不敏感去重，至少保留 1 个工作表；默认 `Sheet1` 为 200 行 × 26 列；工作簿上限 20 个工作表、每表 2000 行 × 100 列、全工作簿非空单元格 20000 个。UI 按可视区域虚拟化渲染行。
- `.xlsx` 导入在浏览器本地完成（`packages/client/src/ui/Sheet/xlsxIo.ts` + `SheetWorkspace.tsx`）：仅接受 `.xlsx`，`.xls` 与 `.xlsm` 明确拒绝并提示另存为 `.xlsx`；文件上限 5 MB；读取 ZIP 中央目录做安全预检（拒绝非 ZIP/截断/多卷/ZIP64、条目 > 500、解压总量 > 20 MB、解压 > 10 MB 且压缩比 > 100 的 zip bomb），解析按需动态加载 `read-excel-file/browser`（ZIP 处理依赖 `fflate`）。只读取文本、数字、布尔与日期值（日期转为可读文本）；**不执行公式/宏**，公式只保留导入时解析库返回的缓存结果值，本版本不计算公式。当前工作簿非空单元格数为 0 时 `replaceSheets` 整体替换工作表，否则 `appendSheets` 追加并去重，均受工作簿上限约束；导入在浏览器本地进行，不上传服务器、不调用服务端接口；观察者不可导入。
- `.xlsx` 导出在浏览器本地生成（**已被 ADR-020 更新**：UI 使用异步 `buildWorkbookXlsxAsync()`，优先 `CompressionStream('deflate-raw')` 生成 DEFLATE 条目，不支持或失败时回退同步 `buildWorkbookXlsx()`/STORED；字节仍整体内存组装）：遍历全部工作表，取裁剪到最后一个非空行/列的二维快照，复用 `packages/shared/src/xlsx.ts` 的零依赖生成器（固定时间戳、首行加粗/冻结首行、估算列宽）；文本按 `inlineStr` 写入（转义 XML、去控制字符、32767 截断），数字/布尔写原生单元格，不生成 `<f>` 公式元素；文件名遵循 `<短码>-<YYYYMMDD>.xlsx`。只读观察者可导出（只读快照，不写文档、不产生协同更新），文件由浏览器直接下载；合法表头且至少两行的数据表启用交互式表格（ListObject + AutoFilter），空表/单行/非法或重复表头自动跳过。
- 未做：公式引擎与重算、旧版 `.xls`/宏 `.xlsm` 解析、单元格格式/合并单元格/批注/图片、Excel 图表/透视表/条件格式/dataValidations 列表验证、完整 Excel 往返、百万行级数据处理。

**理由**：电子表格的数据模型（稀疏网格、行/列结构操作）与 TipTap/ProseMirror 富文本文档节点完全不同，作为独立房间类型（`kind='sheet'`）可共用短码/口令/观察者/同步与落盘基础设施，又避免把两种 Y.Doc 结构混在同一文档里。行 `Y.Map` + 稀疏 key 让单格编辑只产生小增量、空单元格不占存储，并避免早期设想的嵌套 `Y.Array` 在插入列时需要遍历每一行数组重建的开销；只存原始标量避免派生值与源数据在并发合并后不一致。浏览器本地解析/生成符合“不托管用户数据”定位，也避免为服务端引入解析依赖；ZIP 预检和大小/单元格上限约束压缩炸弹、内存与同步体积；`inlineStr` 写入不生成公式元素，可防止导入/导出的 `=` 文本被 Excel 当公式执行。

**限制**（已按后续迭代更新）：当前仅支持同表公式（跨表引用未实现），导入时仅保留缓存结果值，不保留公式字符串；同一单元格并发编辑按 Yjs 收敛为单值而非逐字符合并；插入/删除列为 O(行数) 写入；浏览器导出已用异步 DEFLATE + STORED 回退（字节仍内存组装），日期按文本保存，不能按 Excel 日期数值排序；本地导出支持表格/AutoFilter 与房间内配置的下拉验证（ADR-022），仍不支持 `.xls`/`.xlsm`、图表、透视、条件格式、合并单元格与样式保真；P2P 手动输入短码默认按文档处理，服务器模式才由服务端权威判定房间类型。

## ADR-019：文档 Word（.docx）导入导出

**决策**：
- 导出位于文档编辑页侧栏「导入 / 导出」（`ExportPanel.tsx` + `ui/export/docx.ts`）：读取当前编辑器 JSON 的只读快照，按需动态 `import('docx')`，映射标题 1–6、段落、加粗/斜体/下划线/删除线、行内代码（等宽字体）、链接（复用 `normalizeEditorLink`，仅 http/https/mailto，写为外部超链接）、有序/无序列表（含嵌套与有序起始值）、任务项（以 ☐/☑ 文本标记）、引用、代码块、表格（表头加粗/底色）、分隔线；外链图片不抓取、不发起请求，降级为文字提示（`[图片：alt（安全 URL）]` 等）；未知块按内容降级。只读观察者也可导出，导出不写编辑器、不产生协同更新；文件名为 `<短码>-<YYYYMMDD>.docx`，文档元数据标题为 `coLANwrite <room>`。
- 导入位于同一面板（`ExportPanel.tsx` + `ui/docxImport.ts`）：纯函数前置校验扩展名、旧版 `.doc` / OLE 魔数（含被改名的伪装文件）与加密 OLE 容器、5 MB 文件上限；随后读取 ZIP 中央目录做预检：拒绝非 ZIP/截断、加密条目（通用标志位 bit0）、非 STORED/DEFLATE 压缩、ZIP64 尺寸哨兵、条目 > 2048、单条目解压 > 32 MB、总解压 > 64 MB、大条目压缩比 > 200 的异常包，并要求存在 `word/document.xml`。通过后动态加载 `mammoth/mammoth.browser.min.js` 的 `convertToHtml()`（`convertImage` 返回空 `src`，避免生成 data URI），再用 `DOMParser` 与白名单递归转换（不使用 `innerHTML`、不加载远程资源、不执行脚本）：支持标题 1–6、段落、硬换行、粗体/斜体/下划线/删除线/行内代码（strong/b、em/i、u、s/strike/del、code）、链接（仅 http/https/mailto，非法链接保留文字并计数）、有序/无序及嵌套列表、引用、代码块（识别 `language-*` 类）、表格（合并单元格降级为普通单元格）、分隔线；内嵌图片不保留，保留 `alt` 替代文字并提示忽略数量。导入内容经 `insertImportedNodes` 插入光标处（有选区时替换选区），分批提交、可一次撤销；只读观察者/回放不可导入。旧版 `.doc` 不解析，会提示在 Word/WPS 中另存为 `.docx` 后再导入。
- 原有 Markdown / HTML / PDF 导出与 Markdown 导入保持不变。

**理由**：Word `.docx` 是课程与办公场景最常见的交换格式；浏览器本地转换不经过服务端，符合不托管用户数据的定位，动态加载也避免转换库进入首屏包。`mammoth` 负责读取 OOXML 生成简单 HTML，`docx` 负责生成 OOXML，两者均为成熟的开源库；自写 DOMParser 白名单转换可避免把第三方 HTML 直接注入编辑器导致脚本、样式或远程请求风险。内嵌图片不保留是因为 data URI 会显著放大 Y.Doc 与同步消息（参见 editor-features 陷阱 1），而导出不抓取外链图片可避免导出时访问外网。旧版 `.doc` 是 OLE 复合文档而非 ZIP+XML，解析成本与风险高，提示另存为 `.docx` 更可控。

**限制**：不支持旧版 `.doc` OLE 二进制解析，也不执行宏、脚本、字段或外部链接/远程资源；导入不保留内嵌图片（仅替代文字并提示数量），导出外链图片仅降级为文字提示；表格合并单元格降级为普通单元格；仅支持白名单内的文档节点与 http/https/mailto 链接；文件上限 5 MB，ZIP 预检限制条目/解压总量/压缩比；损坏或加密文档无法导入；不提供批注、修订等未在本次白名单中的 Word 特性的专门映射；所有转换均需浏览器端动态加载相应前端资源。

## ADR-020：课堂场景加固（身份/允许名单、限流防护、一次性凭证转移、收集表生命周期与缓存）

**决策**：
- **身份与反冒用（P0-1/P1-3）**：`EnrollService` 默认按运行环境选择 verifier：非生产使用占位实现，`NODE_ENV=production` 默认切换为 `DisabledEnrollIdentityVerifier`（fail-closed，返回 `UNAVAILABLE`），只有显式设置 `COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1` 才启用占位实现；真实认证通过 `StackOptions.enrollIdentityVerifier` 注入。选课系统新增可选 `allowedStudentIds` 允许名单（v2 持久化，最多 2000 个；管理接口返回副本，公开快照只返回 `allowlistEnabled` 布尔值），名单启用后不在名单内的已验证学号返回 `REJECTED` 且不签发 token。`identity-config` 支持省略/传 `null`/传数组更新名单，数组逐项校验匹配生效正则并递增 `stateVersion`。共享层安全正则子集拒绝反向引用、后行断言、Unicode 属性转义、嵌套/连续量词、重复分支、>256 有界重复与非法范围，返回稳定中文错误。
- **应用层限流/配额/导出互斥（P0-2）**：`rateLimit.ts` 提供 `TokenBucketLimiter`、`FailureCooldown`、`ExportGate` 与 `FeatureGuards`（可注入时钟/环境）；`feature-api.ts` 在路由入口按 `IP|动作|作用域` 消费令牌，超限统一 429 `{error}` + `Retry-After`。`identify` 的 `INVALID`/`REJECTED` 与创建者凭证失败使用冷却；同一资源导出互斥（409）；`RATE_LIMIT_*` 阈值均可配置。输入上限增加 Bearer 凭证 128 字符、identify credential 512 字符；收集表单表有效行上限默认 20000（`COLLECT_MAX_TOTAL_ROWS`）并提供提交 `clientToken` 内存幂等（10 分钟/最多 1000 条/表）。所有限流状态为单实例内存状态，重启清零。
- **管理权限一次性转移（P0-3）**：新增共享 `@colanwrite/shared/ownerTransfer`（Crockford 风格 12 位 `XXXX-XXXX-XXXX` 码、`O→0`/`I/L→1` 规范化）与服务端内存 `OwnerTransferStore`（只存规范化码 SHA-256 摘要、10 分钟 TTL、最多 1000 个活跃码、`claim()` 同步原子移除以保证并发单次使用、失败 `restore()`/成功 `complete()`）。路由：`POST /api/enroll/systems/:id/owner-transfer`、`POST /api/forms/:id/owner-transfer`（Bearer 当前持有者）签发；`POST /api/owner-transfer/redeem` 兑换并调用服务层 `rotateOwnerHash` 轮换摘要，成功后旧凭证立即失效、返回新 64 位 hex `ownerToken`。码不落盘、服务重启失效；原设备凭证已丢失仍无任何找回后门。客户端新增转移生成/兑换面板并接入选课管理后台与收集表页。
- **公网部署加固（P0-4）**：`/admin`、`/admin/*`、`/api/admin/*` 默认只允许回环/私有/链路本地/ULA 来源（经本机回环代理时取 X-Forwarded-For 首段，直连时不信任 XFF），支持 `ADMIN_ALLOWED_IPS`/`ADMIN_ALLOWED_CIDRS` 白名单与 `ADMIN_ALLOW_PUBLIC=1` 显式放开。管理令牌失败按来源冷却（429）；/admin 前端令牌改为仅存 `sessionStorage`（自动清除旧 localStorage 记录）。
- **收集表缓存/生命周期（P1-1/P1-5）**：`collect-rows.ts` 新增带版本快照 `readCollectRowsSnapshot`（活跃文档用 Yjs 状态向量，磁盘 .ydoc 用 `mtimeMs:size` 并可按名缓存解析结果），`CollectService` 按分片版本缓存行与派生统计，`summary/exportData` 复用缓存；`forms.setRowSource` 兼容保留。`CollectForm` 增加 `status`（open/closed/archived，归档终态）与 `deadlineAt`，公开表头同步；提交在关闭/超期时返回 409。新增创建者接口 `settings`、`columns`（保留已有列 ID/类型/顺序，仅改标签/必填/追加选项与追加新列）、`rows/:rowId/update`、`rows/:rowId/delete`（墓碑）、`compact`（物理移除 `_deleted` 行）；行修改经 `collab-factory.mutateCollectRow` 的 DirectConnection 写回并广播/落盘。前端补充生命周期设置、列编辑、行编辑/删除/压实入口与提交幂等令牌。
- **公开快照条件请求（P1-2 部分）**：`GET /api/enroll/systems/:id/public` 与 `GET /api/forms/:id/public` 输出基于响应体的 ETag，支持 `If-None-Match` 命中 304（仍保留 `no-store`）；选课 WebSocket 重连首帧继续补发当前权威快照，与 `stateVersion`/ETag 一致。
- **选课持久化 WAL 与签名身份 token（P1-2/P1-4）**：`enroll-store.ts` 为 `enroll.json` 增加 v2 快照 SHA-256 校验和与 `enroll.wal` NDJSON 增量日志（按系统/名单/规则/nonce 最小增量 fsync 追加；启动重放，仅末尾无换行残缺 JSON 安全截断，非末尾损坏或校验和错误拒绝启动且不改原文件；记录数/体积/空闲/周期/关停/删除后压实为快照并删除 WAL，失败保留 WAL，追加失败回滚内存返回 503；旧 v1/v2 无校验和兼容）。`enroll-identity.ts` 将 `identityToken` 改为无状态 HMAC-SHA256（常量时间校验、上限 2048、默认 TTL 2 小时、绑定 `systemId` 与 `instanceId`，删除/同短码重建、篡改、过期、错系统均拒绝），密钥保存在 `0600` 的 `enroll.identity-keyring.json`（多密钥 `kid` 与 `rotateIdentityKey()`，不含学号/token/短码）或 `COLANWRITE_ENROLL_IDENTITY_SECRET` 固定密钥；支持 `COLANWRITE_ENROLL_IDENTITY_TTL_MS` 与 `EnrollService` 选项注入；学生端收到 401 会清除本地会话提示重新识别。`forms.json` 同步新增 SHA-256 校验和与保存失败结构化日志（`code`/`syscall`）；forms WAL 见下条。
- **选课定时自动关闭（P2-2）**：`EnrollSystem` 增加 `closeAt: number | null` 并随快照/WAL 持久化（旧数据兼容 `null`）；共享校验 `isValidEnrollScheduleTime`/`isValidEnrollCloseAt`。新增创建者接口 `POST /api/enroll/systems/:id/schedule-close`（`{closeAt: null | 毫秒时间戳}`，待开始/进行中可设、必须晚于当前时间、待开始且已有定时开始时必须晚于 `startAt`，同值幂等不递增版本、不重复广播；审计 `enroll-system-close-scheduled` 仅含 system/closeAt/IP）。250ms `processDueSchedules()` 先应用到期开始再应用到期关闭：`applyDueClose` 将到期系统原子转为 `closed`、`closedAt` 记录计划时间、清空 `startAt`/`closeAt`、递增 `stateVersion`/`updatedAt`；读取快照与选课裁决在没有扫描时也反映到点状态；持久化失败回滚并在下一轮重试（`schedule-apply-failed` 告警）；手动关闭同样清空 `closeAt`。管理端支持保存/更新/取消定时结束，学生端显示定时结束提示与倒计时并在到期时刷新。
- **收集表元数据快照 + WAL（P1-2）**：新增 `forms-store.ts`（`FileFormStore`），`forms.json` v2 校验和快照保持原布局并兼容旧版；每次成功变更与上次持久化基线比较，只把变更/新建/删除的表单（`putForm` 含完整定义与 `ownerHash`、`deleteForm`）追加到 fsync 的 `forms.wal`（NDJSON `{v:1,seq,ops,checksum}`）。启动加载快照并重放 WAL；仅末尾无换行残缺 JSON 截断，非尾部损坏/校验和错误拒绝启动且不改原文件；记录数 ≥500、体积 ≥1MiB、空闲 30s、周期 5min、关停或删除时压实为原子快照后删除 WAL，压实失败保留 WAL 可恢复；追加/保存失败回滚内存并沿用 `CollectPersistenceError` → HTTP 503；`CollectService.close()` 已接入 `stack.ts` 关停。当前快照与 WAL 均为整表单粒度，无字段级增量或写合并队列。
- **显式 CSV 扁平导出（P2-1）**：新增共享 `@colanwrite/shared/csv`（RFC 4180 转义/CRLF、UTF-8 BOM、`csvChunks` 分块流式、文件名清洗与 `neutralizeCsvFormula` 文本公式注入防护：去除前导空格后以 `= + - @`/Tab/CR/LF 开头前置单引号）与服务端 `csv-export.ts`；新增创建者路由 `GET /api/enroll/systems/:id/export.csv` 与 `GET /api/forms/:id/export.csv`，复用流式响应（`text/csv; charset=utf-8`、无 `Content-Length`、导出互斥、审计 `format` 字段），与 `.xlsx` 完全独立：选课为“每门课每名学生一行”扁平名单（空课程保留空学号行），收集表为固定列 + 表单列的明细（按 `sortCollectRows`，排除墓碑，不含汇总/选项统计）。管理端新增「导出 CSV」按钮（大数据量先确认），MCP `collect_export_excel`/`enroll_export_excel` 增加可选 `format: 'xlsx' | 'csv'`（默认 `xlsx`，`savePath` 扩展名匹配，CSV 不会改名为 `.xlsx`），摘要参数对两种格式均有效。
- **导出增强与流式响应（P1-1/P2-1）**：共享 `xlsx.ts` 支持可注入 DEFLATE（`compress`/`compressStream`）、`Date`/整数/小数语义单元格与样式（numFmtId 14/22/1/2，1900 日期系统、UTC 序列号时区无关、无效值回退文本）、`streamWorksheetXml`/`streamZip`/`streamXlsx` 与导出估算（`estimateXlsxExport`）；默认同步 API 仍 STORED，服务端 `excel-export.ts` 默认使用 Node zlib DEFLATE，提供 `streamEnrollWorkbook`/`streamCollectWorkbook`。`feature-api.ts` 导出路由改为分块流式发送（无 `Content-Length`、保留鉴权/导出互斥/下载头/审计实际字节数，客户端中断释放锁并记录 stream-failed），收集表导出仍基于 `exportData` 行数据并先遍历一次估算；客户端在较大数据导出前弹出规模确认。浏览器电子表格本地导出新增异步 `buildWorkbookXlsxAsync()`（优先 `CompressionStream('deflate-raw')` 经共享 `streamXlsx` 输出 DEFLATE，不支持/失败回退同步 STORED，仍内存组装）；共享 `xlsx.ts` 另支持可选交互式表格 `table`（`xl/tables/tableN.xml`、关系/内容类型、AutoFilter、`TableStyleMedium2`）与 `dataValidations` 列表验证（`sqref` 范围校验、公式引用或内联选项转义/跳过规则），同步与流式导出一致，服务端选课/收集表导出已启用并给收集表 `select` 列附下拉验证；`buildStoredZip()` 对非 ASCII 条目名设置 UTF-8 标志位（bit 11）。
- **创建者批量 ZIP 归档（P2-1）**：新增 `ui/export/bulkExport.ts`，在 `/enroll/admin` 与 `/collect` 首页「我创建的」列表支持勾选多个资源后导出 ZIP：逐项调用现有单资源创建者 `.xlsx` 导出接口（每项只用本机保存的对应 `ownerToken`），确认后顺序导出并在浏览器本地用 `buildStoredZip()` 打包，单条失败记录后继续、全部失败不下载；不新增服务端批量接口，也不向管理员开放跨资源导出。
- **MCP 服务集成（P2-3）**：新增 `owned_resources` 只读资源发现（仅返回配置凭证存在性与公开摘要，不泄露 token）、`resources/list|read|templates/list` 与 `prompts/list|get`、导出工具可选 `includeSummary`（仅脱敏计数，无名单/字节）；MCP 配置/HTTP 错误中文化、`COLANWRITE_URL` 根地址校验、令牌映射规范化与输出脱敏，模板 `.mcp.example.json` 不提交密钥；默认本地 stdio，另可选 Streamable HTTP（需专用令牌，见 ADR-022），未内置 OAuth。运维日志新增可选 `LOG_FILE` 按大小轮转（默认 5 MiB、3 个历史文件、`0600`），失败回退 stderr，错误对象保留 `code`/`syscall`；管理面板/创建者列表支持搜索，教学大厅可切换协作模式，选课学生端显示开始倒计时并优化窄屏布局。

- **2026-12-18 后续补丁（连接检测 / 回归测试 / 批量 CSV / 本地表格 / 结束归档）**：`StatusBadge` 的 `ServerCheck` 在 `disconnected && serverOrigin` 期间常驻挂载，仅 `hidden` 切换显隐（重连 `connecting` 抖动不再卸载组件、丢失检测结果）；`Lobby` 的 p2p 分支提前 return 前 `setChecking(false)`，修复从「重新输入口令」进入时口令输入框永久 disabled。`scripts/check-editor.ts` 的链接文字断言先克隆并剥离 collaboration/widget，再取 textContent。`ui/export/bulkExport.ts` 泛化 `BulkExportFormat` 为 xlsx/csv、`exportOwnedFeaturesCsvZip` 与大规模预检，选课/收集表列表新增「导出所选 CSV ZIP」（各自 ownerToken、顺序导出、部分失败继续、2000/5000 阈值确认仍生效）。电子表格本地 `xlsxIo` 为合法表头且至少两行的数据表传 `table: true`（同步/异步一致，仍无 dataValidations）。选课结束后详情页的「一键归档」生成含 xlsx、csv 与 manifest.json 的 ZIP（详见 excel-export.md）。
- **后台导出任务与持久化队列（P1-1/P2-1，2026-12-19）**：新增共享 `@colanwrite/shared/exportJobs` 与服务端 `ExportJobService`（`export-jobs.ts`），路由 `POST/GET /api/{enroll/systems/:id,forms/:id}/export-jobs`、`GET .../:jobId` 与 `/:jobId/download`；所有路由沿用创建者 Bearer 与 `exportGate` 同资源互斥（与直接流式导出共用），任务与资源短码绑定。任务按 FIFO 单 worker 生成，分块写入 `DATA_DIR/export-jobs/<id>.bin.tmp`、fsync 后原子替换，元数据原子写入 `jobs.json`；成功/失败后保留 24 小时并自动清理，完成/失败后释放互斥，重启后 queued/running 重新排队，成功文件可继续下载，关停时进行中任务回到 queued 不记失败。任务数量全局上限默认 100、元数据写失败返回 503；`StackOptions.exportJobsDir` 可覆盖/禁用，`/api/info` 暴露 `capabilities.exportJobs`。审计新增 `{enroll,collect}-export-job-created/finished/failed/downloaded`（含资源短码、job、format、bytes/耗时，不含名单/令牌）。客户端在选课名单 ≥2000 或收集表 ≥5000 行时改为确认后创建后台任务，`useExportJobs` 轮询 `queued`/`running` 并在本页创建的任务完成时自动下载；`ExportJobPanel` 展示进行中任务与最近结束任务并可手动下载恢复后的任务；任务进行中禁用同资源其他导出与删除等互斥操作。详情见 `docs/excel-export.md`。

**理由**（续）：选课高并发下整文件 fsync 放大明显，快照 + 增量 WAL 在保留单实例权威与原子替换的同时降低写放大与损坏恢复风险；签名 token 让重启不丢失学生身份、系统重建不冒用且不在快照/WAL 落学生明文；收集表元数据变更同样通过最小差异 WAL 避免每次改列/改设置整写全表；导出压缩与流式响应降低大表下载体积与路由内存峰值；导出与 MCP 的 CSV 作为显式轻量兼容出口（而非用 CSV 冒充 `.xlsx`），便于导入统计工具与人工查看；定时自动关闭把“到点截止”做成服务端持久化权威，避免教师守点手动关闭；MCP 资源/提示与只读发现让客户端无需手猜短码，且继续把密钥隔离在环境变量与忽略的本机配置中。

**限制**：未内置 OAuth/OIDC/SAML 实现，真实身份仍依赖部署方提供 verifier（选课管理员角色/确认策略见 ADR-022）；转移码、幂等提交令牌、限流与冷却状态仍为单实例内存，重启失效且不支持多实例共享；选课 WAL、密钥环与固定密钥只支持单实例数据目录权威（共享 `COLANWRITE_ENROLL_IDENTITY_SECRET` 可跨实例校验签名，但名额/状态不共享）；`identify` 按 IP+系统冷却，同一 NAT 下学生集中失败可能相互影响。`forms.json`/`forms.wal` 已实现校验和快照 + 整表单粒度增量（无字段级增量、写合并队列或分片索引 WAL），直接读取数据目录时快照可能落后于 WAL 直至压实；收集表导出仍一次性取完整行数据且 `stream*Workbook`/`stream*Csv` 会先遍历一次估算；后台导出任务（`export-jobs/`、24 小时保留、重启恢复）已实现但仍为单实例数据目录权威，任务失败/过期后需重新创建；共享 ZIP64 与服务端 `POST /api/export-archive` 流式跨资源归档已实现（ADR-022，归档单资源 >4 GiB 的流式条目限制见 excel-export.md）；服务端 `.xlsx` 流式导出默认 DEFLATE，浏览器本地电子表格导出已改为异步 DEFLATE + STORED 回退（字节仍内存组装，本地导出已对表头合法且至少两行的数据表启用交互式表格，空表/单行/非法重复表头自动跳过，支持导出房间下拉验证）；已支持显式单表扁平 CSV、交互式表格/AutoFilter/收集表下拉验证、创建者批量 xlsx 与 CSV ZIP 归档（均逐项复用单资源接口并在浏览器内存打包，两者分入口不混装）以及单资源后台导出任务（批量归档仍不走后台任务）；收集表/选课结果的上传回填导入（xlsx 与 CSV）均未实现；定时关闭依赖单实例 250ms 轮询，精度约 250ms 且到点持久化失败会重试（期间接口按到期状态处理）；MCP 已提供 `enroll_schedule_close` 定时关闭工具，与 HTTP/客户端一致。收集表压实为在线事务物理删除墓碑，未引入独立快照文件；行级修改/删除不保留历史审计副本（审计日志只记录操作事件）。MCP 默认本地 stdio，另提供可选 Streamable HTTP 专用令牌传输（ADR-022），未内置 OAuth；日志文件轮转不替代外部日志平台或 Nginx access log。

## ADR-021：语义设计令牌、暗色模式与移动端触控收口（v0.5.0）

**决策**：
- 颜色统一由 `packages/client/src/ui/styles/base.css` 的语义令牌提供，`html[data-theme="dark"]` 仅替换令牌；各页面样式模块通过语义变量取色，不在组件中散落原始色值。文档纸张在暗色模式下保持浅色：`.editor-pane` 内固定 `--paper-*` 令牌，正文、代码、表格与选区使用纸张令牌。
- 主题状态由 `ui/theme.ts` 管理：`<html data-theme>`、`color-scheme` 与 `meta[name="theme-color"]` 同步更新；未手动选择时跟随系统 `prefers-color-scheme`，手动切换写入 `localStorage['colanwrite:theme']` 并跨标签页同步。`index.html` 在首屏渲染前执行内联脚本避免闪白，页面通过 `ThemeToggle` 切换。
- 移动端触控热区集中在最后加载的 `ui/styles/touch.css`（`max-width: 900px` 或 `pointer: coarse`）：主要控件 ≥44×44px，输入控件统一 ≥44px 且移动字号 16px，复选框保持 20px 视觉并用透明边框扩展到 44px 热区。
- 可访问性补齐：文档/表格工作区 `sr-only` 页级 `<h1>`、管理页 tabs 语义（`role=tablist/tab/tabpanel`）、统一 `:focus-visible`、对比度 AA 修正、信息字号 ≥12px 与 `prefers-reduced-motion` 下禁用动画/平滑滚动。

**理由**：暗色只需切换令牌而不改组件实现；文档纸张保留固定浅色令牌，避免用户既有文字色、高亮和表格样式在暗色反色后不可读；集中触控与可访问性覆盖可避免旧页面模块遗漏；主题在渲染前同步避免首屏闪烁，且不引入任何服务端依赖。

**限制**：暗色模式只覆盖应用外壳与业务页面，文档纸张按设计保持浅色；指南正文中的行内文本链接遵循 WCAG 2.5.8 行内例外，未强制放大到 44px；主题偏好仅保存在当前浏览器，不跨设备同步。详见 [ui-theme.md](./ui-theme.md)。

## ADR-022：issue #7 收尾——ZIP64、服务端跨资源归档、选课多管理员/确认策略、MCP Streamable HTTP 与 WebDAV 图片上传

**决策**：

- **ZIP64（P2-1）**：`packages/shared/src/xlsx.ts` 的 `buildStoredZip` / `streamZip` 在条目数 ≥65535、条目/归档大小或中央目录偏移超过 32 位时自动写 ZIP64 扩展（`0x0001`）、ZIP64 EOCD（`0x06064b50`）与 locator（`0x07064b50`）；`buildStoredZip`/`streamZip` 支持 `zip64: true` 强制模式，流式条目需声明 `entry.zip64` 才写 version 45 与 24 字节 descriptor；常规小归档保持原有 ZIP 字节/version 20。浏览器本地表格导出共用该生成器，已确认支持 `dataValidations` 下拉验证且测试覆盖。
- **服务端跨资源归档（P2-1）**：新增共享契约 `packages/shared/src/exportArchive.ts` 与路由 `POST /api/export-archive`（`handleExportArchiveApi`；客户端 helper `api/exportArchive.ts`）。body 指定 `format: 'xlsx'|'csv'` 与最多 50 个 `{ kind: 'enroll'|'collect', id, ownerToken }`；逐个校验各资源自身创建者凭证（不接受管理员凭证、不计入跨资源令牌泄露），全部通过后原子占用所有 `exportGate` 锁，按序使用既有流式生成器，外层用 `streamZip` STORED 流式返回 `application/zip`；任一资源校验/互斥失败整体失败，审计只记录资源短码与格式、字节数，不记录令牌。
- **选课多管理员与确认策略（P2-2）**：`EnrollAdminRole = 'view'|'manage'|'delete'`，权限级别 view < manage < delete < owner；服务端 `verifyAccess` 依次比创建者摘要与管理员摘要并返回角色，旧数据缺省 `admins=[]`、确认策略默认 `true`；管理员记录只存 `tokenHash`（SHA-256）与 `id/label/role/createdAt`，最多 20 个。新增 `POST /api/enroll/systems/:id/admins`、`GET .../admins`、`POST .../admins/:adminId/revoke`、`POST .../confirm-policy`；签发响应一次性返回 64 位 hex 凭证，后续任何接口不再回显；管理员不能管理管理员/生成转移码。管理路由按最低权限鉴权（后台/审计/导出/任务 `view`，课程/规则/时间/候补/确认策略 `manage`，删除系统 `delete`，管理员/转移码 `owner`），权限不足返回 403 且不计入凭证失败冷却。前端 `/enroll/admin` 支持保存管理员凭证打开后台、按角色展示/禁用操作、仅创建者管理管理员；学生端在 `/enroll` 根据公开快照 `confirmDrop`/`confirmCancelWaitlist` 决定是否弹出退课/退出候补确认框。确认策略变化递增 `stateVersion` 并广播公开快照；持久化仍走快照 + WAL。
- **MCP Streamable HTTP（P2-3）**：`packages/mcp/src/http-server.ts` 以零依赖 `node:http` 实现 MCP Streamable HTTP（协议 `2025-06-18`，兼容 `2024-11-05`/`2025-03-26`），端点 `/mcp`（JSON/批量/SSE 进度与最终响应、`Mcp-Session-Id`、DELETE 终止、请求体 1 MiB 上限）。启用方式为 `COLANWRITE_MCP_HTTP_PORT` 或 `COLANWRITE_MCP_TRANSPORT=http`；必须设置专用 `COLANWRITE_MCP_HTTP_TOKEN`（≥32 字符恒定时间比较，拒绝与 `ADMIN_TOKEN` 或已配置创建者凭证相同），默认只绑定 `127.0.0.1:3921`，非回环需 `COLANWRITE_MCP_HTTP_ALLOW_REMOTE=1` 并校验 Host/Origin（可配置白名单），日志不输出令牌。原有 stdio 传输默认保持不变。
- **图片上传到用户 WebDAV（候选）**：`storage/webdav.ts` 增加可选 `imagePublicBase` 与 `uploadWebDavImage`（`PUT` 到用户自己的 WebDAV 的 `colanwrite-images/<room|docs>/`，白名单 png/jpeg/webp/gif、单文件 ≤5 MiB、路径清洗防穿越、唯一文件名），文档只保存图片 URL，不经过本项目服务端；`BackupPanel` 提供可选的公共访问地址前缀配置，编辑器图片弹窗在已配置 WebDAV 时提供本地上传并填充 URL/alt。

**理由**：ZIP64 消除 >4 GiB/≥65535 条目限制并保持普通归档兼容；服务端跨资源归档可一次请求流式生成混合选课/收集表归档且每个资源仍独立授权；选课课堂常需助教协助管理，角色分级与可配置确认策略在保留无账号/无后门原则下降低误操作与凭证扩散风险；MCP Streamable HTTP 让远程客户端可用专用低权限令牌接入，不把管理令牌暴露到公网；WebDAV 图片上传延续“不托管用户数据”定位，由用户自己的存储承载图片。

**限制**：服务端归档外层条目未预声明 ZIP64，单个资源归档件超过 4 GiB 会在流式发送中失败；本地批量 ZIP/结束归档仍整体在浏览器内存组装，不走服务端归档与后台任务；管理员凭证与创建者凭证一样只保存在浏览器 `localStorage`，无账号找回，丢失需创建者撤销重发；选课管理员角色不可就地修改，只能撤销重建；确认策略仅控制前端二次确认，不改变服务端名额/候补规则；MCP HTTP 不内置 OAuth/OIDC，仅专用 bearer token，多副本会话状态为单进程内存，重启丢失，远程部署需自行前置 HTTPS 反向代理；WebDAV 图片依赖用户 WebDAV 的 CORS 与公开访问配置（可选 `imagePublicBase`），更新/删除远程图片不由应用管理，仅支持 png/jpeg/webp/gif 且 ≤5 MiB。大文档（>3000 行）虚拟化、跨表公式/图表/透视表/条件格式及上传回填导入仍按 issue #5 / 路线图暂缓。

## ADR-023：创建房间可选择不在公开列表显示（unlisted）

**决策**：
- `RoomRecord` 新增创建时确定的 `unlisted: boolean`（默认 `false`）。`RoomRegistry.list()` 同时过滤已关闭与 `unlisted` 房间，因此 `GET /api/rooms` 与局域网 UDP 通告（复用 `list()`）都不暴露不公开房间；`GET /api/rooms/:code`、`GET /api/join/:code` 与协同连接仍可按短码访问，管理列表 `adminList()` 保留全部房间并返回 `unlisted` 标记。
- `POST /api/rooms` 可选 `unlisted` 布尔字段（省略默认 `false`，非布尔值 400）；创建响应与房间详情返回 `unlisted`，审计事件 `room-created` 记录 `unlisted`。旧服务端缺省字段时客户端归一化为 `false`。
- `rooms.json` 升级为 v3：加载同时接受 v1/v2/v3；v1 缺少 `kind` 按 `doc`、v1/v2 缺少 `unlisted` 按 `false` 兼容加载，写回升级为 v3；v3 记录 `unlisted` 缺失或非布尔值拒绝启动。客户端创建弹窗在文档模板与电子表格、且为服务器模式时显示「不在房间列表中公开」复选框；管理后台房间表显示「不公开」标签；大厅「我创建的」会按本机归属凭证补查 `/api/rooms/:code`，确保不公开房间仍可由创建者查看、改名与关闭。

**理由**：课堂与局域网中公开房间列表便于发现，但敏感协作不应强制暴露短码；仅隐藏列表而保留短码/邀请加入、创建者管理与后台可见，可在不引入账号体系的前提下平衡可发现性与私密性；沿用既有 `rooms.json` 兼容升级模式可保证旧数据无损。

**限制**：不公开只是列表隐藏而非访问控制，知道短码的人仍可进入（需要访问保护请同时设置房间口令）；创建后不可切换公开/不公开；P2P 模式没有服务端房间列表，不显示该选项。
