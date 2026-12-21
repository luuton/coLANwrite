# 本地 MCP（Model Context Protocol）接入

> 最后核对：2026-12-21，v0.5.0（dev @ `c949b38`）。本文为 MCP 配置与工具参考手册；决策背景见 [decisions.md](./decisions.md)。

`packages/mcp` 是 coLANwrite 的本地 stdio MCP 服务，零第三方依赖，直接通过 HTTP(S) 调用 coLANwrite 的公开/创建者/管理接口，
把房间、收集表、选课系统与 Excel/CSV 导出暴露为 MCP 工具。它运行在本机，不额外监听端口；任何能继承环境变量的本机 MCP 客户端都可以使用。

## 启动

```bash
npm run mcp
./start-mcp.sh          # Linux/macOS，可在任意工作目录调用
start-mcp.cmd           # Windows，可在任意工作目录调用（双击或由客户端调用）
# 以上三者的共同入口均为：
node --experimental-strip-types packages/mcp/src/index.ts
```

启动脚本会切到仓库根目录，检查 Node.js >= 22.6 与根目录 `node_modules/@colanwrite/shared`
（`packages/mcp` 依赖的 `@colanwrite/shared` workspace 包）是否就绪。脚本**不会**自动执行
`npm ci`/`npm install` 或构建，以免安装日志写入 stdout；依赖缺失时只在 stderr 提示先执行
`npm ci`（或 `npm install`）后退出。Node 缺失时同样只在 stderr 报错。

通常由 MCP 客户端按配置启动，不需要手工运行。stdio 传输规则：

- stdin/stdout 每行一条 JSON-RPC 2.0 消息（`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`、`resources/list`、`resources/templates/list`、`resources/read`、`prompts/list`、`prompts/get`）。通知（无 `id` 或 `notifications/*`）不返回响应；未知方法返回 `-32601`。工具执行期间可按客户端要求输出 `notifications/progress` 通知（见下）。
- **stdout 只输出协议消息**；诊断日志走 stderr。启动脚本自身不向 stdout 打印任何横幅、提示或安装日志，
  所有错误提示仅写 stderr；`start-mcp.sh` 校验通过后直接 `exec node ...`。设置 `COLANWRITE_MCP_DEBUG=1`
  时服务启动会在 stderr 打印 base URL、工具数与导出目录。
- 不要把 `start.cmd`/`start.sh` 或会 `echo` 横幅、执行 `npm install` 的脚本配置成 MCP `command`。
- 工具成功时返回 `content:[{type:"text",text:"<JSON>"}]`；失败时返回 `isError:true` 与中文错误文本（不会抛出未捕获异常）。

## MCP 客户端配置

仓库根目录提供无密钥模板 `.mcp.example.json`：复制为 MCP 客户端实际读取的本机配置（如 `.mcp.json`），
把 `<...>` 占位符替换为本机值，并删除不需要的可选项。`.mcp.json` 已被 `.gitignore` 忽略；不要提交填写后的配置或任何真实令牌。

在 MCP 客户端的配置中加入（`command` 填启动脚本的绝对路径；`args`/`cwd` 按客户端格式调整，不同客户端字段名可能略有差异）。
脚本会自行切换到仓库根目录，因此客户端无需另外设置 `cwd`：

```json
{
  "mcpServers": {
    "colanwrite": {
      "command": "<仓库根目录>/start-mcp.sh",
      "env": {
        "COLANWRITE_URL": "https://<coLANwrite 主机>:8443",
        "COLANWRITE_ADMIN_TOKEN": "<管理员令牌，可选>",
        "COLANWRITE_OWNER_TOKENS_FILE": "<本机凭证映射 JSON 的绝对路径，可选>",
        "COLANWRITE_EXPORT_DIR": "<Excel 导出目录，可选>",
        "COLANWRITE_CA_FILE": "<本地 CA 证书 ca.pem 的绝对路径，可选>"
      }
    }
  }
}
```

Windows 将 `command` 改为指向 `start-mcp.cmd` 的绝对路径（如 `"<仓库根目录>\\start-mcp.cmd"`）；脚本会自行切换目录，也可继续使用下面的 `node` 直启方式：

