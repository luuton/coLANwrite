# 故障排查

## 先看这三个地方

1. 浏览器打开 `/status` 连接诊断，自动检测环境、API、协同、信令与 ICE 候选
2. 主机打开 `https://localhost:8443/api/health`，应返回 `{"ok":true,...}`
3. 服务端终端或日志文件，按 `app.auth` / `app.api` / `app.http` 查看原因

## 页面能打开，但服务器模式一直离线

先保留原标签页和未同步的内容，点击「检测连接」。文档、表格和收集表管理页都提供检测入口。正在连接或同步时，等待约 4 秒即可看到。

| 服务接口 | 协作通道 | 建议操作 |
| --- | --- | --- |
| 失败 | 失败 | 点「在新窗口检查服务」。确认主机地址、端口、局域网权限和设备是否能互访。遇到证书警告，先向主机核对。 |
| 通过 | 失败 | 主机确认完整服务正在运行。使用代理时检查 `/collab` 的 WebSocket 升级与转发。 |
| 失败 | 握手成功 | 检查 `/api/health` 是否返回 JSON，排除静态站首页回退、错误路由和跨域问题。 |
| 通过 | 未启用 | 当前主机没有开启服务器协作。核对分享的后端地址和启动模式。 |
| 通过 | 握手成功 | 检测不验证房间和口令，回原页面重连并确认「已同步」。收集表还要核对各个已加载分片。 |

点击「查看完整诊断」会另开窗口并保留后端选择。「复制报告」只包含状态、检测耗时及必要的环境信息。原始日志、地址和房间信息保留在本机查看，分享截图前请自行遮挡。

## 更新后页面无法打开

1. 先保留未同步的文字，不要清空站点数据。停止旧实例（Ctrl+C；Windows 双击 `stop.cmd` 或运行 `npm run stop`，Linux/macOS 运行 `./stop.sh`）。
2. 依次执行 `npm ci`、`npm run build:client`、`npm run dev:full`。仅开前端开发服务器无法提供协作服务。
3. 主机先访问 `/api/health`；其他设备再访问 `https://<主机局域网IP>:8443/api/health`。
   本机通、其他设备超时需要检查地址、端口、防火墙与 Wi-Fi 是否允许设备互访。
4. 接口可达但仍不同步：检查「服务」面板中的「服务地址」是否指向当前主机，开发者工具里 `/collab` 的 WebSocket 是否连通。
   浏览器可以从缓存加载编辑器，未同步的内容只有本机可见。

