# 运维手册

日常启动、数据、日志与管理令牌。部署文档索引见 [docs/README.md](./README.md#部署与运维)；相关部署文档：
[deploy-server.md](./deploy-server.md)、[deploy-nginx.md](./deploy-nginx.md)、[deploy-docker.md](./deploy-docker.md)、
[deploy-cloudflare.md](./deploy-cloudflare.md)、[deploy-p2p-relay.md](./deploy-p2p-relay.md)。

## 一键脚本

| 脚本 | 平台 | 作用 |
| --- | --- | --- |
| `start.cmd` | Windows | 检查依赖/证书/构建；缺 Node 时可下载便携版，然后启动完整服务 |
| `start.cmd p2p` | Windows | 以方案 A 启动：静态页 + 信令 + `/api`（无 `/collab`） |
| `start.sh` | Linux/macOS | 同上；支持 `--no-build`、`--admin-token=值` |
| `start.sh p2p` | Linux/macOS | 方案 A：静态页 + 信令 + `/api`（无 `/collab`） |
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

此时只有 `/signaling` 可用；`/api/info` 与 `/api/health` 在 signal 模式下仍始终可用，其余 `/api/*` 返回 404。
前端用 `?server=https://<主机IP>:8443`，或在「服务」面板的「服务地址」设置中指向后端。
后端仍使用 HTTPS，页面与后端都必须是 `https/wss`，否则会被混合内容规则拦截。

> 注意：`start.cmd p2p` / `start.sh p2p` / `npm run dev:p2p` 是方案 A（**静态页 + 信令 + `/api`，没有 `/collab`**），
> 不是仅信令；仅信令请用 `npm run dev:signal`（Docker 对应 `COLANWRITE_MODE=signal`）。

## 端口与进程

```bash
npm run stop                  # 停止占用 8443 的服务（仅 Windows）
PORT=8447 npm run stop        # 停止指定端口（仅 Windows）
PORT=8443,8447 npm run stop   # 一次停止多个端口（仅 Windows）
PORT=8444 npm run dev:full    # 换端口启动
```

> `npm run stop`（`scripts/stop.ts`）内部使用 Windows 的 `netstat`/`taskkill`，**仅适用于 Windows**；
> Linux/macOS 请使用 `./stop.sh`（等价写法：`./stop.sh --port=8447`、`PORT=8443,8447 ./stop.sh`；端口被非 coLANwrite 进程占用时加 `--force`）。

前端独立开发（热更新）：

```bash
npm run dev:client   # Vite 开发服务器，API、协同与信令转发到本机 8443
```

注意：只开 `dev:client` 不能提供协作服务，多人联调要用 `dev:full`。

## 数据与备份

完整服务默认把数据写到 `packages/server/data/`：

- `rooms.json`（v3）：房间短码、标题、房间类型 `kind`（`doc` 文档 / `sheet` 电子表格）、是否不公开在房间列表 `unlisted`、口令摘要、房主凭证摘要、关闭状态；v1 缺少 `kind` 的记录加载时按 `doc` 兼容，v1/v2 缺少 `unlisted` 的记录按公开在列表兼容，写回时升级为 v3
- `<短码>.ydoc`：Yjs 文档快照（文档房间保存富文本正文，电子表格房间保存 `sheets` 工作簿结构）；写入使用独占临时文件 + `fsync` + 原子替换（保留 Windows 短暂占用重试），失败保留旧快照并清理临时文件
- `enroll.json`（v2）：多系统选课快照 `{version:2, checksum, systems:[{id,title,ownerHash,instanceId,createdAt,updatedAt,stateVersion,phase,startAt,startedAt,closedAt,closeAt,studentIdPattern,studentIdHint,allowedStudentIds,courses[…]}], nonces:[[key,nonce],…]}`；
  `checksum` 为 `sha256(stableStringify({version:2,systems,nonces}))`（旧 v1/v2 无校验和可加载，不匹配拒绝启动并保留原文件）；`instanceId` 为新系统随机 32 位十六进制，旧 v2 缺失时回退 `legacy:<短码>:<createdAt>`。
  按系统隔离的幂等 nonce 键为 `${systemId}:${nonce}`；`ownerHash` 为创建者凭证的 SHA-256 摘要。
  `studentIdPattern` 为创建者配置的整串匹配正则（最长 120 字符），`studentIdHint` 为最多 80 字的学生端提示；
  `allowedStudentIds` 为可选允许名单（最多 2000 个学号，旧记录缺失时视为空名单不启用）。旧 v2 记录缺少这些字段时回退默认规则与空提示。
- `enroll.wal`：选课增量日志（NDJSON，每行 `{v:1,seq,ops,checksum}`），每次成功变更追加最小 `putSystem`/`deleteSystem`/`putNonce`/`deleteNonce` 并 fsync；
  加载时先读快照再按顺序重放。仅在末尾无换行且 JSON 不完整时视为崩溃残行安全截断，其他损坏/校验和错误拒绝启动且不改文件。
  压实触发：记录数 ≥500、体积 ≥1MiB、空闲 30 秒、周期 5 分钟、服务关闭或删除系统后尽力执行；先原子写快照再删除 WAL，压实失败保留 WAL 可恢复。
- `enroll.identity-keyring.json`：选课身份 token 签名密钥环（`{version:1, checksum, activeKid, keys:[{kid,secret,createdAt}]}`，权限 `0600`）；
  首次签发 token 前才创建，支持多密钥轮换与旧 token 到期前校验，不含学号、显示名、token 或系统短码。备份数据目录时需一并保留。
- `audit.jsonl`：操作审计持久化文件（NDJSON，每行一条脱敏事件 `{seq,ts,level,event,kind,fields}`，权限 `0600`，同步追加 + fsync）；
  捕获 `app.audit` scope 的事件（创建者/管理端配置变更、开始/关闭/定时、课程增删改、导出、删除、限流等），不含学号/名单/口令/令牌/请求正文。
  内存默认保留最近 2000 条（可配置，硬上限 10000）；追加达到 2000×2 条或文件达到 2 MiB 时原子压实为最近条目；
  重启时跳过损坏/残缺行（不阻止启动）、修复非单调 `seq` 并压实。写入/压实失败只告警一次并降级为内存记录，不影响业务。
  `COLANWRITE_DATA_DIR` 随数据目录一起备份；可用 `StackOptions.auditFile`（`null` 仅内存）、`auditMaxEntries`、`auditMaxFileBytes`、`auditCompactAfterEntries` 调整。
- `export-jobs/`：后台导出任务目录（默认 `DATA_DIR/export-jobs`；`StackOptions.exportJobsDir` 覆盖，传 `null` 禁用后台任务）。
  `jobs.json` 原子保存最近任务元数据（全局上限默认 100 条；成功/失败后保留 24 小时并自动清理），`<任务ID>.bin` 为已完成导出文件
  （写入时先写 `<任务ID>.bin.tmp`、fsync 后原子替换）。不保存创建者凭证或原始请求，但 `.bin` 包含完整导出结果（与对应 `.xlsx`/`.csv` 同敏感级别，备份/权限按导出数据对待）。
  服务重启后 `queued`/`running` 任务会重新排队，已成功的文件仍可下载；关停时进行中的写盘会中断并回到 `queued`，不记为失败。
- `forms.json`（v2）：收集表标题、列定义（服务端分配的 `c1…`）、已开放分片数、生命周期状态 `status`（`open`/`closed`/`archived`，旧记录默认 `open`）、
  截止时间 `deadlineAt`（毫秒时间戳或 `null`，旧记录默认 `null`）与 `ownerHash`（创建者凭证摘要）；新写入文件带 SHA-256 校验和 `checksum`
  （旧文件缺少该字段仍兼容读取，校验不匹配会拒绝启动并保留原文件）
- `forms.wal`：收集表元数据增量日志（NDJSON，每行 `{v:1,seq,ops,checksum}`），每次成功变更按与上次持久化基线的差异只追加变更/新建/删除的
  `putForm`/`deleteForm`（例如开放新分片只追加该表单），并 fsync；加载时先读快照再重放。仅在末尾无换行且 JSON 不完整时视为崩溃残行安全截断，
  其他损坏/校验和错误拒绝启动且不改文件；WAL 追加失败会截断回滚并随调用方一起回滚内存、返回 503。
  压实触发：记录数 ≥500、体积 ≥1MiB、空闲 30 秒、周期 5 分钟、服务关闭或删除收集表后尽力执行；先原子写快照再删除 WAL，压实失败保留 WAL 可恢复。
  因此 `forms.json` 可能落后于最近尚未压实的元数据变更，直接读取数据目录时需同时考虑 `forms.wal`（备份前停服会自动压实）。
- `collect-<收集表短码>-shard-<n>.ydoc`：收集表分片行数据快照（删除行默认写入 `_deleted` 墓碑，创建者可通过压实接口物理清理）

重启后恢复登记、正文、收集表元数据、选课名单与后台导出任务队列，在线人数从零统计。备份时先停服（会尽力把 `enroll.wal`/`forms.wal` 压实进快照，并等待进行中的后台导出回到队列），再复制整个目录
（含 `enroll.wal`、`forms.wal`、可选密钥环与 `export-jobs/`）。`COLANWRITE_DATA_DIR` 可指定独立目录，不要让多个实例共写。

Windows 上文件被短暂占用时，注册表保存会重试原子替换（最多约 150ms）。
持续失败会保留旧文件并回滚内存修改，接口返回 503；不要把失败的操作当成已保存。
`enroll.json`、`enroll.wal`、`forms.json`、`forms.wal`、密钥环与 `export-jobs/jobs.json`/`.bin` 同样使用临时文件/追加 + fsync + 原子替换（Windows 有限重试），
失败会回滚内存状态；选课名额与收集表元数据均为单实例权威，不要让多个实例共写同一数据目录。
房间文档 `<短码>.ydoc` 同样原子落盘；读取损坏或不可读的 `.ydoc` 时 fail-closed 拒绝加载并保留原文件，不会用空文档覆盖。
房间生命周期：创建后从未连接的未使用房间自 `createdAt` 起计空闲；在线期间不计空闲；断开连接或关闭后从空闲起点计时。
完整服务每分钟检查一次空闲房间。登记达到 500 个时，新建前也会检查。空闲超过 30 分钟且没有在用或已保存的文档才会回收，已保存的文档及其房间登记保留到管理员显式删除。重启后未记录空闲起点的房间从重启时重新计时。

### 应用凭证、旧数据与身份 token

- 创建收集表（`POST /api/forms`）或选课系统（`POST /api/enroll/systems`）时，服务端只在创建响应中返回一次
  随机 `ownerToken`，随后只把 `hashPassword(ownerToken)` 摘要写入 `forms.json` / `enroll.json`。
  明文凭证由用户浏览器保存在 `localStorage`（`colanwrite:ownedCollectForms` / `colanwrite:ownedEnrollSystems`），
  服务端不提供后门找回；换浏览器或清理站点数据后无法直接进入管理后台/创建者视图。
- 界面主题偏好由浏览器保存在 `localStorage`（`colanwrite:theme`，`light`/`dark`），仅影响本机显示、不属于服务端数据，可安全清除；未选择时跟随系统配色。暗色模式下文档纸张仍保持浅色，详见 [ui-theme.md](./ui-theme.md)。
- 管理权限一次性转移码（无后门的多设备/换机恢复）：仍持有当前 `ownerToken` 的设备可在管理界面或
  `POST /api/enroll/systems/:id/owner-transfer`、`POST /api/forms/:id/owner-transfer`（Bearer 持有者凭证）生成
  12 位一次性码（`XXXX-XXXX-XXXX`，有效期 10 分钟，响应返回 `{code, expiresAt}`）；新设备通过
  `POST /api/owner-transfer/redeem`（`{code}`）兑换，服务端原子认领后轮换目标 `ownerHash` 并返回新的
  `ownerToken`（旧设备保存的凭证立即失效）。转移码只在内存中保存规范化码的 SHA-256 摘要、不落盘，
  服务重启后未使用的码自动失效；同一进程最多 1000 个活跃码，单码单次使用；原设备凭证已丢失时仍无绕过方式。
- 旧版 v1 数据没有 `ownerHash`：`forms.json` 的 v1 表单加载为不可管理、不可公开、不可协同的存档；
  `enroll.json` 的 v1 状态迁移为短码 `ARCH24` 的隐藏系统（`ownerHash:null`），旧 nonce 键迁移为 `ARCH24:<nonce>`。
  下一次成功变更会把文件重写为 v2，存档仍保留在文件中；公开、创建者管理、选课与 `/api/join` 均不暴露它，
  仅服务端后台列表以 `hasOwner:false` 标记显示，允许管理员清理残留旧数据。
  加载时已过期的 nonce 会被直接跳过，不会让整个文件判坏。
- 选课身份 token 为无状态 HMAC-SHA256 签名令牌（`payload` 含版本、`kid`、系统短码与 `instanceId`、学号、显示名、provider/provisional、签发/过期时间），
  默认 TTL 2 小时，长度上限 2048 字符（与创建者 Bearer 的 128 字符上限分开），常量时间校验签名；
  `enroll.json` / `enroll.wal` 不写入身份 token 或认证票据，密钥环不写入学号或显示名。服务重启后旧 token 在密钥环存在且未过期时仍有效；
  篡改、过期、错系统、系统删除或同短码重建（`instanceId` 变化）、未知 `kid` 均拒绝。密钥环丢失后旧 token 失效，学生端收到 401 会清除本地会话并提示重新验证身份。
  可通过 `COLANWRITE_ENROLL_IDENTITY_TTL_MS` 覆盖 TTL（上限 7 天）；设置 `COLANWRITE_ENROLL_IDENTITY_SECRET` 时使用固定共享密钥（优先，不读写密钥环文件），
  也可在 `EnrollService` 选项中使用 `identitySecret`/`identityTtlMs`/`identityKeyFile`（`identityKeyFile:null` 仅内存）；`rotateIdentityKey()` 轮换激活密钥并保留旧密钥供未过期 token 校验。
  公网多实例或共享密钥场景应显式配置同一 `COLANWRITE_ENROLL_IDENTITY_SECRET`；密钥环损坏会拒绝启动并保留原文件。
- 身份识别实现默认按运行环境选择：非生产环境使用 `LocalPlaceholderIdentityVerifier`（`local-placeholder`、`provisional:true`）；
  `NODE_ENV=production` 且未显式设置 `COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1` 时默认 fail-closed 为
  `DisabledEnrollIdentityVerifier`（`unconfigured`、`provisional:false`），识别返回 503 `UNAVAILABLE`，不会签发身份 token。
  生产接入真实认证时通过 `StackOptions.enrollIdentityVerifier` 注入自定义 `EnrollIdentityVerifier`；仅在明确接受演示风险时才设置
  `COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1` 启用占位实现（启动日志会 `enroll-identity-provisional` 提示）。
  创建者还可配置 `allowedStudentIds` 允许名单，启用后只有名单内且通过 verifier/正则的学号能识别。
- 收集表分片 Y.Doc 的协同鉴权口令摘要来自 `forms.json` 的 `ownerHash`；未登记/未开放分片与无凭证遗留表单一律拒绝连接。
  填写者不连接 Y.Doc，只通过 `POST /api/forms/:id/responses` 提交，由服务端校验并写入分片；公开接口只返回
  `id/title/columns/status/deadlineAt`（不含行、汇总、分片数与创建者信息）。
- `/enroll-ws?system=<短码>` 只广播脱敏公开快照（课程容量/已选/剩余/版本，无名单、无他人学号），不同系统连接互不订阅；
  完整名单只通过带创建者 `Authorization: Bearer` 的 `/api/enroll/systems/:id/admin` 返回。
- 选课生命周期：系统记录 `phase`（`pending`/`open`/`closed`）、`startAt`（计划开始）、`startedAt`、`closeAt`（计划自动关闭）、`closedAt` 持久化在
  `enroll.json`/`enroll.wal`。新建系统为 `pending`；旧 v2 数据缺字段时按 `open`/`closeAt:null` 兼容。创建者接口 `POST .../start`（手动开始，
  已开始幂等、已结束 409）、`POST .../schedule`（`{startAt: null | 毫秒时间戳}`，仅 pending 且必须晚于当前时间、早于已设 `closeAt`）、
  `POST .../schedule-close`（`{closeAt: null | 毫秒时间戳}`，pending/open 可设，必须晚于当前时间；pending 且已设定时开始时必须晚于 `startAt`；`null` 取消）、
  `POST .../close`（pending/open 可关闭，closed 幂等但不可重新开始；手动关闭会清空 `closeAt`）。所有变更按系统队列持久化、失败回滚 503 并广播。
- 定时开始/结束由服务内 250ms 扫描触发 `processDueSchedules()`：到点将 `pending` 原子转为 `open`（`startedAt` 记录计划时间），
  或将到期的 pending/open 原子转为 `closed`（`closedAt` 记录计划结束时间并清空 `startAt`/`closeAt`，未开始的系统保持 `startedAt=null`），
  广播公开快照；持久化失败回滚并在下一轮重试。读取快照与选课裁决也会识别到点状态（先开始、后关闭）；服务关闭时清理扫描定时器。
- 阶段约束：pending/closed 阶段 `enroll`/`drop` 返回业务失败 `NOT_STARTED`/`CLOSED`（HTTP 200），不改变名额；
  公开快照始终保留课程与名额供查看。`identify` 不受阶段限制，结束后学生可重新识别并通过 `viewer.enrolled`
  查看个人选课结果；学生端结束后隐藏选课/退课按钮并展示个人结果卡片。
- 课程批量导入（管理后台，浏览器本地）：支持 `.csv`（UTF-8，上限 1 MB）与 `.xlsx`（上限 5 MB，复用安全 ZIP 预检，仅读取第一个工作表），文件不上传服务器。
  表头需包含 `课程编号/课程ID/id`、`课程标题/课程名称/title`、`容量/capacity`（未知列、重复列或空列名拒绝）；行级错误、重复编号、已存在课程与
  `MAX_COURSES` 上限在预览阶段全部列出并阻止导入。确认后按行序逐门调用现有 `addEnrollCourse`（`POST /api/enroll/systems/:id/courses`），
  不新增批量写接口；成功/失败按行报告，部分失败保留已成功课程并提示修正文件后重试，鉴权失败立即停止后续行。
- 学生标识规则：创建者 `POST /api/enroll/systems/:id/identity-config`（Bearer，`{pattern, hint?, allowedStudentIds?}`）保存规则、提示与允许名单，
  规则变更只影响之后的新识别/新选课/新入名单，不回改已有名单；规则收紧后旧学生仍可退课但不能再按新规则选课。
  正则校验为保守安全子集：拒绝反向引用、后行断言、Unicode 属性转义、嵌套/连续量词、重复分支、超过 256 次的有界重复与非法范围。
  `allowedStudentIds` 省略保留原名单、`null`/空数组清空、数组经规范化去重并逐项匹配生效正则；名单只出现在创建者管理接口中，
  公开接口与 `/enroll-ws` 广播随 `stateVersion` 同步返回 `system.studentIdPattern`/`studentIdHint`/`system.allowlistEnabled`，绝不包含学号列表。
  不在名单内的学号识别返回 `{ok:false,reason:'REJECTED'}`（HTTP 401），不签发身份 token。
- 收集表生命周期与受控修改：`POST /api/forms/:id/settings`（Bearer，`{title?, status?, deadlineAt?}`）修改标题/状态
  （`open`/`closed`/`archived`，`archived` 为终态）与截止时间（毫秒时间戳或 `null`）；关闭、归档或超过截止时间后
  `POST /api/forms/:id/responses` 返回 409 `{error, reason}`。公开表头只返回 `id/title/columns/status/deadlineAt`。
- 收集表列与单条记录：`POST /api/forms/:id/columns`（Bearer）只允许保留已有列 ID/类型/顺序并修改标题、必填或追加选项；
  可追加新列（服务端分配后续 `cN`），不能删除列、改类型或删除既有选项。`POST /api/forms/:id/rows/:rowId/update`
  （`{answers}` 部分列更新）与 `POST /api/forms/:id/rows/:rowId/delete`（墓碑删除）只对创建者开放并写回分片 Y.Doc；
  `POST /api/forms/:id/compact` 物理移除分片中 `_deleted` 墓碑行。提交接口支持可选 `clientToken`（8–64 位 `[A-Za-z0-9_-]`），
  同一表单的内存幂等缓存（10 分钟、最多 1000 条/表，重启清空）内重复提交返回首次结果；单表有效行数上限默认 20000，
  可用 `COLLECT_MAX_TOTAL_ROWS` 覆盖。
- 公开只读快照（`GET /api/enroll/systems/:id/public` 与 `GET /api/forms/:id/public`）支持 ETag 与 `If-None-Match`：
  内容未变时返回 304（保留 `Cache-Control: no-store`）；版本号/内容变化后 ETag 随之变化。
- Excel / CSV 导出：`GET /api/enroll/systems/:id/export.xlsx`、`GET /api/forms/:id/export.xlsx`（`application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`）
  与 `GET /api/enroll/systems/:id/export.csv`、`GET /api/forms/:id/export.csv`（`text/csv; charset=utf-8`）需要对应创建者 Bearer（选课系统另接受具备对应角色权限的管理员 Bearer），
  以分块 HTTP 响应流式发送（无 `Content-Length`，客户端中断时结束流并释放导出互斥）：`.xlsx` 默认 DEFLATE 压缩；
  `.csv` 为 UTF-8（默认 BOM）、CRLF、文本公式注入防护（危险前缀前置 `'`）的单表扁平明细，不含统计汇总/系统信息工作表。
  响应头包含 ASCII 回退与 UTF-8 `Content-Disposition`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`，
  并记录审计事件 `enroll-exported`/`collect-exported`（含 `format: xlsx|csv` 与实际写出字节数）。
  收集表导出只包含未删除行并与汇总同口径；选课导出包含系统信息、课程汇总、完整名单（仅创建者或已签发管理员凭证；CSV 为每课每生一行的扁平名单，空课程输出空学号行）。
  日期/数字在 `.xlsx` 中带 Excel 语义格式。服务端 `.xlsx` 导出的相关数据表带交互式表格与 AutoFilter（`xl/tables/tableN.xml` + 工作表关系/内容类型），
  收集表 `select` 列在 `填写数据` 数据区附带列表数据验证下拉（空表/非法表头自动跳过，内联选项含逗号/换行或超 255 字符时跳过验证）。浏览器电子表格房间的本地导出也在表头合法且至少两行的数据表上启用交互式表格（ListObject + AutoFilter，空表/单行/非法或重复表头自动跳过），也会导出房间内配置的下拉验证和当前公式计算结果。
  `/enroll/admin` 与 `/collect` 首页的「我创建的…」列表还可勾选多个资源导出选中 ZIP 或 CSV ZIP：浏览器用本机保存的各自创建者凭证顺序调用对应格式的导出接口（`.xlsx` 或 `.csv`），并在本地打包（两种格式分入口不混装；CSV 条目原样写入外层 ZIP，均带中文条目名 UTF-8 标志）；本地批量路径单条失败会继续其余条目并提示失败明细，全部失败不下载。批量 CSV 逐项预检规模，达到单资源确认阈值（选课 2000 条/收集表 5000 行）会先二次确认。
  另提供服务端跨资源流式归档 `POST /api/export-archive`：body 按资源列出 `kind`/短码/各自 `ownerToken`（最多 50 个，不接受管理员凭证），全部校验通过并占用导出互斥后以 `streamZip` 流式返回 `application/zip`；任一资源失败整体失败，不记录令牌。共享 ZIP 层已支持 ZIP64（条目数/大小超过 32 位或显式 `zip64: true`）。实现细节见 [excel-export.md](./excel-export.md)；后续优化建议见 [optimization-roadmap.md](./optimization-roadmap.md)。
- 电子表格房间：与文档房间共用短码、口令、观察者、邀请、P2P/服务器模式、离线缓存与 `<短码>.ydoc` 落盘；房间记录以 `kind='sheet'` 区分，邀请链接带 `type=sheet`。表格上限为 20 个工作表、每表 2000 行 × 100 列、非空单元格 20000、单格 32767 字符。Excel 导入/导出均在浏览器本地完成，不经过服务端 API、不上传文件；只读观察者可导出但不可导入。限制与 ZIP 预检见 [excel-export.md](./excel-export.md) 第 5 节。
- Word（`.docx`）导入/导出：在文档编辑页侧栏「导入 / 导出」由浏览器本地完成，不经过服务端、不上传文件；导入上限 5 MB 并做 ZIP 预检，导出不抓取外链图片；观察者可导出不可导入。`.doc` 旧格式不支持，会提示另存为 `.docx`。详见 [decisions.md](./decisions.md) ADR-019。

### 应用层限流、冷却与管理入口防护

所有状态都在单进程内存中（重启清零，单实例部署），Nginx 限流仍建议保留作为外层兜底。

- **动作令牌桶**（按 `IP|作用域`，默认每分钟：`identify` 60、`enroll` 120、`drop` 120、`formSubmit` 60、`create` 30、
  `settings` 30、`columns` 30、`export` 12、`ownerTransfer` 20；突发容量等于每分钟阈值）：超限返回 429 JSON
  `{error}` 与 `Retry-After`（秒）。用 `RATE_LIMIT_<ACTION>_PER_MIN` 覆盖（动作名大写、下划线分隔；`0` 表示该动作不限流），
  `RATE_LIMIT_DISABLED=1` 全局关闭动作限流，`RATE_LIMIT_MAX_ENTRIES` 限制条目上限。
  房间创建 `POST /api/rooms` 也按 `requestIp` 复用 `create` 令牌桶（与表单/选课创建共用阈值与 `RATE_LIMIT_CREATE_PER_MIN`）。
- **失败冷却**：选课 `identify` 的 `INVALID`/`REJECTED` 失败按 `IP|系统` 累计，默认 60 秒内 5 次封禁 5 分钟；
  创建者凭证失败按 `类型|IP|短码` 共用同一键（覆盖选课/收集表所有创建者接口），默认同样 5 次/60 秒/5 分钟；
  `RATE_LIMIT_COOLDOWN_MAX_FAILURES`/`_WINDOW_MS`/`_BLOCK_MS` 可调；管理令牌失败默认 5 次/60 秒/5 分钟，可用
  `ADMIN_MAX_FAILURES`/`ADMIN_WINDOW_MS`/`ADMIN_BLOCK_MS` 调整；房间创建者 close/title 失败冷却可用
  `OWNER_MAX_FAILURES`/`OWNER_WINDOW_MS`/`OWNER_BLOCK_MS` 调整。封禁返回 429 与 `Retry-After`。
- **导出互斥**：同一选课系统/收集表同一时刻只允许一个 `.xlsx`/`.csv` 导出构造过程，占用中返回 409；导出仍受动作限流约束。
- **输入上限**：请求体最大 1 MB；创建者 Bearer 凭证最长 128 字符；`identify` 的 `credential` 最长 512 字符（不记录原值/学号）。
- **管理入口来源限制**：`/admin`、`/admin/*` 与 `/api/admin/*` 默认只允许回环/私有/链路本地/ULA 地址访问，否则 403；
  仅信任 `COLANWRITE_TRUSTED_PROXIES` 中显式列出的代理地址或 CIDR。转发链从右侧识别，跳过可信代理后以客户端地址判定。`ADMIN_ALLOWED_IPS`、`ADMIN_ALLOWED_CIDRS`
  （逗号分隔）可追加白名单；`ADMIN_ALLOW_PUBLIC=1` 可显式放开给公网（不推荐，应改用 VPN/Tailscale/内网入口）。
- 浏览器按后端协议、主机、端口分开保存房间、收集表、选课系统的创建者与管理凭证。加入使用其他后端的房间时，原后端的本机凭证仍保留在原分区。升级前未记录后端地址的凭证保留在原位置，应用不会自动导入或发送。系统管理员切回实际管理的后端重新登录，选课管理员可在原后端重新输入令牌。已有收集表或选课系统可通过仍持有有效权限的设备生成转移码恢复管理。
- **管理令牌存储**：`/admin` 页面仅把管理令牌保存在当前标签页 `sessionStorage`（旧版 localStorage 记录会自动迁移并清除），
  关闭标签页后需重新输入；`ADMIN_TOKEN` 长度 8–128 仍兼容，短于 32 仅告警推荐，短于 8 退回随机令牌。
- 审计事件新增 `enroll-identify`（只记录 provider/provisional/IP，不含凭证或学号）、`enroll-identify-failed`（reason）、
  `enroll-identify-throttled`、`enroll-system-close-scheduled`（system/closeAt/IP）、`owner-auth-failed`/`owner-auth-throttled`、`collect-settings-updated`、`collect-columns-updated`、
  `collect-response-updated`、`collect-response-deleted`、`collect-compacted`、`enroll-owner-transfer-issued`、`collect-owner-transfer-issued`、
  `owner-transfer-redeemed`、`admin-network-denied`、`feature-rate-limited`、`export-busy`。

### 本地 / 远程 MCP

`npm run mcp` 默认启动 `packages/mcp` 本地 stdio MCP 服务，将房间/收集表/选课/导出暴露为工具，不监听额外端口。
配置示例（复制为已被忽略的 `.mcp.json` 并填写本机密钥，参考 [.mcp.example.json](../.mcp.example.json)）、
环境变量（`COLANWRITE_URL`、`COLANWRITE_ADMIN_TOKEN`、`COLANWRITE_OWNER_TOKENS` / `COLANWRITE_OWNER_TOKENS_FILE`、
`COLANWRITE_CA_FILE`、`COLANWRITE_EXPORT_DIR` 等）、工具/资源/提示词清单与权限边界见 [mcp.md](./mcp.md)。
设置 `COLANWRITE_MCP_HTTP_PORT` 或 `COLANWRITE_MCP_TRANSPORT=http` 可启用可选 Streamable HTTP 传输（端点 `/mcp`），
必须配置专用 `COLANWRITE_MCP_HTTP_TOKEN`（≥32 字符，拒绝复用 `ADMIN_TOKEN`/创建者凭证）；默认仅绑定 `127.0.0.1`，
远程暴露需 `COLANWRITE_MCP_HTTP_ALLOW_REMOTE=1` 并前置 HTTPS 反向代理。MCP 日志走 stderr，stdio 的 stdout 仅输出 MCP 协议 JSON；不要把令牌写入仓库或提交的配置。

### 服务端后台管理与统一短码

- 统一入房解析：`GET /api/join/<短码>` → `{ kind: 'room'|'collect'|'enroll', code, title, ... }`；房间附带
  `hasPassword`/`closed`，不会返回收集表列定义/行数据、选课名单或任何凭证。未找到返回 404，非法短码 400。
  新分配文档房间/收集表/选课系统短码时互相避让；旧数据若跨类型撞码，解析顺序为文档房间 → 收集表 → 选课系统。
- `/admin` 面板与 `/api/admin/rooms` 需要管理令牌，且默认只允许内网/回环来源（见上节「管理入口来源限制」）。`GET /api/admin/rooms` 返回文档房间 `rooms`、收集表摘要 `collectForms`
  （`id/title/createdAt/updatedAt/shardCount/columnCount/hasOwner/diskBytes`）、选课系统摘要 `enrollSystems`
  （`id/title/createdAt/updatedAt/stateVersion/courseCount/enrolledCount/hasOwner`）、`stats`（含 `collectForms`/`enrollSystems`）
  与 `runtime`。列表绝不返回 `ownerHash`、`ownerToken`、填写行内容或学生名册。
- 操作审计视图：`/admin` 的「操作审计」区块调用 `GET /api/admin/audit`（Bearer 管理令牌，沿用管理入口来源限制与失败冷却），
  `/enroll/admin` 当前系统的「操作审计」区块调用 `GET /api/enroll/systems/:id/audit`（Bearer 创建者或管理员凭证，强制限定当前系统并隐藏 `ip`）。
  选课管理员按角色鉴权：`view` 可读后台快照/审计/导出，`manage` 可改课程/规则/时间/候补/确认策略，`delete` 还可删除系统，`owner` 额外可签发/撤销管理员与生成转移码。
  两者返回 `{entries,nextBeforeSeq,total}`：`entries` 按 `seq` 倒序（最新在前），每条 `{seq,ts,level,event,kind,fields}`；
  支持 `kind`（`room|collect|enroll|system`）、`system`/`form`/`room` 短码、`event` 精确事件名、`level`（`info|warn|error`）、
  `beforeSeq`（别名 `cursor`，排他游标，`seq < beforeSeq`）与 `limit`（默认 100，上限 200）；非法参数 400，审计未启用 404。
  客户端只做首次加载与手动刷新（无自动轮询），支持本地按类型/关键字筛选；管理端视图保留 IP 供排障，创建者视图不含其他系统/全局事件与 IP。
  记录字段在日志脱敏基础上二次过滤：口令/令牌/密钥、学号/姓名/名单/身份凭证与请求/响应正文一律替换为 `[redacted]` 或不记录。
- 删除路由：`DELETE /api/admin/rooms/<短码>`（已有）、`DELETE /api/admin/collect-forms/<短码>`、
  `DELETE /api/admin/enroll-systems/<短码>`；创建者删除自己的选课系统用 `POST /api/enroll/systems/<短码>/delete`
  （Bearer 创建者凭证）。管理删除不可恢复。
- 房间删除：先移除注册表记录，再拒绝旧连接继续写入并关闭连接、抑制待处理/卸载落盘、卸载活跃 Hocuspocus 文档并删除
  `<短码>.ydoc`；旧文档对象按对象标记丢弃，删除后的延迟/卸载保存不会复活 `.ydoc`。若卸载或删文件失败返回 503，
  恢复 `rooms.json` 中的房间记录并保留原文件，便于重试或恢复连接。
- 收集表删除：与填写提交按表单串行，持久化 `forms.json`/`forms.wal` 成功后逐个断开分片连接、抑制延迟落盘、卸载 Hocuspocus 文档并删除
  `collect-<短码>-shard-<n>.ydoc`，随后尽力压实元数据；写入失败会回滚记录并返回 503，不删任何分片。响应中的 `filesRemoved` 为实际删除文件数。
- 选课系统删除：与选课/课程操作按系统串行，清理选课快照/WAL 中该系统及 `${systemId}:*` nonce 后广播（该系统的签名身份 token 因系统不存在失效，同短码重建也因 `instanceId` 变化拒绝旧 token），
  `/enroll-ws?system=<短码>` 会关闭该系统的在线订阅；持久化失败整体回滚并返回 503。删除后公开/识别/管理接口与 `/api/join` 均 404。
- 创建者列表删除：`/enroll/admin` 的“我创建的选课系统”支持逐条删除与全选批量删除，每项使用本机保存的创建者凭证调用
  `POST /api/enroll/systems/<短码>/delete`；成功或返回 404 后移除本机记录，失败项保留并提示错误，便于稍后重试。

### 第三方依赖与许可

所有第三方组件以 npm 依赖方式使用，未修改源码；`.xlsx` / `.docx` 解析与生成库在客户端按需加载，运行时不从公网 CDN 加载。
版本、许可证、用途与再分发注意事项（发布便携包、Docker 镜像或静态构建产物需保留许可声明）见 [third-party.md](./third-party.md)。

## 服务能力声明

`GET /api/info` 无需鉴权，任何模式下可用：

```bash
curl -sk https://<主机>:8443/api/info
```

返回服务名、协议版本、版本号、运行模式、能力与端点（下面是完整服务 `full` 模式的示例；`mode` 可能是 `full` / `backend` / `p2p` / `signaling`）：

```json
{
  "service": "colanwrite",
  "protocol": 1,
  "version": "0.5.0",
  "mode": "full",
  "capabilities": {
    "static": true,
    "collab": true,
    "signaling": true,
    "rooms": true,
    "roomPassword": true,
    "readonly": true,
    "persistence": true,
    "export": ["md", "html", "pdf"],
    "enroll": true,
    "forms": true,
    "exportJobs": true,
    "websocketCompression": true
  },
  "endpoints": {
    "info": "/api/info",
    "health": "/api/health",
    "api": "/api",
    "collab": "/collab",
    "signaling": "/signaling",
    "enroll": "/api/enroll",
    "enrollEvents": "/enroll-ws",
    "forms": "/api/forms"
  },
  "auth": {
    "roomPassword": true,
    "admin": true
  },
  "limits": {
    "maxBodyBytes": 1048576
  }
}
```

- `mode`：`full` / `backend` / `p2p` / `signaling`（例如仅信令时返回 `signaling`；`backend`、`signaling` 等模式下 `static`、`collab` 及对应端点会按实际能力为 `false` / `null`）
- `/api/health` 与 `/api/info` 始终可用
- 房间 API、选课/收集表接口只在 `rooms` / `enroll` / `forms` 为 `true` 时提供（仅信令时均为 `false`）
- 不会返回房间、在线人数、令牌、口令或磁盘路径
- `websocketCompression`：`/collab`、`/signaling` 与 `/enroll-ws` 是否启用 per-message-deflate（RFC 7692）。
  默认开启：小于 1024 字节的消息不压缩，双向关闭上下文接管，同时压缩/解压上限 10；
  浏览器与 Node `ws` 客户端会自动协商，无需客户端改动。低性能设备可通过 `WS_COMPRESSION=0`（或 `false`/`off`/`no`/`disabled`）关闭；
  Nginx 等反向代理只需透传 WebSocket 升级头，不需要额外压缩配置
- 前端 `/status` 会展示这些能力；当 `collab: false` 时，编辑页自动使用 P2P 并禁用服务器模式切换

## 日志

默认写 stdout，错误写 stderr：

```bash
LOG_LEVEL=debug npm run dev:full              # error | warn | info | debug（默认 info）
LOG_FORMAT=json npm run dev:full              # text | json（默认 text）
LOG_FILE=logs/app.log npm run dev:full        # 写入文件（自动创建父目录）
LOG_MAX_BYTES=5242880 LOG_MAX_FILES=3 npm run dev:full   # 5 MiB 轮转、保留 3 个历史文件（默认）
```

`LOG_LEVEL` 控制控制台和 `LOG_FILE` 的输出。操作审计独立接收 `app.audit` 的 info、warn 和 error 事件，调高日志级别后仍会记录。

主要 scope：

- `app.audit`：建房、关房、改名、删除、选课/收集表配置与生命周期、课程/导出/删除等（actor=owner/admin）；同时持久化到 `audit.jsonl`，可在 `/admin` 与 `/enroll/admin` 的「操作审计」区块查询
- `app.auth`：鉴权通过、口令错误、房间关闭/不存在、限流封禁
- `app.api` / `app.http`：管理令牌失败、凭证失败、非法请求、静态资源异常
- `app.signaling` / `app.discovery` / `app.store`：连接、心跳、UDP 通告、存储重试

日志不会记录口令、令牌、正文或请求体。默认写 stdout/stderr，适合交给 journald/syslog；
设置 `LOG_FILE` 后按阈值轮转为 `<文件>.1`…`<文件>.N`（`LOG_MAX_BYTES` 默认 5 MiB，`LOG_MAX_FILES` 默认 3、最大 20，`0` 表示超限时截断），
文件写入/轮转失败时回退到 stderr，避免日志静默丢失。公网部署仍保留 Nginx access log。

## 管理令牌

`/admin` 可以关闭任意房间，令牌必须保管好。默认随机生成并打印一次，也可以固定：

```bash
ADMIN_TOKEN=my-long-admin-token npm run dev:full
npm run dev:full -- --admin-token=my-long-admin-token
```

- 长度 8–128；推荐至少 32 位随机串（8–31 位可启动但会打印 `app.admin token-short-recommendation` 告警）
- 启动参数不合法会直接退出
- 环境变量过短会打印 `app.admin token-too-short` 并退回随机令牌
- 不要把令牌提交到仓库
- 管理页默认仅允许内网/回环访问；确需公网入口时优先使用 VPN/Tailscale，或通过 `ADMIN_ALLOWED_IPS`/`ADMIN_ALLOWED_CIDRS` 指定来源；
  `ADMIN_ALLOW_PUBLIC=1` 仅作为明确接受风险的兜底
- 页面只在 `sessionStorage` 保存令牌（关闭标签页失效），并对连续错误令牌执行冷却（429 `Retry-After`）

## 局域网发现

服务端每 3 秒通过 UDP 41234 广播大厅和最多 10 个房间的预览。

```bash
npm run discover                 # 等待 7 秒接收通告
COLANWRITE_DISCOVERY=0 npm run dev:full   # 关闭通告
```

收不到通告时，用二维码或手动输入短码，不影响协作。