```json
{
  "mcpServers": {
    "colanwrite": {
      "command": "node",
      "args": ["--experimental-strip-types", "packages/mcp/src/index.ts"],
      "cwd": "<coLANwrite 仓库根目录>",
      "env": {
        "COLANWRITE_URL": "https://<coLANwrite 主机>:8443",
        "COLANWRITE_ADMIN_TOKEN": "<管理员令牌，可选>",
        "COLANWRITE_OWNER_TOKENS_FILE": "<本机凭证映射 JSON 的绝对路径，可选>",
        "COLANWRITE_EXPORT_DIR": "<Excel 导出目录，可选>",
        "COLANWRITE_CA_FILE": "<本地 CA 证书 ca.pem 的绝对路径，可选>"
      }
    }
  }
}
```

> 含令牌的配置文件只放在本机，并确保被 `.gitignore` 忽略（例如 `.mcp.json`、`.claude/`）；
> 不要把 `ADMIN_TOKEN`、创建者 `ownerToken` 写入仓库文档或提交历史。示例地址一律使用占位符。

### 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `COLANWRITE_URL` | `https://127.0.0.1:8443` | 服务根地址，仅支持 http/https 的 `协议://主机[:端口]`，不能含路径、查询参数、锚点或用户名/密码；尾部 `/` 会被去掉 |
| `COLANWRITE_ADMIN_TOKEN` | 无 | 管理接口令牌；只有 `admin_*` 工具会用到，工具参数不能传管理令牌 |
| `COLANWRITE_OWNER_TOKENS` | 无 | 内联 JSON 对象，将短码/键映射到创建者凭证（见下） |
| `COLANWRITE_OWNER_TOKENS_FILE` | 无 | 指向同样格式的 JSON 文件；与内联值合并且内联值覆盖同名键 |
| `COLANWRITE_EXPORT_DIR` | 系统临时目录下 `colanwrite-exports` | `collect_export_excel` / `enroll_export_excel` 默认保存目录（`.xlsx` 与 `.csv` 共用） |
| `COLANWRITE_TLS_INSECURE` | 关闭 | `1/true/TRUE/yes/on` 时跳过 TLS 校验；仅建议本机临时使用 |
| `COLANWRITE_CA_FILE` | 无 | 自定义本地 CA 证书路径。提供时优先尝试用它校验证书；本地回环地址未提供 CA 时默认放宽校验以兼容自签证书 |
| `COLANWRITE_TIMEOUT_MS` | `20000` | 单次 HTTP 超时；小于 1000 会回退默认值，上限 120000 |
| `COLANWRITE_MCP_DEBUG` | 关闭 | 设为 `1` 时在 stderr 打印启动配置摘要 |

`COLANWRITE_OWNER_TOKENS` / `COLANWRITE_OWNER_TOKENS_FILE` 的键可以是 `<kind>:<短码>`（`room`、`collect`、`enroll`）或直接使用短码：

```json
{
  "room:ABCDEF": "<房间创建者 ownerToken>",
  "collect:ABCDEF": "<收集表创建者 ownerToken>",
  "enroll:ABCDEF": "<选课系统创建者 ownerToken>",
  "GHJKMN": "<任意类型均可用的短键回退>"
}
```

合并映射文件与内联值时，`<kind>:<短码>` 的类型转小写、短码转大写后视为同一键，内联值覆盖文件值；
空字符串或非字符串值会被忽略，映射文件不存在/非法 JSON 会给出中文错误。凭证解析顺序：工具参数 `ownerToken` → `ownerTokens["<kind>:<id>"]` → `ownerTokens["<id>"]` → 报错提示；
短码查找大小写不敏感（服务端短码本身也忽略大小写）。创建时返回的 `ownerToken` 只出现一次，需由使用者自行保存到本机或映射文件。
管理令牌只从环境变量读取，不接受工具参数传入。
对于自签证书的局域网服务，建议配置 `COLANWRITE_CA_FILE` 指向服务端 `packages/server/certs/ca.pem`（或便携版证书目录中的 `ca.pem`），
而不是在常规环境关闭 TLS 校验。

## 工具清单