## 常见启动错误

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| 首次双击提示 `npm.cmd` 不存在 | Node/npm 未在 PATH，或 npm 只有 shim | 安装 Node.js 22 LTS 后重开窗口；`where npm` 应能找到 |
| `EADDRINUSE ... 8443` | 旧进程未退出 | `npm run stop`，或 `PORT=8444 npm run dev:full` |
| `未找到证书` | 首次运行且证书目录不可写，自动生成失败 | 确认 `packages/server/certs/` 可写后运行 `npm run cert` |
| 校园网每次启动 IP 不同 | DHCP 重新分配地址 | 无需操作：启动及运行期间自动用同一本地 CA 重签证书；首次信任 `ca.pem` 即可 |
| 页面 404 / 空白 | 前端未构建 | `npm run build:client` |
| 证书警告 | 本地 CA 未被信任 | 导入 `ca.pem`，见下节 |
| 方案 A 下服务器模式显示已离线 | 方案 A 只有信令，没有协同服务 | 用 P2P 模式，或改用 `dev:full` |
| P2P 一直同步中 | 对端未进入同一房间，或被 mDNS 混淆 | 确认短码一致；见下节 |
| `/collect` 或 `/collect/new` 无法创建或打开收集表 | 当前后端只有信令，或 `/api/forms` 不可达 | 使用完整服务（`dev:full`）；确认 `/api/forms` 可达。P2P 模式也只同步数据行，元数据仍需 HTTP |
| `/collect` 添加行报分片错误 | 多客户端并发分配分片时索引过期（409） | 页面会自动刷新分片数并重试；仍失败时刷新页面后重试 |
| 大厅“加入房间”输入短码后直接跳到收集表/选课页面 | 服务端统一解析短码类型，客户端按类型跳转（房间/收集表/选课） | 属正常行为：收集表有本机凭证进入创建者工作区，否则进入填写者视图；选课系统有本机创建者或管理员凭证进入 `/enroll/admin`，否则进入学生端。P2P 模式不解析服务端应用，需切到完整服务 |
| 创建者后台删除选课系统后提示系统不存在 | 删除是彻底的，短码、课程、名单、nonce 与身份 token 均失效；本机会移除对应创建者凭证 | 属预期；需要保留数据请先备份 `data/enroll.json`。若其他窗口仍显示旧页面，刷新后会得到不存在提示 |
| `/admin` 列表看不到收集表/选课系统或删除失败 | 后端未启用 `/api/forms` / `/api/enroll`（仅信令模式）；或数据文件不可写导致持久化 503 | 确认使用完整服务并带管理令牌；持久化失败时不会删除内存数据，检查 `data/` 写权限与磁盘空间后重试 |
| 收集表后台删除后仍看到填写者能打开 | 旧页面可能缓存了旧状态；服务端公开接口应返回 404 | 刷新填写页面确认；若仍可访问，检查是否运行了多个共写同一数据目录的服务实例 |
| 清除浏览器数据/换浏览器后看不到自己创建的收集表或选课后台 | 创建者凭证只保存在本机浏览器 `localStorage`，服务端只存 SHA-256 摘要且无后门。仍持有旧设备凭证时可在管理界面生成 10 分钟一次性转移码，在新设备兑换并轮换旧凭证；旧设备也已丢失则无法恢复 | 先在仍持有凭证的浏览器生成转移码，在新浏览器“兑换转移码”后使用新凭证；无旧设备时无法恢复创建者视图，可继续用填写链接/学生端，或重新创建新应用 |
| `/collect?form=<短码>` 直接显示“填写者视图”而非创建者表格 | 本机没有该表的创建者凭证（或该浏览器是填写者） | 属预期：只有保存凭证的浏览器能进入创建者工作区；填写者只能提交表头表单。换机请使用一次性转移码 |
| 管理后台提示“需要管理权限”、权限不足或凭证无效 | 本机没有对应系统的创建者/管理员凭证，凭证已被撤销/转移码兑换轮换，或当前管理员角色低于该操作所需级别 | 在 `/enroll/admin` 粘贴创建者签发的管理员凭证打开，或回到持有当前凭证的设备生成新转移码；管理员角色不足时联系创建者撤销后重新签发对应角色；凭证不提供无持有者找回，必要时重新创建选课系统 |
| 编辑器上传图片到 WebDAV 失败 | 未配置 WebDAV、文件超 5 MiB/类型不在 png/jpeg/webp/gif 白名单，或用户自己的 WebDAV 缺少 CORS/写权限 | 先在备份设置中配置 WebDAV；检查 WebDAV 允许当前页面来源 PUT 及公开读取；需要公共访问地址时填写「图片公共访问地址前缀」，或直接使用图片 URL 引用 |
| 兑换转移码提示无效、过期或已被使用 | 转移码 10 分钟有效、单次使用且只存于服务内存；服务重启后未使用的码失效，兑换成功后旧凭证立即失效 | 从仍持有当前凭证的设备重新生成；旧凭证已丢失时无绕过方式 |
| `/admin` 或 `/api/admin/*` 返回 403“管理页面仅允许内网或回环地址访问” | 应用层默认只允许回环/私有/链路本地/ULA 来源；经 Nginx 转发时需配置 `COLANWRITE_TRUSTED_PROXIES` 并由代理重写 `X-Forwarded-For` | 优先通过 VPN/Tailscale/SSH 隧道访问；固定公网 IP 可同时加入 `ADMIN_ALLOWED_IPS`/`ADMIN_ALLOWED_CIDRS` 与 Nginx `allow`；仅在明确接受风险时用 `ADMIN_ALLOW_PUBLIC=1` 放开 |
| 管理/创建者/识别/提交接口返回 429 或 `Retry-After` | 触发动作令牌桶或失败冷却（默认单进程内存，重启清零）；同 NAT 多用户共享 IP 可能共用阈值 | 按 `Retry-After` 等待后重试；调大 `RATE_LIMIT_<ACTION>_PER_MIN`、`RATE_LIMIT_COOLDOWN_*` 或 `ADMIN_*` / `OWNER_*` 阈值；仅测试环境可设 `RATE_LIMIT_DISABLED=1`。Nginx 仍可能在此之前返回 429 |
| 导出 Excel 返回 409 或 429 | 同一资源已有导出正在构造（409 互斥），或超过导出动作限流（429） | 等待当前导出结束或稍后重试；可用 `RATE_LIMIT_EXPORT_PER_MIN` 调整 |
| 生产环境学生身份识别返回 503 `UNAVAILABLE`（身份认证服务未配置） | `NODE_ENV=production` 默认使用 fail-closed 的 `DisabledEnrollIdentityVerifier`，防止占位实现被误当真实认证 | 部署方注入真实 `EnrollIdentityVerifier`（`StackOptions.enrollIdentityVerifier`）；仅在明确接受演示风险时设置 `COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1` 启用占位实现 |
| 学生提示“该学号不在本系统的允许名单中” | 创建者在身份配置中启用了 `allowedStudentIds` 允许名单 | 在管理后台允许名单中加入该学号并保存（需匹配当前学生标识规则），或清空名单（保存为 `null`/空数组）停用限制 |
| 收集表提交返回 409（已关闭/归档/超过截止时间） | 表单 `status` 为 `closed`/`archived`，或当前时间超过 `deadlineAt` | 创建者在收集表设置中恢复开放或调整截止时间；`archived` 为终态不可重新开放，需新建表单 |
| 收集表提交提示达到行数上限 | 单表有效行数默认上限 20000（可用 `COLLECT_MAX_TOTAL_ROWS` 覆盖） | 删除/压实不必要记录或导出后新建表单；提高上限需评估内存与汇总开销 |
| 收集表提交重复、或网络重试担心写重 | 可选 `clientToken`（8–64 位 `[A-Za-z0-9_-]`）在同一表单内存缓存 10 分钟内返回首次结果，重启后缓存清空；同一浏览器短时间重复点击仍可能生成不同 token | 客户端已复用 token；脚本提交请复用同一 `clientToken`，并在网络超时后重试而非新生成 |
| 收集表行修改/删除后总数未立即减少，或提示压实失败 | 删除写入 `_deleted` 墓碑，汇总与导出会忽略；`POST /api/forms/:id/compact` 物理移除墓碑并由在线文档广播；删除/压实需要完整服务和创建者凭证 | 在创建者工作区执行“压实”；若返回 503 检查 `data/` 写权限与在线协同连接后重试 |
| 旧版收集表/选课数据看不到或无法管理 | v1 数据没有 `ownerHash`，加载为隐藏存档（旧选课短码 `ARCH24`） | 旧数据不公开、创建者接口也不可管理；请创建新的收集表/选课系统；残留旧数据可由管理员在 `/admin` 中以“旧版无凭证”识别并删除，不要手工改数据文件 |
| 学生端提示“请先完成身份识别”或收到 401 | 身份 token 为签名令牌（默认 2 小时有效）；过期、密钥环丢失/更换 `COLANWRITE_ENROLL_IDENTITY_SECRET`、系统删除或同短码重建都会失效；学生端收到 401 会清除本地会话 | 在 `/enroll?system=<短码>` 重新点击“验证身份”；课程、名单和已选状态不会丢失 |
| `/enroll` 实时推送一直重连 | `/enroll-ws?system=<短码>` 被代理丢弃、缺少/写错系统短码，或后端不是完整服务 | 检查代理是否转发 WebSocket（Nginx 的 WebSocket location 需包含 `/enroll-ws`）且保留查询参数；确认打开的是有效系统短码；HTTP「刷新名额」仍可读取权威快照，不影响选课/退课 |
| 学生端看不到完整名单 | 管理后台与学生端已分离，公开接口/WS 广播均脱敏 | 这是默认隐私设置：使用创建时的浏览器打开 `/enroll/admin?system=<短码>` 查看完整名单并管理课程 |
| 学生看到课程但按钮显示“选课尚未开始/选课已结束” | 新建系统默认未开始；定时时间未到或创建者已关闭选课 | 在 `/enroll/admin?system=<短码>` 手动开始、等待定时开始或检查是否已关闭；关闭后不可重新开始，只能查看个人结果。接口返回 `NOT_STARTED`/`CLOSED` |
| 定时开始/自动关闭没有在预期秒数触发 | 服务端使用 250ms 轮询并需要能写 `enroll.json`/`enroll.wal`；服务时间/重启后以持久化 `startAt`/`closeAt` 为准 | 确认服务运行且时间设置晚于当前时间（管理端会校验）；若持久化失败会回滚并在下一轮重试，检查 `data/` 写权限 |
| 选课结束后学生看不到个人选课结果 | 需要在学生端完成身份识别；身份 token 可能已过期、密钥环变更或系统已重建 | 打开 `/enroll?system=<短码>` 重新点击“验证身份”，结束后仍可识别并查看本人已选课程与座位；名单不会公开 |
| 选课提示名额已满但页面曾显示成功 | 乐观占位尚未被服务端确认（并发抢最后名额） | 正常现象：页面已回滚并刷新权威名单；以服务端返回结果为准 |
| 学生端提示学号格式不正确，但符合旧规则 | 创建者可能已保存新的学生标识校验规则；自定义提示会随错误一起显示 | 学生按管理后台卡片展示的当前规则填写；旧规则下的已选学生仍可在学生端退课，但不能按旧学号重新选课 |
| 管理后台保存校验规则时提示“正则规则包含嵌套或重复量词”或语法错误 | 规则最长 120 字符、按整串匹配；安全子集拒绝反向引用、后行断言、Unicode 属性转义、嵌套/连续量词、重复分支、超过 256 次的有界重复与非法范围（如 `(a+)+`、`(\w*)*`、`(a\|aa)+`） | 使用预设或简化正则（如需 6-10 位数字用 `^\d{6,10}$`，邮箱等用预设）；用卡片中的“测试输入”确认示例能匹配后再保存 |
| 导出 Excel/CSV 点击后没有下载或显示失败 | 需要当前浏览器保存对应创建者凭证；接口需完整服务 `/api/forms` / `/api/enroll` 可达；弹窗拦截下载 | 在创建者后台/工作区点击“导出 Excel”或“导出 CSV”，检查网络面板中 `/export.xlsx` 或 `/export.csv` 是否为 200；凭证无效时回到创建时的浏览器；授权后 Excel 返回真正 `.xlsx`，CSV 返回 `text/csv; charset=utf-8`（带 UTF-8 BOM，文本公式前缀单引号） |
| 打开导出的 `.xlsx` 显示文件过大/打开较慢 | 服务端导出已使用 DEFLATE 压缩流式发送，但仍会把完整名单/行数据取到内存并先遍历一次估算；Excel 单格文本上限 32767 字 | 大数据量可分次导出或减少不必要列；浏览器电子表格本地导出优先 DEFLATE 压缩（无 CompressionStream 时回退 STORED），但导出字节仍整体驻留内存并受表/单元格上限约束 |
| 导出的 Excel 中时间不能按日期排序，或需要图表/筛选 | 服务端选课/收集表导出已把时间戳与合法 `time` 列写为 Excel 日期数值并附日期格式、整数/小数带 number format；服务端导出已带交互式表格（ListObject + AutoFilter），收集表 select 列有下拉验证；浏览器电子表格本地导出也已把有效表头的数据区写成交互式表格，但按值写入（不做日期/数字格式推断），支持导出房间内的下拉验证 | 服务端导出可直接按日期排序；其他情况可在 Excel 中手动调整格式；交互式表格/图表等属当前边界，详见 [excel-export.md](./excel-export.md) |
| 导入 Excel 提示仅支持 `.xlsx` / 不支持 `.xls` 或 `.xlsm` | 电子表格导入只接受 `.xlsx`，不支持旧版 `.xls` 和 `.xlsm` 宏工作簿 | 在 Excel/WPS 中“另存为 `.xlsx`”后重试；文件需 ≤ 5 MB，ZIP 预检还限制条目 ≤ 500、解压总量 ≤ 20 MB 与异常压缩比 |
| 导入 Excel 后工作表没有替换，或提示工作表/单元格上限 | 当前工作簿存在非空单元格时导入会追加工作表而不是替换；上限为 20 个工作表、每表 2000 行 × 100 列、全工作簿非空单元格 20000、单格 32767 字符 | 用空工作簿导入可整体替换；超限时先删除多余工作表/清洗数据或拆分工作簿后再导入，失败时不会写入部分数据 |
| 导入的 Excel 公式没有重新计算 | 导入只读取文件内的公式缓存值。需要协同重算时可在公式栏重新录入支持的[同表公式](./sheet-calculation.md) | 属当前边界，见 [excel-export.md](./excel-export.md) 第 5 节；需要在 Excel/WPS 中计算后再导入，或直接填写结果值 |
| 导入 Word 提示暂不支持旧版 `.doc` / 文件已加密 | 旧版 `.doc` 是 OLE 二进制格式，当前只解析 `.docx`；被改名为 `.docx` 的旧格式或加密文档也会被拒绝 | 在 Word/WPS 中另存为 `.docx` 后重试；去掉加密/损坏文件后重新导出 |
| Word 导入/导出缺少图片，或导入后表格合并单元格消失 | 导入不保留 `.docx` 内嵌图片（保留替代文字并提示数量）；导出不抓取外链图片，降级为文字/链接提示；合并单元格按普通单元格降级 | 属当前边界，见 [decisions.md](./decisions.md) ADR-019；需要图片时在导入后手动插入图片链接 |
| 导入 Word/Excel 失败或提示文件过大 | 浏览器本地处理，单个文件上限 5 MB；Word 还会预检 ZIP（条目 ≤ 2048、总解压 ≤ 64 MB、大条目压缩比 > 200 拒绝） | 压缩/拆分文件后重试，或另存为无宏 `.docx` / `.xlsx`；如动态加载前端资源失败可刷新页面后重试 |
| 通过短码加入电子表格却进入了文档界面 | 服务器模式以服务端房间类型为准；P2P 手动输入短码默认按文档房间处理，新建电子表格或邀请链接才携带类型 | 使用邀请链接扫码/打开，或在大厅「新建房间或应用 → 电子表格」创建；服务器模式可让 `/api/join/<短码>` 解析正确类型 |
| 重启后收集表或名额丢失 | 多实例共写同一数据目录，或数据目录未持久化 | 保持单实例；备份/迁移时复制整个 `data/`（含 `forms.json`、`forms.wal`、`enroll.json`、`enroll.wal`、`enroll.identity-keyring.json` 与分片 `.ydoc`） |
| 启动时报收集表索引/日志、选课状态校验和/日志或身份密钥环损坏 | 快照/WAL 被手改、非末尾 WAL 损坏，或校验和失败/密钥环损坏；服务会拒绝启动且不覆盖原文件 | 先停服备份整个 `data/`，排查磁盘/中断原因；不要手改校验和或 WAL；密钥环丢失时旧身份 token 失效，学生重新验证即可，课程与名额仍在 |
| 直接查看 `forms.json` 或 `enroll.json` 看不到最近的元数据/选课变更 | 变更先追加在 `forms.wal`/`enroll.wal`，达到记录/体积/空闲/周期阈值或停服时才压实进快照，这是正常设计 | 需要完整备份时先停服，复制整个 `data/`（含两个 WAL）；不要只拷贝快照文件或手工删 WAL |
| 重启服务后学生身份似乎失效，或换机器后旧身份无效 | 默认依赖同目录 `enroll.identity-keyring.json`；更换/清理该文件或 `COLANWRITE_ENROLL_IDENTITY_SECRET`、token 过期（默认 2 小时）、系统删除或同短码重建都会使旧 token 401 | 保留密钥环或配置相同的固定 `COLANWRITE_ENROLL_IDENTITY_SECRET`（按密钥保护）；必要时在学生端重新验证身份；TTL 可由 `COLANWRITE_ENROLL_IDENTITY_TTL_MS` 调整 |
| MCP 客户端报 `HTTP 502：无法连接 coLANwrite 服务` | `COLANWRITE_URL` 错误、服务未启动、自签证书未被信任或端口不可达 | 先用 `curl -sk https://<主机>:8443/api/health` 验证；设置 `COLANWRITE_CA_FILE` 指向本地 `ca.pem`（本机回环默认放宽） |
| MCP 工具报 `缺少管理令牌` / `缺少创建者凭证` | 管理工具需要 `COLANWRITE_ADMIN_TOKEN`；创建者工具需要 `ownerToken` 参数或 `COLANWRITE_OWNER_TOKENS` / 映射文件 | 参考 [mcp.md](./mcp.md)；映射键写成 `room:短码` / `collect:短码` / `enroll:短码` 或短码；不要将管理令牌写入映射文件 |
| MCP 工具无响应或 stdout 出现非 JSON 行 | 客户端误把 stderr 当协议、或配置了 `COLANWRITE_MCP_DEBUG=1` 但混读日志；stdin 必须每行一条 JSON-RPC | 协议输出只在 stdout；stderr 仅诊断。客户端启动命令应为 `node --experimental-strip-types packages/mcp/src/index.ts` 且 `cwd` 为仓库根目录 |

