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

- `rooms.json`（v2）：房间短码、标题、房间类型 `kind`（`doc` 文档 / `sheet` 电子表格；v1 缺少 `kind` 的记录加载时按 `doc` 兼容处理，写回时升级为 v2）、口令摘要、房主凭证摘要、关闭状态
- `<短码>.ydoc`：Yjs 文档快照（文档房间保存富文本正文，电子表格房间保存 `sheets` 工作簿结构）
- `enroll.json`（v2）：多系统选课状态 `systems[{id,title,ownerHash,createdAt,updatedAt,stateVersion,phase,startAt,startedAt,closedAt,studentIdPattern,studentIdHint,courses[…]}]`
  与按系统隔离的幂等 nonce 缓存（键 `${systemId}:${nonce}`）；`ownerHash` 为创建者凭证的 SHA-256 摘要。
  `studentIdPattern` 为创建者配置的整串匹配正则（最长 120 字符），`studentIdHint` 为最多 80 字的学生端提示；旧 v2 记录缺少这两个字段时回退默认规则与空提示。
- `forms.json`（v2）：收集表标题、列定义（服务端分配的 `c1…`）、已开放分片数与 `ownerHash`（创建者凭证摘要）
- `collect-<收集表短码>-shard-<n>.ydoc`：收集表分片行数据快照

重启后恢复登记、正文、收集表元数据与选课名单，在线人数从零统计。备份时先停服，再复制整个目录。
`COLANWRITE_DATA_DIR` 可指定独立目录，不要让多个实例共写。

Windows 上文件被短暂占用时，注册表保存会重试原子替换（最多约 150ms）。
持续失败会保留旧文件并回滚内存修改，接口返回 503；不要把失败的操作当成已保存。
`enroll.json` 与 `forms.json` 同样采用临时文件 + fsync + 原子替换（Windows 有限重试），
失败会回滚内存状态；选课名额与收集表元数据均为单实例权威，不要让多个实例共写同一数据目录。

### 应用凭证、旧数据与身份 token

- 创建收集表（`POST /api/forms`）或选课系统（`POST /api/enroll/systems`）时，服务端只在创建响应中返回一次
  随机 `ownerToken`，随后只把 `hashPassword(ownerToken)` 摘要写入 `forms.json` / `enroll.json`。
  明文凭证由用户浏览器保存在 `localStorage`（`colanwrite:ownedCollectForms` / `colanwrite:ownedEnrollSystems`），
  服务端不提供找回接口；换浏览器或清理站点数据后无法进入管理后台/创建者视图。
- 旧版 v1 数据没有 `ownerHash`：`forms.json` 的 v1 表单加载为不可管理、不可公开、不可协同的存档；
  `enroll.json` 的 v1 状态迁移为短码 `ARCH24` 的隐藏系统（`ownerHash:null`），旧 nonce 键迁移为 `ARCH24:<nonce>`。
  下一次成功变更会把文件重写为 v2，存档仍保留在文件中；公开、创建者管理、选课与 `/api/join` 均不暴露它，
  仅服务端后台列表以 `hasOwner:false` 标记显示，允许管理员清理残留旧数据。
  加载时已过期的 nonce 会被直接跳过，不会让整个文件判坏。
- 选课身份按 token 只在 `EnrollService` 内存 Map 中保存（默认 `LocalPlaceholderIdentityVerifier`，
  TTL 2 小时、最多 5000 个、绑定系统），`enroll.json` 不包含学号身份 token 或认证票据。
  服务重启后学生需重新调用 `/identify`；课程、名单与名额不会丢失。
- 收集表分片 Y.Doc 的协同鉴权口令摘要来自 `forms.json` 的 `ownerHash`；未登记/未开放分片与无凭证遗留表单一律拒绝连接。
  填写者不连接 Y.Doc，只通过 `POST /api/forms/:id/responses` 提交，由服务端校验并写入分片；公开接口只返回表头（`id/title/columns`）。
