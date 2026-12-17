# 本地 MCP（Model Context Protocol）接入

`packages/mcp` 是 coLANwrite 的本地 stdio MCP 服务，零第三方依赖，直接通过 HTTP(S) 调用 coLANwrite 的公开/创建者/管理接口，
把房间、收集表、选课系统与 Excel 导出暴露为 MCP 工具。它运行在本机，不额外监听端口；任何能继承环境变量的本机 MCP 客户端都可以使用。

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

- stdin/stdout 每行一条 JSON-RPC 2.0 消息（`initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`）。
- **stdout 只输出协议消息**；诊断日志走 stderr。启动脚本自身不向 stdout 打印任何横幅、提示或安装日志，
  所有错误提示仅写 stderr；`start-mcp.sh` 校验通过后直接 `exec node ...`。设置 `COLANWRITE_MCP_DEBUG=1`
  时服务启动会在 stderr 打印 base URL、工具数与导出目录。
- 不要把 `start.cmd`/`start.sh` 或会 `echo` 横幅、执行 `npm install` 的脚本配置成 MCP `command`。
- 工具成功时返回 `content:[{type:"text",text:"<JSON>"}]`；失败时返回 `isError:true` 与中文错误文本（不会抛出未捕获异常）。

## MCP 客户端配置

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
| `COLANWRITE_URL` | `https://127.0.0.1:8443` | 服务根地址，支持 http/https；尾部 `/` 会被去掉 |
| `COLANWRITE_ADMIN_TOKEN` | 无 | 管理接口令牌；只有 `admin_*` 工具会用到，工具参数不能传管理令牌 |
| `COLANWRITE_OWNER_TOKENS` | 无 | 内联 JSON 对象，将短码/键映射到创建者凭证（见下） |
| `COLANWRITE_OWNER_TOKENS_FILE` | 无 | 指向同样格式的 JSON 文件；与内联值合并且内联值覆盖同名键 |
| `COLANWRITE_EXPORT_DIR` | 系统临时目录下 `colanwrite-exports` | `collect_export_excel` / `enroll_export_excel` 默认保存目录 |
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

凭证解析顺序：工具参数 `ownerToken` → `ownerTokens["<kind>:<id>"]` → `ownerTokens["<id>"]` → 报错提示；
短码查找大小写不敏感（服务端短码本身也忽略大小写）。创建时返回的 `ownerToken` 只出现一次，需由使用者自行保存到本机或映射文件。
管理令牌只从环境变量读取，不接受工具参数传入。
对于自签证书的局域网服务，建议配置 `COLANWRITE_CA_FILE` 指向服务端 `packages/server/certs/ca.pem`（或便携版证书目录中的 `ca.pem`），
而不是在常规环境关闭 TLS 校验。

## 工具清单

| 工具 | 作用 |
| --- | --- |
| `server_info` | 读取 `/api/info` 与 `/api/health`（无需鉴权） |
| `join_resolve` | 用 6 位统一短码解析房间/收集表/选课系统类型 |
| `admin_overview` | 管理总览：房间、收集表、选课系统与运行时统计（需管理令牌） |
| `admin_close_room` / `admin_delete_room` | 管理员强制关闭/删除文档房间（需管理令牌） |
| `admin_delete_collect` / `admin_delete_enroll` | 管理员删除收集表/选课系统（需管理令牌，不可恢复） |
| `room_create` / `room_get` / `room_rename` / `room_close` | 创建、查询、改名、关闭文档房间（改/关需创建者凭证） |
| `collect_create` | 创建收集表，返回表单定义与一次性 `ownerToken` |
| `collect_get` / `collect_public_get` | 创建者读取完整定义 / 读取填写者可见的最小表头 |
| `collect_submit` | 以填写者身份提交记录（`answers` 键为 `c1…`） |
| `collect_shards` / `collect_open_next_shard` | 创建者查看分片清单 / 开放下一分片 |
| `collect_summary` | 创建者读取跨分片统计汇总 |
| `collect_export_excel` | 创建者导出收集表 `.xlsx`，返回本机保存路径、文件名与字节数 |
| `enroll_create` | 创建选课系统（默认未开始），返回系统状态与一次性 `ownerToken` |
| `enroll_public_get` | 学生端公开脱敏快照；可选 `identityToken` 查看本人状态 |
| `enroll_admin_get` | 创建者读取完整管理状态（含名单与规则） |
| `enroll_start` / `enroll_close` | 创建者手动开始/关闭选课 |
| `enroll_schedule_start` | 创建者设置或取消定时开始（`startAt: 毫秒时间戳 \| null`） |
| `enroll_configure_student_id` | 创建者配置学生标识正则与提示（整串匹配，可选 `hint`） |
| `enroll_add_course` / `enroll_update_course` / `enroll_remove_course` | 创建者管理课程与容量 |
| `enroll_identify` | 学生身份识别占位接口，返回短期 `identityToken` |
| `enroll_enroll` / `enroll_drop` | 凭 `identityToken` 选课/退课；`nonce` 省略时会自动生成，重试请复用同一 nonce |
| `enroll_delete` | 创建者删除整个选课系统 |
| `enroll_export_excel` | 创建者导出选课结果 `.xlsx`，返回本机保存路径、文件名与字节数 |