## 电子表格房间与 Word / Excel 导入导出

| 现象 | 排查要点 | 详见 |
| --- | --- | --- |
| 通过短码加入电子表格却进入了文档界面 | 电子表格是独立房间类型 `kind='sheet'`；服务器模式以服务端房间类型为准，P2P 手动输入短码默认按文档处理，新建电子表格或邀请链接才携带 `type=sheet` | [excel-export.md](./excel-export.md) |
| Excel 导入/导出失败，或提示不支持 `.xls`/`.xlsm` | 全程在浏览器本地处理，不上传服务器；导入仅接受 `.xlsx`（≤ 5 MB，ZIP 预检），不执行公式/宏，公式只保留结果值、不重算；观察者可导出不可导入 | [excel-export.md](./excel-export.md) 第 5 节 |
| Word 导入/导出失败、提示旧版 `.doc` 或图片丢失 | 仅接受 `.docx`（≤ 5 MB，ZIP 预检），旧版 `.doc` 需先另存为 `.docx`；内嵌图片不保留（保留替代文字并提示），导出外链图片降级为文字提示，合并单元格降级；链接仅允许 http/https/mailto，不执行宏/脚本 | [decisions.md](./decisions.md) ADR-019 |
| 服务端导出与浏览器本地导出的格式/行为差异 | 服务端收集表/选课导出可选 `.xlsx` 或单表扁平 `.csv`（不含汇总工作表、不支持回填）；浏览器电子表格导出为本地生成，支持交互式表格和下拉验证，不做日期/数字格式推断 | [excel-export.md](./excel-export.md)、[operations.md](./operations.md) |
| 第三方组件许可与再分发 | Excel/Word 解析生成库在客户端按需加载，所有第三方组件以 npm 依赖使用、未修改源码 | [third-party.md](./third-party.md) |