| 工具 | 作用 |
| --- | --- |
| `server_info` | 读取 `/api/info` 与 `/api/health`（无需鉴权） |
| `join_resolve` | 用 6 位统一短码解析房间/收集表/选课系统类型 |
| `owned_resources` | 只读列出 `COLANWRITE_OWNER_TOKENS`/映射文件中已配置凭证的资源（短码、类型、公开标题/状态、`hasCredential`/`available`）；可选 `kind`（`room`/`collect`/`enroll`）筛选；只调用公开接口，不返回、不发送令牌 |
| `admin_overview` | 管理总览：房间、收集表、选课系统与运行时统计（需管理令牌） |
| `admin_close_room` / `admin_delete_room` | 管理员强制关闭/删除文档房间（需管理令牌） |
| `admin_delete_collect` / `admin_delete_enroll` | 管理员删除收集表/选课系统（需管理令牌，不可恢复） |
| `room_create` / `room_get` / `room_rename` / `room_close` | 创建、查询、改名、关闭文档房间（改/关需创建者凭证） |
| `collect_create` | 创建收集表，返回表单定义与一次性 `ownerToken` |
| `collect_get` / `collect_public_get` | 创建者读取完整定义 / 读取填写者可见的最小表头 |
| `collect_submit` | 以填写者身份提交记录（`answers` 键为 `c1…`） |
| `collect_shards` / `collect_open_next_shard` | 创建者查看分片清单 / 开放下一分片 |
| `collect_summary` | 创建者读取跨分片统计汇总 |
| `collect_export_excel` | 创建者导出收集表，默认 `.xlsx`（可选 `format: "csv"` 导出单表扁平 CSV，不是 `.xlsx`），返回本机保存路径、文件名与字节数；可选 `includeSummary: true` 附加脱敏统计摘要 |
| `enroll_create` | 创建选课系统（默认未开始），返回系统状态与一次性 `ownerToken` |
| `enroll_public_get` | 学生端公开脱敏快照；可选 `identityToken` 查看本人状态 |
| `enroll_admin_get` | 创建者读取完整管理状态（含名单与规则） |
| `enroll_start` / `enroll_close` | 创建者手动开始/关闭选课 |
| `enroll_schedule_start` | 创建者设置或取消定时开始（`startAt: 毫秒时间戳 \| null`） |
| `enroll_schedule_close` | 创建者设置或取消定时结束（`closeAt: 毫秒时间戳 \| null`）；到期由服务端自动关闭，设置前须为未开始/进行中且晚于当前时间 |
| `enroll_configure_student_id` | 创建者配置学生标识正则与提示（整串匹配、安全子集校验，可选 `hint`） |
| `enroll_add_course` / `enroll_update_course` / `enroll_remove_course` | 创建者管理课程与容量 |
| `enroll_identify` | 调用身份识别接口并返回短期 `identityToken`；非生产使用占位实现，`NODE_ENV=production` 默认 fail-closed 返回 503 `UNAVAILABLE`，仅显式 `COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1` 或接入真实 verifier 时可用 |
| `enroll_enroll` / `enroll_drop` | 凭 `identityToken` 选课/退课；`nonce` 省略时会自动生成，重试请复用同一 nonce |
| `enroll_delete` | 创建者删除整个选课系统 |
| `enroll_export_excel` | 创建者导出选课结果，默认 `.xlsx`（可选 `format: "csv"` 导出单表扁平名单 CSV，不是 `.xlsx`），返回本机保存路径、文件名与字节数；可选 `includeSummary: true` 附加脱敏统计摘要 |

### Excel / CSV 导出工具的保存方式

两个导出工具都先调用服务端导出接口，再把二进制写入本机，默认返回（保持向后兼容）：

```json
{ "savedPath": "<绝对路径>", "filename": "<文件名>.xlsx", "bytes": 12345 }
```

可选字符串参数 `format`：`"xlsx"`（默认，调用 `/export.xlsx`）或 `"csv"`（调用 `/export.csv`，文件名扩展名为 `.csv`）；
省略时默认 `xlsx`，其他值或非字符串参数会返回中文参数错误（`参数 format 必须是 xlsx 或 csv 之一`）。
CSV 是单表扁平数据（UTF-8 BOM、CRLF、文本公式注入防护），不含统计汇总/系统信息工作表，不会把 CSV 改名为 `.xlsx`。
`includeSummary` 对两种格式均生效，摘要仍只含脱敏计数。

可选布尔参数 `includeSummary: true`（默认 `false`）会在导出前后通过现有汇总/管理接口附加脱敏 `summary`，
其余字段与文件写入行为不变：