### Excel 导出工具的保存方式

两个导出工具都先调用服务的导出接口，再把二进制写入本机，返回：

```json
{ "savedPath": "<绝对路径>", "filename": "<文件名>.xlsx", "bytes": 12345 }
```

- 省略 `savePath`：写入 `COLANWRITE_EXPORT_DIR`（默认系统临时目录的 `colanwrite-exports`）；默认目录内同名文件允许覆盖。
- `savePath` 指向已存在目录：按服务端/清洗后的文件名写入该目录；目录位于导出目录之外且同名文件已存在时拒绝覆盖。
- `savePath` 指向其他路径：视为完整文件路径，父目录会按需创建；目标已存在且位于 `COLANWRITE_EXPORT_DIR` 之外时拒绝覆盖。
- 符号链接目标一律拒绝；新目录以 `0700`、文件以 `0600` 尽力设置权限（Windows/受限文件系统不支持时忽略 chmod）。
- MCP 结果只返回路径与大小，不把 `.xlsx` 以 base64 塞进上下文，避免大文件污染对话上下文。

## 权限与安全边界

- MCP 服务只提供本机 stdio，不开放网络端口；stdio 子进程能读取启动时注入的环境变量，请不要把管理令牌暴露给不受信任的本机进程。
- 管理工具与创建者工具的权限严格分离：`admin_*` 使用 `COLANWRITE_ADMIN_TOKEN`，房间/收集表/选课管理使用对应创建者 `ownerToken`。
  不要将管理员令牌写进 `COLANWRITE_OWNER_TOKENS` 映射，也不要把创建者凭证交给无关工具调用。
- `enroll_identify` 默认仍是 `LocalPlaceholderIdentityVerifier`，只验证学生标识格式，不等同于真实校园身份认证；生产使用请接入真实 verifier。
- 写操作沿用服务端规则：收集表/选课状态单实例权威、持久化失败返回 503 并回滚；`enroll_enroll`/`enroll_drop` 复用 nonce 才能保证幂等。
- 凭证映射文件建议限制为本机用户可读（例如 Unix `chmod 600`）；不要把映射文件或导出的学生名单提交到仓库。

## 排障

| 现象 | 处理 |
| --- | --- |
| 工具报 `HTTP 502：无法连接 coLANwrite 服务` | 确认 `COLANWRITE_URL`、服务已启动、防火墙/端口可达；HTTPS 自签证书配置 `COLANWRITE_CA_FILE` |
| 报 `缺少管理令牌` | 为 MCP 进程设置 `COLANWRITE_ADMIN_TOKEN`（至少 8 位，与服务端一致），并重启客户端 |
| 报 `缺少创建者凭证` | 显式传 `ownerToken`，或在映射文件/`COLANWRITE_OWNER_TOKENS` 中配置 `<kind>:<短码>` 或短码 |
| 报 `HTTP 403` 或 `HTTP 401` | 凭证与短码不匹配、服务端数据目录重置或令牌过期；重新从创建响应保存对应凭证 |
| 导出失败或路径不对 | 检查 `COLANWRITE_EXPORT_DIR`/`savePath` 写权限；Windows 下注意目标文件是否被 Excel 占用 |
| 设置 `COLANWRITE_MCP_DEBUG=1` 后查看诊断 | stderr 会打印 base URL、工具数、导出目录；不要把 stderr 日志当成 stdout 协议输出 |