## 创建者凭证、身份识别与旧数据

| 现象 | 排查要点 | 详见 |
| --- | --- | --- |
| 换浏览器/无痕窗口/清站点数据后看不到自己创建的收集表或选课后台 | 创建时只返回一次 `ownerToken`，服务端只存摘要，浏览器存本机 `localStorage`（`colanwrite:ownedCollectForms` / `colanwrite:ownedEnrollSystems`）；仍持有旧设备凭证时可在管理界面生成 10 分钟一次性转移码，在新设备兑换后旧凭证立即失效；旧设备凭证也已丢失则无绕过方式 | [operations.md](./operations.md)「应用凭证、旧数据与身份 token」 |
| 收集表填写者为何看不到行数据、汇总或协同口令 | 填写者打开 `/collect?form=<短码>` 只得到最小表头表单，提交由服务端校验并写入分片；填写者提交依赖完整服务的 `/api/forms` 可达 | [operations.md](./operations.md) |
| 学生身份识别 401/503、换机或重启后失效 | 身份 token 为无状态 HMAC 签名令牌（默认 2 小时、上限 2048 字符）；密钥环 `data/enroll.identity-keyring.json` 或 `COLANWRITE_ENROLL_IDENTITY_SECRET` 变化/丢失、系统删除或同短码重建均会失效，401 后重新识别即可；`NODE_ENV=production` 默认 fail-closed（503），需部署方注入真实 `EnrollIdentityVerifier`，仅在明确接受演示风险时设置 `COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1`；允许名单 `allowedStudentIds` 启用后名单外学号返回 `REJECTED` | [operations.md](./operations.md) |
| 备份/迁移 `data/` 或怀疑凭证/数据损坏 | `forms.json` / `enroll.json` 为 v2 且含创建者凭证摘要，把整个 `data/` 当敏感目录备份；不要手改 `ownerHash`、校验和或 WAL；旧 v1 无 `ownerHash` 只作为隐藏存档 | [operations.md](./operations.md)「数据与备份」、[security-audit.md](./security-audit.md) |