- `collect_export_excel` 的 `summary`：`formId?`、`totalRows`、`authors`、`shardCount`、`columnCount`，以及每列的 `{ id, label, type, filled }`；不包含填写人姓名、具体作答或选项分布。
- `enroll_export_excel` 的 `summary`：`systemId`、`title`、`phase`、`courseCount`、`totalCapacity`、`enrolledCount`，以及每门课的 `{ id, title, capacity, enrolled, remaining }`；不包含学生标识、选课名单或 `allowedStudentIds`。
- 两个摘要都不包含导出文件（base64）内容；`includeSummary` 传入非布尔值会返回中文参数错误。

导出行为细节：

- 省略 `savePath`：写入 `COLANWRITE_EXPORT_DIR`（默认系统临时目录的 `colanwrite-exports`）；默认目录内同名文件允许覆盖。
- `savePath` 指向已存在目录：按服务端/清洗后的文件名（`.xlsx` 或 `.csv`）写入该目录；目录位于导出目录之外且同名文件已存在时拒绝覆盖。
- `savePath` 指向其他路径：视为完整文件路径，父目录会按需创建；目标已存在且位于 `COLANWRITE_EXPORT_DIR` 之外时拒绝覆盖。
- 符号链接目标一律拒绝；新目录以 `0700`、文件以 `0600` 尽力设置权限（Windows/受限文件系统不支持时忽略 chmod）。
- MCP 结果只返回路径与大小，不把 `.xlsx`/`.csv` 以 base64 塞进上下文，避免大文件污染对话上下文。
- MCP 仍直接调用现有 `GET .../export.xlsx|csv` 流式接口，不创建或轮询 HTTP 后台导出任务（`.../export-jobs`）；Web 端大规模导出已改用后台任务并带任务面板（见 `docs/excel-export.md`）。

### 进度通知

当 `tools/call` 的 `params._meta.progressToken` 为 1–256 字符的非空字符串或有限数字时，服务端可在返回最终响应前先输出 JSON-RPC 通知：

```json
{"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":"op-1","progress":1,"total":3,"message":"正在下载 XLSX 导出"}}
```

- 目前 `collect_export_excel` 与 `enroll_export_excel` 按步骤发送进度（`includeSummary: true` 时为 4 步：读取脱敏摘要 → 下载导出 → 写入本机文件 → 完成；否则为 3 步）；`progress` 单调递增，`total` 为总步数，`message` 为中文说明。
- 未提供或非法的 `progressToken` 不发送进度通知；进度通知与最终响应都按行写 stdout，并同样执行敏感值脱敏；进度输出失败不影响工具执行与最终结果。

## MCP 资源与提示词

`initialize` 在 capabilities 中声明 `tools`、`resources`（`subscribe:false`、`listChanged:false`）与 `prompts`（`listChanged:false`）。
资源与提示词均为只读、无凭证内容，不包含管理员令牌、创建者凭证、学生名单或学生标识。

资源（`resources/list`、`resources/read`）：

| URI / 模板 | 内容 |
| --- | --- |
| `colanwrite://server/info` | 读取 `/api/info` 与 `/api/health` 的公开服务信息与健康状态；服务不可达时仍返回可解析 JSON（`available:false` 与脱敏错误） |
| `colanwrite://config/summary` | MCP 非敏感配置摘要：base URL、超时、TLS 开关、CA/管理令牌是否已配置、映射条目数；不含令牌或短码映射键 |
| `colanwrite://help/tools` | 当前工具清单、输入 Schema、资源与模板说明 |
| `colanwrite://help/workflows` | 常用工作流 Markdown 说明（发现、收集表、选课、导出与安全边界） |
| `colanwrite://resource/{code}`（模板，`resources/templates/list`） | 通过公开 `GET /api/join/:code` 解析 6 位短码，只返回 `kind`/`code`/`title` 及房间公开状态等白名单字段 |

未知资源 URI 或短码不存在返回 `-32002`；缺少/非法 URI 或参数返回 `-32602`。

提示词（`prompts/list`、`prompts/get`）为静态中文工作流模板，参数经控制字符清理、长度限制与短码/类型校验后插入：

| 提示词 | 可选参数 | 用途 |
| --- | --- | --- |
| `collect_workflow` | `code`、`title` | 收集表创建、提交、分片、汇总与导出流程 |
| `enroll_workflow` | `code`、`title` | 选课系统配置、课程容量、开始/定时关闭、识别与选课流程 |
| `export_excel_workflow` | `kind`（`collect`/`enroll`）、`code`、`savePath` | Excel/CSV 导出与 `includeSummary` 摘要预览流程（提示词说明可显式传 `format: "csv"`） |
| `admin_cleanup_workflow` | `code` | 管理员核查并清理资源前的确认流程 |