- `/enroll-ws?system=<短码>` 只广播脱敏公开快照（课程容量/已选/剩余/版本，无名单、无他人学号），不同系统连接互不订阅；
  完整名单只通过带创建者 `Authorization: Bearer` 的 `/api/enroll/systems/:id/admin` 返回。
- 选课生命周期：系统记录 `phase`（`pending`/`open`/`closed`）、`startAt`、`startedAt`、`closedAt` 持久化在
  `enroll.json`。新建系统为 `pending`；旧 v2 数据缺字段时按 `open` 兼容。创建者接口 `POST .../start`（手动开始，
  已开始幂等、已结束 409）、`POST .../schedule`（`{startAt: null | 毫秒时间戳}`，仅 pending 且必须晚于当前时间）、
  `POST .../close`（pending/open 可关闭，closed 幂等但不可重新开始）。所有变更按系统队列持久化、失败回滚 503 并广播。
- 定时开始由服务内 250ms 扫描触发 `processDueSchedules()`：到点将 `pending` 原子转为 `open`（`startedAt` 记录计划时间），
  广播公开快照；持久化失败回滚并在下一轮重试。读取快照与选课裁决也会识别到点状态；服务关闭时清理扫描定时器。
- 阶段约束：pending/closed 阶段 `enroll`/`drop` 返回业务失败 `NOT_STARTED`/`CLOSED`（HTTP 200），不改变名额；
  公开快照始终保留课程与名额供查看。`identify` 不受阶段限制，结束后学生可重新识别并通过 `viewer.enrolled`
  查看个人选课结果；学生端结束后隐藏选课/退课按钮并展示个人结果卡片。
- 学生标识规则：创建者 `POST /api/enroll/systems/:id/identity-config`（Bearer，`{pattern, hint?}`）保存规则与提示，
  规则变更只影响之后的新识别/新选课/新入名单，不回改已有名单；规则收紧后旧学生仍可退课但不能再按新规则选课。
  公开接口与 `/enroll-ws` 广播随 `stateVersion` 同步返回 `system.studentIdPattern`/`studentIdHint`。
- Excel 导出：`GET /api/enroll/systems/:id/export.xlsx` 与 `GET /api/forms/:id/export.xlsx` 需要对应创建者 Bearer，
  返回 `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`，响应头包含 ASCII 回退与 UTF-8 `Content-Disposition`、
  `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`，并记录审计事件 `enroll-exported`/`collect-exported`。
  收集表导出只包含未删除行并与汇总同口径；选课导出包含系统信息、课程汇总、完整名单（仅创建者）。实现细节见
  [excel-export.md](./excel-export.md)；后续优化建议见 [optimization-roadmap.md](./optimization-roadmap.md)。
- 电子表格房间：与文档房间共用短码、口令、观察者、邀请、P2P/服务器模式、离线缓存与 `<短码>.ydoc` 落盘；房间记录以 `kind='sheet'` 区分，邀请链接带 `type=sheet`。表格上限为 20 个工作表、每表 2000 行 × 100 列、非空单元格 20000、单格 32767 字符。Excel 导入/导出均在浏览器本地完成，不经过服务端 API、不上传文件；只读观察者可导出但不可导入。限制与 ZIP 预检见 [excel-export.md](./excel-export.md) 第 5 节。
- Word（`.docx`）导入/导出：在文档编辑页侧栏「导入 / 导出」由浏览器本地完成，不经过服务端、不上传文件；导入上限 5 MB 并做 ZIP 预检，导出不抓取外链图片；观察者可导出不可导入。`.doc` 旧格式不支持，会提示另存为 `.docx`。详见 [decisions.md](./decisions.md) ADR-019。

### 本地 MCP