## 统一入房入口与后台删除

| 现象 | 排查要点 | 详见 |
| --- | --- | --- |
| 大厅输入 6 位短码后直接跳到收集表/选课页面 | 统一入口 `GET /api/join/<短码>` 解析类型：文档房间走口令/观察者流程，收集表跳 `/collect?form=<短码>`，选课系统无本机创建者凭证跳 `/enroll?system=<短码>`、有凭证进 `/enroll/admin?system=<短码>`；P2P 模式不解析服务端应用 | [operations.md](./operations.md)「服务端后台管理与统一短码」 |
| 后台删除收集表/选课系统后提示不存在，或旧页面仍能打开 | 删除不可恢复：收集表清理分片 `.ydoc` 与填写数据，选课清理课程/名单/nonce/实时订阅；旧页面可能缓存旧状态，刷新并确认 `/api/...` 返回 404；操作前确认短码并备份 `data/` | [operations.md](./operations.md) |
| 创建者列表删除项残留或部分失败 | `/enroll/admin` 列表可逐条删除或全选批量删除；服务端返回 404 的记录会清理本机残留，失败项保留并显示原因 | [operations.md](./operations.md) |

## 双击脚本提示 npm.cmd 或 npm 不存在

`rebuild.cmd` 以前硬编码 `call npm.cmd`。如果 npm 是 Volta 等提供的 `npm.exe` shim，
或者 Node 不在双击窗口的 PATH 中（nvm/fnm、安装后未重启 Explorer），就会报这个错。