`prompts/get` 对未知提示词、非对象 `arguments` 或非法参数返回 `-32602`。

## 权限与安全边界

- MCP 服务只提供本机 stdio，不开放网络端口，不提供远程/Streamable HTTP 传输；stdio 子进程能读取启动时注入的环境变量，请不要把管理令牌暴露给不受信任的本机进程。
- 管理工具与创建者工具的权限严格分离：`admin_*` 使用 `COLANWRITE_ADMIN_TOKEN`，房间/收集表/选课管理使用对应创建者 `ownerToken`。
  `adminToken`/`admin_token`/`COLANWRITE_ADMIN_TOKEN` 作为工具参数传入会被直接拒绝，管理令牌只从环境变量读取。不要将管理员令牌写进 `COLANWRITE_OWNER_TOKENS` 映射，也不要把创建者凭证交给无关工具调用。
- `owned_resources` 只基于已配置的 `ownerTokens` 映射做只读发现，调用公开接口解析标题/状态，不发送也不返回任何令牌值；映射未配置时返回空列表，单条不可达时降级为 `available:false`。
- 工具结果、错误消息、资源与提示词会屏蔽已配置的管理令牌与创建者凭证值（替换为 `***`）；`includeSummary` 摘要仅含计数与课程/列元数据，不含学生名单、学号或文件内容；新建资源返回的一次性 `ownerToken` 仍需要调用者自行保存。
- `enroll_identify` 默认按运行环境选择 verifier：非生产为 `LocalPlaceholderIdentityVerifier`，只验证学生标识格式；`NODE_ENV=production` 默认 fail-closed（`DisabledEnrollIdentityVerifier`），需接入真实 `EnrollIdentityVerifier` 或显式设置 `COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1` 才启用占位实现。占位实现不等同于真实校园身份认证。
- 写操作沿用服务端规则：收集表/选课状态单实例权威、持久化失败返回 503 并回滚；`enroll_enroll`/`enroll_drop` 复用 nonce 才能保证幂等；应用层按动作令牌桶限流并可能返回 429 `Retry-After`。
- 管理工具调用 `/api/admin/*` 受服务端管理入口来源限制：MCP 与服务同机或经回环/内网访问默认可通过；公网管理入口需按运维文档配置 `ADMIN_ALLOWED_IPS`/`ADMIN_ALLOWED_CIDRS` 或走 VPN/Tailscale。
- 凭证映射文件建议限制为本机用户可读（例如 Unix `chmod 600`）；不要把映射文件或导出的学生名单提交到仓库。

## 排障

| 现象 | 处理 |
| --- | --- |
| 工具报 `HTTP 502：无法连接 coLANwrite 服务` | 确认 `COLANWRITE_URL`、服务已启动、防火墙/端口可达；HTTPS 自签证书配置 `COLANWRITE_CA_FILE` |
| 报 `缺少管理令牌` | 为 MCP 进程设置 `COLANWRITE_ADMIN_TOKEN`（至少 8 位，与服务端一致），并重启客户端 |
| 报 `缺少创建者凭证` | 显式传 `ownerToken`，或在映射文件/`COLANWRITE_OWNER_TOKENS` 中配置 `<kind>:<短码>` 或短码 |
| 报 `HTTP 500：无法读取 COLANWRITE_CA_FILE` | CA 文件路径不存在或不可读；改成正确的 `ca.pem` 绝对路径，或删除该变量（回环地址自签默认放宽校验） |
| 报 `HTTP 400`/`HTTP 404`/`HTTP 409`/`HTTP 429`/`HTTP 5xx` | 错误文本含中文状态说明（参数格式、资源不存在、状态冲突、限流、服务维护等）；429 请稍后重试，503 可能是服务正在持久化或维护 |
| 报 `HTTP 403` 或 `HTTP 401` | 凭证与短码不匹配、服务端数据目录重置或令牌过期；重新从创建响应保存对应凭证 |
| 导出失败或路径不对 | 检查 `COLANWRITE_EXPORT_DIR`/`savePath` 写权限；Windows 下注意目标文件是否被 Excel 占用 |
| 设置 `COLANWRITE_MCP_DEBUG=1` 后查看诊断 | stderr 会打印 base URL、工具数、导出目录；不要把 stderr 日志当成 stdout 协议输出 |