`npm run mcp` 启动 `packages/mcp` 本地 stdio MCP 服务，将房间/收集表/选课/导出暴露为工具。
配置示例、环境变量、工具清单与权限边界见 [mcp.md](./mcp.md)。MCP 不监听额外端口；
`COLANWRITE_URL` 指向服务根地址（默认 `https://127.0.0.1:8443`），`COLANWRITE_ADMIN_TOKEN` 只用于 `admin_*` 工具，
创建者凭证可用 `COLANWRITE_OWNER_TOKENS` / `COLANWRITE_OWNER_TOKENS_FILE` 的 `room:短码`、`collect:短码`、`enroll:短码` 或短码映射配置；
自签证书推荐传 `COLANWRITE_CA_FILE` 指向本地 `ca.pem`。导出工具默认写入 `COLANWRITE_EXPORT_DIR` 或 `savePath`，返回本机路径与字节数。
MCP 日志走 stderr，stdout 仅输出 MCP 协议 JSON；不要把令牌写入仓库或提交的配置。

### 服务端后台管理与统一短码

- 统一入房解析：`GET /api/join/<短码>` → `{ kind: 'room'|'collect'|'enroll', code, title, ... }`；房间附带
  `hasPassword`/`closed`，不会返回收集表列定义/行数据、选课名单或任何凭证。未找到返回 404，非法短码 400。
  新分配文档房间/收集表/选课系统短码时互相避让；旧数据若跨类型撞码，解析顺序为文档房间 → 收集表 → 选课系统。
- `/admin` 面板与 `/api/admin/rooms` 需要管理令牌。`GET /api/admin/rooms` 返回文档房间 `rooms`、收集表摘要 `collectForms`
  （`id/title/createdAt/updatedAt/shardCount/columnCount/hasOwner/diskBytes`）、选课系统摘要 `enrollSystems`
  （`id/title/createdAt/updatedAt/stateVersion/courseCount/enrolledCount/hasOwner`）、`stats`（含 `collectForms`/`enrollSystems`）
  与 `runtime`。列表绝不返回 `ownerHash`、`ownerToken`、填写行内容或学生名册。
- 删除路由：`DELETE /api/admin/rooms/<短码>`（已有）、`DELETE /api/admin/collect-forms/<短码>`、
  `DELETE /api/admin/enroll-systems/<短码>`；创建者删除自己的选课系统用 `POST /api/enroll/systems/<短码>/delete`
  （Bearer 创建者凭证）。管理删除不可恢复。
- 收集表删除：与填写提交按表单串行，持久化 `forms.json` 成功后逐个断开分片连接、抑制延迟落盘、卸载 Hocuspocus 文档并删除
  `collect-<短码>-shard-<n>.ydoc`；`forms.json` 若写入失败会回滚记录并返回 503，不删任何分片。响应中的 `filesRemoved` 为实际删除文件数。
- 选课系统删除：与选课/课程操作按系统串行，清理 `enroll.json` 中该系统及 `${systemId}:*` nonce、内存身份 token 后广播，
  `/enroll-ws?system=<短码>` 会关闭该系统的在线订阅；持久化失败整体回滚并返回 503。删除后公开/识别/管理接口与 `/api/join` 均 404。
- 创建者列表删除：`/enroll/admin` 的“我创建的选课系统”支持逐条删除与全选批量删除，每项使用本机保存的创建者凭证调用
  `POST /api/enroll/systems/<短码>/delete`；成功或返回 404 后移除本机记录，失败项保留并提示错误，便于稍后重试。

### 第三方依赖与许可

项目的 `.xlsx` / `.docx` 解析与生成库（`fflate`、`read-excel-file`、`mammoth`、`docx`）均在客户端按需加载，不引入服务端解析依赖；所有第三方组件以 npm 依赖方式使用，未修改源码。版本、许可证、用途与再分发注意事项见 [third-party.md](./third-party.md)。发布便携包、Docker 镜像或静态构建产物时，请保留各组件版权与许可声明；依赖由构建工具打包为本地静态资源，运行时不从公网 CDN 加载。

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