当前脚本已经改为：

- 用 `call npm`，由 PATHEXT 自动选择 `.cmd` / `.exe`
- 启动前执行 `ensure-node.cmd`，自动补常见 Node 安装目录
- 新电脑没有 Node 时，会询问是否下载**便携版 Node 22 LTS** 到 `%LOCALAPPDATA%\coLANwrite\node`，无需管理员权限（约 30 MB 下载）
- 拒绝下载或下载失败时，明确提示手动安装
- 区分「缺 Node」与「缺 npm」，给出具体处理建议

新电脑推荐流程：

1. 双击 `start.cmd`
2. 出现下载提示时选择 `Y`
3. 安装完成后会自动继续安装依赖、生成证书、构建前端
4. 如果网络无法访问 nodejs.org，可手动安装 Node.js 22 LTS 后重开窗口

仍失败时：

1. 安装 Node.js 22 LTS（自带 npm），关闭并重新打开资源管理器或重启
2. 在 cmd 中执行 `where node` 和 `where npm`，两者都应返回路径
3. nvm-windows：先 `nvm use 22`，确认 `%NVM_SYMLINK%` 指向当前版本
4. 只在 Git Bash 中安装的 Node 对 cmd 不可见；请安装 Windows 版 Node，或在 Git Bash 里用 `./start.sh`

## 跨设备 P2P 连不上

症状：手机和电脑都能进房间、都显示在线人数，但内容不同步。

原因：Chrome/Edge 把 WebRTC 本地 IP 替换成随机 `.local` 主机名（mDNS 混淆）。
同机测试可解析，跨设备经常失败。

确认：打开 `/status`，如果候选地址是 `xxxx.local` 而不是 `192.168.x.x`，就是这个问题。

解决（任选其一）：

```powershell
npm run open:p2p    # Windows 专用：用带正确参数的浏览器启动，仅影响本次会话
```

> `npm run open:p2p` 只查找 Windows 版 Edge/Chrome 的安装路径；Linux/macOS 请手动启动浏览器并加
> `--disable-features=WebRtcHideLocalIpsWithMdns`。

或手动启动浏览器（Windows 示例）：

```text
msedge.exe --disable-features=WebRtcHideLocalIpsWithMdns
```

或改用服务器模式（推荐跨设备使用）。

手机浏览器通常不能加启动参数。跨设备演示时让电脑端带参数启动，手机正常访问即可。

## 导入证书

不导入也能用（手动点过警告页），但每次重启浏览器都会再提示，且无法注册 Service Worker。

首次运行服务会自动生成**本地 CA** `ca.pem` 和由它签发的服务器证书 `cert.pem`。
只需信任 `ca.pem` 一次：

```bash
# Windows（当前用户，无需管理员）
certutil -user -addstore Root "packages/server/certs/ca.pem"

# macOS
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain packages/server/certs/ca.pem

# Debian / Ubuntu
sudo cp packages/server/certs/ca.pem /usr/local/share/ca-certificates/colanwrite-ca.crt
sudo update-ca-certificates

# Fedora
sudo trust anchor --store packages/server/certs/ca.pem

# Linux 上的 Chrome / Chromium（使用 NSS 数据库）
certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n "coLANwrite Local CA" \
  -i packages/server/certs/ca.pem
```

之后换网络/IP（校园网 DHCP、休眠唤醒、切换 Wi-Fi）时，服务会用同一张 CA 在 15 秒内自动重签
`cert.pem` 并热替换 TLS 上下文，`ca.pem` 不变，因此**不需要重新导入或运行 `npm run cert`**。
启动时也会检测当前用户的信任库：如果 `ca.pem` 尚未导入，会提示对应平台的导入命令。

- 旧版本导入过 `cert.pem` 的，请改为导入 `ca.pem`（旧的 `cert.pem` 已升级为由本地 CA 签发）。
  确认无误后可删除旧的自签名信任记录：
  - Windows：`certutil -user -delstore Root "colanwrite.local"`（或按旧证书 SHA-1 指纹删除）
  - macOS：在「钥匙串访问」中搜索 `colanwrite.local` 并删除
- 补签失败或目录只读时，可手动执行 `npm run cert`（保留 CA）或 `npm run cert -- --reset-ca`
  （重置 CA，所有设备需重新导入）。手动 `npm run cert` 会强制重签并覆盖 `cert.pem`，
  外部证书（Let's Encrypt 等）部署不要执行。
- `start.cmd` / `start.sh` 只在 `cert.pem` 或 `key.pem` 缺失时生成证书，不会覆盖外部证书
  （如挂载的 Let's Encrypt）；外部证书由部署方自行轮换。
- 证书文件在 `packages/server/certs/`（便携版在根目录 `certs/`，可用 `COLANWRITE_CERT_DIR`
  覆盖），`ca-key.pem` 与 `key.pem` 私钥不要外发。

## 跨源后端不弹证书提示

现象：静态站页面填入后端地址后一直连不上，控制台出现证书错误，但页面上看不到可点击的
「继续访问」证书页面。

原因：`fetch` 与 WebSocket 不会显示证书警告，只有顶层导航才会。

处理顺序：

1. 打开「服务」面板，点击「打开服务地址（检查证书）」。
2. 遇到证书警告时，向主机确认地址和证书，请主机处理过期、地址不匹配等问题。
3. 回到原页面重新检测，确认服务接口和协作握手的结果。
4. 若已确认是证书问题，请主机为后端配置可信证书。
   - Cloudflare Origin CA 必须开启橙云代理，SSL 模式设为 Full (strict)；
   - DNS only（灰云）直连 Origin CA 会显示不受信任；
   - 或改用 Let's Encrypt 等公共证书。

顶层访问一次只在部分浏览器、当前会话内有效，不能替代受信任证书。

更稳妥的做法是给后端签发 Let's Encrypt 证书，并让该子域保持 **DNS only（灰云）**。
实测橙色云代理到大陆源站可能返回 Cloudflare 525；灰云 + 公共证书可以正常通过严格 TLS。

## 云备份（WebDAV）失败

云备份在编辑页侧栏「云备份」设置，由浏览器直接请求你填写的 WebDAV，不经过 coLANwrite 服务端；
地址、用户名、密码/令牌只保存在本机浏览器的 `localStorage`。可在「设置」里清除配置。

| 提示 | 常见原因与处理 |
| --- | --- |
| HTTP 401 / 403 | 用户名、密码或应用令牌不对，或账号没有目标目录的读写权限 |
| HTTP 404 | 恢复时文件不存在（先备份），或地址/目标路径错误 |
| HTTP 409 | 目标路径的父目录不存在。默认路径在 WebDAV 根目录；要写到子目录请先在 WebDAV 中创建目录 |
| HTTP 405 | 填写的地址不是支持 PUT/GET 的 WebDAV 目录 |
| 网络失败（提示 CORS） | 浏览器无法区分网络不通与 CORS 拦截。确认地址可达，并让 WebDAV 返回 `Access-Control-Allow-Origin`（当前页面来源）、`Access-Control-Allow-Methods: PUT, GET, OPTIONS`、`Access-Control-Allow-Headers: Authorization, Content-Type` |
| 当前页面 HTTPS 但 WebDAV 填了 http:// | 浏览器按混合内容拦截。改用 https:// 的 WebDAV；本地演示可在 http 页面测试 |

恢复操作是 CRDT 合并而不是覆盖：远端快照会与当前文档合并，不会删除本地已有内容；如果远端文件损坏
会先校验失败并保持当前文档不变。恢复的修改会同步给在线协作者。观察者可以备份，但不能恢复。
密码/令牌使用 Basic 认证，仅在 HTTPS（或本机 http 调试）下使用；HTTP 会明文传输凭据。

## 安全问题

公网部署至少要做：

1. 房间设置口令（否则知道短码即可读写）并优先用 8 位以上
2. 前面套 Nginx 限流，同时保留应用层令牌桶/失败冷却（阈值见 [operations.md](./operations.md)）
3. `/admin` 默认仅允许内网/回环来源；公网固定 IP 需同时配置应用层 `ADMIN_ALLOWED_IPS`/`ADMIN_ALLOWED_CIDRS` 与 Nginx 白名单，或走 VPN/Tailscale
4. 管理令牌使用 32 位以上随机串，页面只存当前标签页 `sessionStorage`
5. 生产选课接入真实身份 verifier（默认 fail-closed），并为班级配置允许名单；仅演示时显式启用占位实现

审计结论见 [security-audit.md](./security-audit.md)，反向代理配置见 [deploy-nginx.md](./deploy-nginx.md)。
