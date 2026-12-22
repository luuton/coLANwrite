# Excel（.xlsx）导出与电子表格导入 / 导出说明

> 最后核对：2026-12-22，v0.5.0（dev）。本文为功能/接口参考手册；决策背景见 [decisions.md](./decisions.md)。

收集表、选课结果与电子表格房间导出的都是真正的 Excel 工作簿（Office Open XML，`.xlsx`），不是把 CSV 改扩展名；
收集表与选课结果另提供**显式单表扁平 CSV**（`export.csv`）作为轻量兼容出口，CSV 与 `.xlsx` 是完全独立的两种格式，不互相冒充；创建者列表的批量 ZIP 归档也分别提供 `.xlsx` 与 `.csv` 两个入口，不混装（见第 2 节「批量 ZIP 归档」）。
Excel、WPS、LibreOffice 都能直接打开；数字列使用原生数值单元格，含多工作表、加粗表头、冻结首行与列宽；
服务端选课/收集表导出的数据工作表还带 Excel 原生交互式表格（ListObject + AutoFilter），收集表 `select` 列附带列表数据验证下拉；电子表格房间本地导出也会为表头合法且至少两行的数据表启用交互式表格，并导出房间内配置的下拉验证（见 5.3）。
收集表/选课结果导出由服务端零依赖实现；电子表格房间的导入与导出在浏览器本地完成（见第 5 节），同样复用仓库内的零依赖 `.xlsx` 生成器（本地导出优先尝试浏览器 `CompressionStream('deflate-raw')` 压缩，不支持时回退 STORED），不上传文件、不增加服务端接口。

## 1. 为什么是 ZIP + OOXML

`.xlsx` 本质上是一个 ZIP 容器，内部是固定路径的 XML 文件。项目没有引入 SheetJS/ExcelJS 等库，而是：

- `packages/shared/src/xlsx.ts`（零第三方依赖，浏览器与服务端共用）：
  - `buildStoredZip(entries, { compress? })`：手写 ZIP 的本地文件头、中央目录与 EOCD，固定 DOS 时间戳
    （1980-01-01），相同输入生成确定性字节，写入未压缩数据 CRC32、压缩/未压缩大小与 version needed 20。
    - 默认 **STORED（方法 0，不压缩）**；注入 `compress(data) => Uint8Array | null` 后，返回非 null 的条目写为
      **DEFLATE（方法 8）**，返回 null 则仍为 STORED。文件名按 UTF-8 写入；ASCII 文件名通用标志位为 0（大小/CRC 已知），
      含非 ASCII 字符时在本地头与中央目录设置 EFS 标志位（bit 11），便于中文条目名的批量归档被系统解压工具正确识别。
    - **ZIP64**：`buildStoredZip()` 与 `streamZip()` 在条目数 ≥ 65535、单条目/归档大小或中央目录偏移超过 32 位时自动写入
      ZIP64 本地/中央扩展字段（`0x0001`）、56 字节 ZIP64 EOCD（`0x06064b50`）与 20 字节 locator（`0x07064b50`），
      常规小归档仍保持原有 32 位结构与 version needed 20（逐字节兼容）。两个 API 均支持 `zip64: true` 强制输出 ZIP64；
      `streamZip()` 的流式条目需声明 `entry.zip64 = true` 才会使用 version needed 45 与 24 字节 data descriptor（允许 >4 GiB），
      未声明且实际字节超过 4 GiB 时会抛出中文错误。
    - 服务端通过 `compressXlsxData()` 注入 Node 内置 `node:zlib` 的 `deflateRawSync`（level 6），不增加第三方依赖。
  - `buildXlsx(sheets, { compress?, styles? })`：生成 OOXML 包，包含：
    - `[Content_Types].xml`
    - `_rels/.rels`
    - `xl/workbook.xml`、`xl/_rels/workbook.xml.rels`
    - `xl/styles.xml`（表头加粗样式 1；按需追加日期/数字样式，见下文）
    - `xl/worksheets/sheetN.xml`（启用可选表格/数据验证时含 `<dataValidations>`、`<tableParts>` 与 `xmlns:r`）
    - 可选 `xl/worksheets/_rels/sheetN.xml.rels`、`xl/tables/tableN.xml`（交互式表格与 AutoFilter；见下文「交互式表格与数据验证」）
    - 不传 `compress` 时输出仍为 STORED，默认行为与旧版逐字节兼容；浏览器电子表格房间的同步兼容导出（`buildWorkbookXlsx()`）走此默认路径，异步本地导出（`buildWorkbookXlsxAsync()`）则在 `CompressionStream('deflate-raw')` 可用时经共享 `streamXlsx()` 写 DEFLATE（方法 8），不可用时回退该 STORED 路径（见 5.3）。
  - 字符串用 `t="inlineStr"` 写入（XML 转义、去除非法控制字符、超长截断到 32767 字符），
    数字与布尔值使用原生 `<v>`（布尔带 `t="b"`），`null/undefined` 省略单元格。
  - 语义样式（P2-1）：单元格值除 `string | number | boolean` 外，还支持 `Date` 以及语义对象
    - `xlsxDateCell(value, 'date' | 'datetime', fallback?)` / `{ kind: 'date', value, format?, fallback? }`：
      换算为 Excel 1900 日期序列号写入数值 `<v>`，`datetime` 使用内置 `numFmtId=22`、`date` 使用 `numFmtId=14`；
      `xlsxDateSerial()` 只按 UTC 纪元算术计算（不受运行环境时区影响，包含 Excel 1900 闰年兼容规则），
      超出范围返回 `null`，此时回退为可读文本。`Date` 值按 `datetime` 处理。
    - `xlsxNumberCell(value, 'integer' | 'decimal2')` / `{ kind: 'number', value, format? }`：
      整数使用内置 `numFmtId=1`（`0`），小数/汇总均值使用 `numFmtId=2`（`0.00`）。
    - `createXlsxStyleTable(presence?)` 可显式在同步与流式构建之间共享样式编号；未使用语义单元格时样式表与旧版一致。
  - 工作表校验：最多 255 个、至少 1 个；名称不超过 31 字符，不能含 `\ / : * ? [ ]`、不能首尾 `'`、不能大小写不敏感重名。
  - 美观设置：每个表首行加粗；行数大于 1 时冻结首行 `ySplit="1"`；按内容估算列宽（中文按 2 宽，上限 60；显式宽度上限 120）。
  - `sanitizeXlsxFilename()`：清理文件名非法字符、压缩空白、截断并确保 `.xlsx` 后缀。
  - 流式写入与导出前估算见第 3、4 节。

## 2. 工作簿内容

服务端组装在 `packages/server/src/excel-export.ts`；两个同步构建函数默认启用 Node zlib DEFLATE（`compress: false` 可退回 STORED），
并另提供流式与估算 API（见第 3、4 节）。

### 选课结果 `buildEnrollWorkbook` / `streamEnrollWorkbook` / `estimateEnrollExport`

入口：`GET /api/enroll/systems/:id/export.xlsx`（创建者或 `view` 及以上管理员 Bearer）。前端小规模导出直接调用该接口，达到阈值（名单 ≥2000）时改为创建后台导出任务（见下方“后台导出任务”）；MCP `enroll_export_excel` 仍直接调用流式接口。

| 工作表 | 列 |
| --- | --- |
| `系统信息` | 项目/内容：标题、短码、生命周期状态、创建/定时/开始/关闭时间、学生标识正则规则、提示、导出时间 |
| `课程汇总` | 课程ID、课程标题、容量、已选人数、剩余名额、状态版本、更新时间 |
| `选课名单` | 课程ID、课程标题、座位、学生标识、名额版本（按课程名单顺序） |

文件名：服务端 `选课结果-<短码>.xlsx`（ASCII 回退 `enroll-<短码>.xlsx`）；浏览器端另按统一下载命名规则生成
`<系统标题>-<短码>-<YYYYMMDD>.xlsx`。数据来自 `EnrollService.adminSnapshot()`，只允许创建者或已鉴权管理员访问，导出会记录审计事件 `enroll-exported`。

- 创建/定时/开始/关闭/更新时间与导出时间使用 Excel 日期时间单元格（数值 + `numFmtId=22`）；空时间戳省略单元格。
- 容量、已选人数、剩余名额、状态版本、座位、名额版本使用整数样式单元格（`numFmtId=1`）；课程 ID、标题、学生标识等保持文本（`inlineStr`）。
- `课程汇总` 与 `选课名单` 带交互式表格（表名自动分配 `Table1`…，全工作簿唯一）与 AutoFilter，表头冻结筛选、隔行条纹；`系统信息` 为键值对，不加表格。
  `选课名单` 无任何名单行（`rowCount < 2`，例如尚未有人选课）或 `课程汇总` 无课程时只保留表头，不生成表格/关系条目。

### 收集表结果 `buildCollectWorkbook` / `streamCollectWorkbook` / `estimateCollectExport`

入口：`GET /api/forms/:id/export.xlsx`（创建者 Bearer）。前端小规模导出直接调用该接口，达到阈值（收集表 ≥5000 行）时改为创建后台导出任务（见下方“后台导出任务”）；MCP `collect_export_excel` 仍直接调用流式接口。

| 工作表 | 说明 |
| --- | --- |
| `填写数据` | 序号、响应ID、提交时间、填写人，以及按表单顺序的全部列标题；仅包含未被墓碑删除的行，按统一排序输出 |
| `统计汇总` | 列ID、列标题、类型、非空填写数、数字个数、合计、平均、最小值、最大值、时间范围 |
| `选项统计` | 列ID、列标题、选项、计数（展开 select 列的每个选项） |

- 数据由 `CollectService.exportData()` 一次扫描所有开放分片得到，同时复用同一次扫描生成统计，避免 summary 与导出不一致或重复读盘。
- 单元格语义（`collectCellForExport`）：
  - 文本列：字符串（含数字文本）一律按 `inlineStr` 写下，`=` 等开头仍作为普通文本，不作为公式；
  - 数字列：有限数字为原生数值单元格，整数用 `numFmtId=1`，非整数用 `numFmtId=2`（显示两位小数）；非数字或空值省略；
  - 选项列：字符串按文本写入，空值省略；
  - 时间列：合法墙上时间 `YYYY-MM-DDTHH:mm`（可带 `:ss`）按日期时间单元格写入（`numFmtId=22`，按 UTC 分量换算，避免服务器时区偏移）；非法/无法解析的时间保留原文本作为回退；
  - 提交时间：有效正时间戳写日期时间单元格；序号、计数、已填数等为整数样式；汇总的合计/平均/最小/最大为整数或两位小数样式；时间范围保持可读文本。
- 墓碑行（`_deleted=true`）不会出现在导出中，与汇总口径一致。
- `填写数据`、`统计汇总`、`选项统计` 在有数据行时各带一个交互式表格 + AutoFilter（无数据行时只保留表头）。
  `select` 列在 `填写数据` 数据区（列从 E 起，对应表单列序；起止行为第 2 行至末行）附加 Excel 列表数据验证下拉，选项来自表单列 `options`；
  选项含逗号/换行/非法控制字符或合并长度超过 Excel 内联 255 字符上限时跳过该列验证（不影响数据导出）。
  选项中的双引号按 Excel 公式字符串规则双写，XML 特殊字符转义；非法 `sqref` 或配置不会生成损坏的工作簿。
- 文件名：服务端 `收集表-<短码>-<标题>.xlsx`（ASCII 回退 `collect-<短码>.xlsx`）；导出记录审计事件 `collect-exported`。

#### 交互式表格与数据验证（共享层）

`buildXlsx`/`streamXlsx`（及 `streamWorksheetXml`）的 `XlsxSheet`/`XlsxStreamSheet` 可为每张表设置可选的
`table?: boolean | { name?: string }` 与 `dataValidations?: readonly XlsxDataValidation[]`：

- **表格**：首行必须全部为非空且互不重复（大小写不敏感）的字符串表头，且至少 1 行数据（`rowCount >= 2`），否则自动跳过；
  默认按页序分配 `Table1`、`Table2`… 并避开显式表名，显式名称全局唯一（不区分大小写）、须以字母/下划线开头且不含空格，非法/重复抛中文错误。
  每张表写入 `xl/tables/tableN.xml`（`ref`/`autoFilter` 覆盖表头至末行、`headerRowCount="1"`、`totalsRowCount="0"`、唯一列名、
  `TableStyleMedium2` 隔行条纹）、工作表关系 `xl/worksheets/_rels/sheetN.xml.rels`（`rId1` → `../tables/tableN.xml`）、
  `[Content_Types].xml` 的 table 覆盖，以及工作表内 `<tableParts>`（位于 `</sheetData>` 与 `<dataValidations>` 之后）；
  含表格的工作表根节点带 `xmlns:r`。每表最多一个表格。
- **数据验证**：仅支持 `type="list"`；`sqref` 为单个简单范围（如 `E2:E10` 或单格），须落在本表行列范围内（不接受 `$`/工作表前缀/多范围/反向范围）；
  `formula`（可带前导 `=`，公式引用）与 `options`（内联列表）二选一。内联选项逐项做 XML/引号转义；空值、同时提供两者、含逗号/换行/控制字符、
  合并超过 255 字符的条目按序跳过。`<dataValidations>` 位于 `</sheetData>` 之后、`<tableParts>` 之前。
- **兼容与流式**：未设置 `table`/`dataValidations` 的工作表不新增任何 ZIP 部件、工作表 XML 与旧版一致；
  流式路径只为需要表格的工作表提前读取首行（表头）规划全局表名/列名，不会预读全部数据行，同步与流式产出相同的表格/关系/验证部件。

### CSV 扁平导出 `buildEnrollCsv` / `streamEnrollCsv` / `buildCollectCsv` / `streamCollectCsv`

共享层 `@colanwrite/shared/csv`（`packages/shared/src/csv.ts`）提供服务端与 MCP 共用的零依赖 CSV 工具：
`neutralizeCsvFormula`、`escapeCsvField`、`formatCsvRow`、`buildCsv`/`buildCsvBytes`、流式 `csvChunks` 与 `sanitizeCsvFilename`；
服务端组装在 `packages/server/src/csv-export.ts`。CSV 是**单表扁平数据**（RFC 4180 字段转义、CRLF 行尾），
不复刻 `.xlsx` 的工作表拆分、样式、日期数值与统计汇总：

| 导出 | 入口 | 列/行语义 |
| --- | --- | --- |
| 选课结果 | `GET /api/enroll/systems/:id/export.csv`（创建者 Bearer）；前端「导出 CSV」与 MCP `enroll_export_excel`（`format: 'csv'`） | 表头固定 `系统短码,系统标题,课程ID,课程名称,容量,已选人数,剩余名额,学号`；每门课每名已选学生一行，学号按名单顺序；无人选课的课程仍输出一行空学号；不含系统信息/课程汇总工作表、允许名单、令牌或 `ownerHash` |
| 收集表结果 | `GET /api/forms/:id/export.csv`（创建者 Bearer）；前端「导出 CSV」与 MCP `collect_export_excel`（`format: 'csv'`） | 表头固定 `记录ID,提交时间,填写者` 后接按表单顺序的全部列标题；每条有效响应一行，按 `sortCollectRows` 排序，排除墓碑行；不含统计汇总/选项统计工作表、令牌或 `ownerHash` |

- **编码与公式防护**：默认 UTF-8 带 BOM（便于 Excel 识别中文），文本值（含标题、表单列、填写者等）经公式注入防护：
  去除前导空格后若以 `=`、`+`、`-`、`@`、Tab、CR、LF 开头，则前置单引号 `'` 作为普通文本；含逗号、引号、CR/LF 的字段按 RFC 4180 加引号/双写引号。
- **类型与时间**：数字保持裸数值文本（不加引号）；收集表时间列合法值输出 `YYYY-MM-DD HH:mm:ss`（UTC 分量，与 xlsx 日期时间单元格一致），
  提交时间有效时间戳同样按 UTC 输出，超出 Excel 日期范围回退本地可读时间，非法/缺失输出空；填写者为空回退 `匿名填写者`。
- **流式与估算**：`streamEnrollCsv` / `streamCollectCsv` 返回与 `StreamingExportWorkbook` 兼容的 `{ filename, asciiFilename, stats, chunks }`，
  `csvChunks` 按约 8192 字符分块懒产出字节，路由分块写出且不设 `Content-Length`；`stats` 含 `dataRowCount`/`columnCount`
  与精确未压缩字节（CSV 不压缩，压缩估算与未压缩相等），与同步 `buildEnrollCsv`/`buildCollectCsv` 的字节逐字节一致。
- **文件名**：`sanitizeCsvFilename()` 清理非法字符、空白转 `-`、截断到 80 字符并保留 `.csv`；服务端文件名
  `选课结果-<短码>.csv`（ASCII 回退 `enroll-<短码>.csv`）与 `收集表-<短码>-<标题>.csv`（ASCII 回退 `collect-<短码>.csv`）。
- **与 xlsx 的独立性**：CSV 不包含系统信息/统计汇总/选项统计等工作表，也不含任何 Excel 样式或日期序列号；需要汇总统计时请导出 `.xlsx`。
  收集表/选课结果的上传回填导入（`.xlsx` 与 `.csv` 均未实现，见第 4 节）。

### 后台导出任务（持久化队列，选课 / 收集表）

较大导出可改为服务端后台任务：`ExportJobService`（`packages/server/src/export-jobs.ts`）在数据目录中持久化任务与生成文件，
覆盖大导出分块写盘、重启恢复与 24 小时可下载；共享层已支持 ZIP64，另有服务端跨资源流式归档接口（见下节）。
共享契约在
`packages/shared/src/exportJobs.ts`（`ExportJobView`、状态/格式校验、路径辅助、24 小时 TTL、列表上限 20）。

**HTTP 接口（均需对应资源创建者 Bearer；选课系统另接受具备对应角色权限的管理员 Bearer；任务与资源短码绑定，不能跨资源读取）**：

| 方法与路径 | 作用 | 结果 |
| --- | --- | --- |
| `POST /api/enroll/systems/:id/export-jobs`、`POST /api/forms/:id/export-jobs` | 创建任务，body `{ "format": "xlsx" \| "csv" }`（`format` 省略默认 `xlsx`；空体/非法格式 400） | `202 { job }`；同资源已有导出或任务占用返回 409，全局任务数达到上限（默认 100）或元数据无法保存返回 503 |
| `GET .../export-jobs` | 列出该资源最近任务（新→旧，最多 20 条） | `200 { jobs }` |
| `GET .../export-jobs/:jobId` | 查询单个任务状态 | `200 { job }`；编号不合法/不存在/跨资源 404 |
| `GET .../export-jobs/:jobId/download` | 下载已完成任务的生成文件（同样受 `export` 动作限流） | 200 带 `Content-Type`、`Content-Length`、`Content-Disposition`（ASCII + RFC 5987）、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；queued/running 或 failed 返回 409（含 `job`），成功文件丢失返回 410 |

任务视图字段：`id`（32 位小写十六进制）、`kind`（`enroll`/`collect`）、`resourceId`、`format`、`status`
（`queued`/`running`/`succeeded`/`failed`）、`filename`、`createdAt`/`startedAt`/`finishedAt`/`expiresAt`、`bytes`、`error`。
不保存也不返回创建者凭证、学号名单或行数据；`asciiFilename` 仅服务端内部用于 `Content-Disposition`。

**队列、持久化与重启语义**：

- 同一资源的直接导出、后台任务、下载和资源删除共用 `FeatureGuards.exportGate`。导出进行中删除返回 409，完成后可重试。
  删除资源会清理该资源的结果文件和任务元数据。
- 单 worker 按创建顺序（FIFO）处理队列；开始任务时调用 `EnrollService.adminSnapshot(id)` 或
  `CollectService.exportData(id)` 并复用既有 `streamEnrollWorkbook` / `streamCollectCsv` 等流式生成器。资源已被删除时任务失败并生成
  `选课系统不存在或已删除` / `收集表不存在或已删除` 的中文错误。
- 字节分块写入 `<DATA_DIR>/export-jobs/<id>.bin.tmp`（每块写全、`fsync` 后原子替换为 `<id>.bin`）；任务元数据原子写入
  `export-jobs/jobs.json`（独占临时文件，权限 `0600`，`fsync` 后原子替换）。发现损坏元数据时保留恢复副本并告警。
  生成器仍会在 `adminSnapshot`/`exportData` 阶段按既有服务层实现物化数据，
  但不再把整本工作簿同时留在 HTTP 响应缓冲或内存中，响应连接断开也不影响已持久化的任务。
- 成功或失败后 `expiresAt = finishedAt + 24h`。服务周期清理过期任务与 `.bin`，启动时检查孤立的结果和临时文件。
  关停时 `close()` 停止 worker，正在写盘的任务在下一个分块检查点中断并回到 `queued`（不标失败、不写失败审计），
  下次启动重新生成；`queued`/`running` 任务重启后都会按创建时间重新排队，已成功文件仍可查询/下载。
  重启时若发现成功任务文件缺失会标为失败（`导出文件已丢失，请重新创建导出任务`），下载接口返回 410。
- 审计事件：`enroll-export-job-created` / `-finished` / `-failed` / `-downloaded` 与 `collect-export-job-*` 对应事件，
  字段包含资源短码（`system`/`form`）、操作者角色（`owner`、`view`、`manage` 或 `delete`）、`job` 和 `format`。完成和下载记录字节数，失败记录脱敏错误摘要，
  不包含名单、令牌或原始学生数据。直接导出仍记录原有 `enroll-exported` / `collect-exported`。
- 数据目录可用 `StackOptions.exportJobsDir` 覆盖（`null` 禁用后台任务；默认 `DATA_DIR/export-jobs`），`/api/info` 以
  `capabilities.exportJobs` 暴露是否启用。

**客户端行为**：`ui/export/useExportJobs.ts` 在管理页挂载时拉取任务列表，对 `queued`/`running` 任务每秒轮询并在面板显示；
`ExportJobPanel` 展示进行中任务与最近一个已结束任务。选课名单 ≥2000 条、收集表有效数据 ≥5000 行时，现有规模确认弹窗会改为确认创建后台任务
（Excel/CSV 均适用），创建成功后当前页面在任务完成时自动下载一次；刷新页面后保留的任务只展示手动「下载文件」按钮，不自动重复下载。
后台任务进行中会禁用该资源的其他导出、删除与选课归档等互斥操作。低于阈值的导出、创建者列表批量 ZIP 与选课结束一键归档仍沿用原有浏览器/直接流式路径。

### 服务端跨资源流式归档（POST /api/export-archive）

路由位于 `feature-api.ts#handleExportArchiveApi`（`http-api.ts` 在选课/收集表鉴权路由前分发），用于一次请求把多个选课系统/收集表按指定格式打成一个服务端流式 ZIP：

- **请求**：`POST /api/export-archive`，`Content-Type: application/json`，body `{ "format"?: "xlsx" | "csv", "resources": [{ "kind": "enroll" | "collect", "id": "<短码>", "ownerToken": "<该资源的创建者凭证>" }] }`。
  `format` 省略默认 `xlsx`；`resources` 必填、最多 50 项、不允许重复的 `kind|短码`；短码大小写归一化；每个 `ownerToken` 只校验对应资源自身的创建者凭证（不接受管理员凭证、不能串用其他资源凭证）。
  `GET` 或未知路径返回 404，非法格式/空列表/超 50/重复/缺凭证/凭证过长返回 400，短码或资源不存在返回 404，凭证错误返回 403（按资源分别计入失败冷却），任一资源导出互斥占用中返回 409。
- **流程与输出**：先逐项校验资源存在与创建者凭证，全部通过后原子占用所有资源的 `exportGate` 互斥锁，再按请求顺序用现有 `streamEnrollWorkbook`/`streamEnrollCsv`/`streamCollectWorkbook`/`streamCollectCsv` 生成条目，最后用共享 `streamZip(entries)` 边生成边发送外层 ZIP（外层条目保持 STORED，不再二次压缩）。
  响应 `Content-Type: application/zip`，`Content-Disposition` 文件名 `资源归档-<格式>-<YYYYMMDD>.zip`（ASCII 回退 `colanwrite-archive-<format>-<YYYYMMDD>.zip`），无 `Content-Length`；条目名沿用各资源导出文件名，重名时自动追加序号。
  任一资源缺失/失败时整体失败，不返回部分归档；响应结束后记录审计 `export-archive-generated`（仅含资源短码列表、格式与字节数，不含令牌）。
- **边界**：外层 ZIP 的常规大小保持标准 32 位 ZIP；`streamZip()` 对单个超过 4 GiB 的流式条目要求调用方声明 `zip64: true`，当前归档路由尚未为未知大小的资源条目预声明 ZIP64，因此单个资源归档件超过 4 GiB 会在发送过程中报错断开。客户端 `packages/client/src/api/exportArchive.ts` 提供 `exportArchiveZip(format, items, signal?)` 调用该接口（120 秒超时）；页面中的「我创建的」本地批量 ZIP 与选课结束一键归档仍走原有浏览器路径，不依赖本接口。

### 批量 ZIP 归档（创建者，浏览器本地）

入口：`/enroll/admin`（短码列表页，未进入单个系统时）与 `/collect` 首页的「我创建的…」列表新增勾选框、全选与
「导出所选 ZIP（n）」「导出所选 CSV ZIP（n）」两个按钮（选课列表保留原有批量删除）。归档完全在浏览器本地完成：

- 仍然逐项调用现有创建者导出接口（`.xlsx` 归档为 `GET /api/enroll/systems/:id/export.xlsx` / `GET /api/forms/:id/export.xlsx`，
  `.csv` 归档为 `GET /api/enroll/systems/:id/export.csv` / `GET /api/forms/:id/export.csv`），
  每个请求只使用本机 `localStorage` 里该资源自己的 `ownerToken`（不串用其他条目的凭证）；本地批量路径不调用服务端归档接口，也不向管理员或其他创建者开放导出。
- 确认弹窗后顺序导出所选项（显示 `正在导出 i / n：标题`），在内存中收集每个 `.xlsx` 字节，再用共享 `buildStoredZip()`
  打包为外层 ZIP（外层条目 method 0：xlsx 内部已压缩，不再二次压缩）；归档文件名 `选课系统-ZIP-YYYYMMDD.zip` /
  `收集表-ZIP-YYYYMMDD.zip`，条目名沿用统一下载命名 `<标题>-<短码>-<YYYYMMDD>.xlsx`。条目名含中文时设置 ZIP UTF-8
  标志位（bit 11），重复条目名（防御性处理）自动追加序号。
- 某个条目失败（401/403、网络、导出互斥等）会被记录并继续处理其余条目；只要有成功条目就下载 ZIP 并在页面提示成功数量与失败明细，
  全部失败或内容为空时不下载。导出期间禁用该列表的筛选、打开、删除/创建与重复导出操作；已展开的单个系统导出按钮行为不变。
- **批量 CSV ZIP**：`导出所选 CSV ZIP（n）` 沿用同一套选择/确认/进度/部分失败流程与 `buildStoredZip()` 本地打包：每个条目调用创建者
  CSV 接口并使用该条目自己的 `ownerToken`，归档文件名为 `选课系统-CSV-ZIP-YYYYMMDD.zip` / `收集表-CSV-ZIP-YYYYMMDD.zip`（区别于 xlsx 归档），
  条目名为 `<标题>-<短码>-<YYYYMMDD>.csv`，中文条目名同样设置 ZIP UTF-8 标志位（bit 11）；条目字节即接口返回的 UTF-8（带 BOM）CSV，
  不再二次压缩。确认弹窗明确说明 CSV 是单表扁平明细——选课每门课每名已选学生一行，不含系统信息、课程汇总等统计工作表；
  收集表每条有效响应一行，不含统计汇总与选项统计工作表。批量 CSV 不会绕过大体量确认：确认前逐项读取规模（选课用管理快照统计
  已选名单条数，收集表用 `GET /api/forms/:id/summary` 的 `totalRows`），存在选课名单 ≥2000 条或收集表有效数据 ≥5000 行时，仍会弹出
  与单资源一致的「导出较大的…？」确认，取消则不下载。
- 边界：本地批量归档仍会在浏览器内存中组装（受本机已创建资源数量与各工作簿大小限制），该本地路径不提供流式写盘或 ZIP64（>4 GiB；需要服务端流式跨资源归档可使用 `POST /api/export-archive`，见上节）；
  单资源的大规模导出（选课名单 ≥2000 / 收集表 ≥5000 行）已在管理页改用服务端后台导出任务（见上节），但批量 ZIP 仍逐项走直接流式接口；
  `.xlsx` 归档内容是各资源当前的完整 `.xlsx` 快照（不打包 `.csv`、文档或电子表格房间导出），`.csv` 归档只打包各资源的扁平 CSV 明细
  （不打包 `.xlsx` 统计汇总），两者都不改变资源生命周期或服务端数据。

### 选课结束后一键归档 ZIP（创建者，单系统）

入口：`/enroll/admin?system=<短码>` 的单系统详情页；仅当该选课系统 `phase === 'closed'` 时，顶部操作栏显示「一键归档 ZIP」按钮。
归档完全在浏览器本地编排，不新增服务端接口：用当前管理凭证（创建者或管理员 `token`）依次调用既有的
`GET /api/enroll/systems/:id/export.xlsx` 与 `GET /api/enroll/systems/:id/export.csv`（严格顺序执行，遵守服务端导出互斥），
把两份 Blob 与 `manifest.json` 用共享 `buildStoredZip()` 打成外层 ZIP（method 0，不再二次压缩）后下载；
实现见 `packages/client/src/ui/export/enrollArchive.ts`（`buildEnrollArchive` / `buildEnrollArchiveManifest`）。

- 归档文件名：`选课归档-<标题>-<短码>-<YYYYMMDD>.zip`（`buildFileName()` 清理标题非法字符并截断；日期取本地生成日）；
  `manifest.generatedAt` 与文件名使用同一生成时间。
- 条目：`<标题>-<短码>-<YYYYMMDD>.xlsx`（完整工作簿：系统信息、课程汇总、完整选课名单）、
  `<标题>-<短码>-<YYYYMMDD>.csv`（扁平名单，含学号）、`manifest.json`（固定 ASCII 名）。中文条目名沿用 ZIP UTF-8 标志位（bit 11），
  `manifest.json` 为不带 BOM 的 UTF-8 JSON（可直接 `JSON.parse`）；xlsx / csv 字节原样保留。
- `manifest.json` 字段：`schema: "colanwrite.enroll-archive"`、`version: 1`、`generatedAt`、`systemId`、`title`、`phase`、
  `createdAt` / `updatedAt` / `startAt` / `startedAt` / `closeAt` / `closedAt` / `stateUpdatedAt`（ISO 8601 或 `null`）、`stateVersion`、
  `courseCount`、`enrolledCount`（各课程 `used` 之和）、`courses[]` 摘要（`id` / `title` / `capacity` / `used` / `remaining` /
  `version` / `updatedAt`）、`files`（`xlsx` / `csv` / `manifest` 三个条目名）。**manifest 不包含任何学生学号**
  （不含 `roster`、允许名单、身份 token 等；学号只出现在 xlsx / csv 快照里）。
- 确认与互斥：已选名单 ≥2000 条时先沿用 `shouldConfirmLargeExport` 的大规模确认；归档使用独立的 `archiveBusy` 状态，
  归档期间禁用导出、删除、阶段/规则/课程/导入等操作（反之这些操作或手动刷新进行中时归档按钮也不可点），防止并发触发服务端导出互斥。
  失败（401/403、网络、导出互斥、内容为空等）不下载归档并显示易读错误；401/403 进入管理权限失效提示。
  归档完成后常规「导出 Excel」「导出 CSV」仍可继续使用。
- 边界：归档是系统**关闭后的全量结束快照**，只打包当前 `state` 对应的 xlsx / csv / manifest，不做增量/差异或包内改写；
  整个 ZIP 在浏览器内存中组装（无流式写盘或 ZIP64；单系统大导出不走后台导出任务，仍使用现有直接流式接口）；仅 `closed` 阶段可生成（helper 会拒绝 pending/open、
  空内容或缺失快照）；两次既有导出仍各自记录 `enroll-exported` 审计事件，不新增服务端路由或审计事件类型。

## 3. HTTP 响应与下载

`feature-api.ts` 的 `sendStreamingExport(res, payload, contentType)` 统一设置：

- `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`（`.xlsx`）或 `text/csv; charset=utf-8`（`.csv`）
- 不设置 `Content-Length`，由 HTTP 分块传输（`Transfer-Encoding: chunked`）逐块写出
- `Content-Disposition: attachment; filename="<ascii 文件名>"; filename*=UTF-8''<RFC 5987 编码文件名>`
- `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`
- `Access-Control-Allow-Origin: *`、`Access-Control-Expose-Headers: Content-Disposition`

浏览器端 `packages/client/src/api/{enroll,forms}.ts` 用 `fetch` 取回 Blob，经 `ui/export/download.ts` 的 `downloadBlob()` 以隐藏 `<a download>` 触发下载并延迟回收 object URL。
MCP 工具则把二进制直接写入 `COLANWRITE_EXPORT_DIR` 或 `savePath`，只返回路径和字节数。

**当前路由状态**：`feature-api.ts` 的 `GET .../export.xlsx` 与 `GET .../export.csv` 在完成创建者鉴权、导出互斥 `exportGate` 后，
分别调用 `streamEnrollWorkbook` / `streamCollectWorkbook` 或 `streamEnrollCsv` / `streamCollectCsv`，通过 `sendStreamingExport()` 分块发送
（`.xlsx` 为 method 8 压缩 ZIP；`.csv` 为 UTF-8 分块字节流）；响应结束时按累计实际写出字节记录 `enroll-exported` / `collect-exported`
（含 `format: 'xlsx' | 'csv'`）。客户端中断时释放导出互斥并记录 `enroll-export-stream-failed` / `collect-export-stream-failed`
（日志含 `format`，不返回半截 JSON 错误）。同步 `build*Workbook()` 与 `build*Csv()` 仍保留给测试与需要完整字节的调用方。

### 3.1 流式 API

共享层新增按块产出的构建器，不改变上述同步函数返回形状：

- `streamWorksheetXml(rows, { rowCount?, columnCount?, columnWidths?, styles?, batchChars?, table?, dataValidations? })`：逐行序列化单个工作表 XML，
  每累计约 `batchChars`（默认 8192 字符）产出一块 `Uint8Array`，不缓存全部行；数组输入可自动推导行/列数，异步行迭代器必须声明
  `rowCount` 与列数/列宽（`dimension` 在流首输出），若实际行数或列宽与声明不符会抛错（可能已输出部分块，调用方应丢弃）。
  可选 `table`/`dataValidations` 仅输出本工作表内的 `tableParts`/`dataValidations`（单表构建默认表格编号 1、无 sheet 关系部件，供包内自行装配）。
- `streamZip(entries, { compress?, compressStream? })`：条目使用通用标志位 bit 3 的 data descriptor（本地头 CRC/大小写 0，
  中央目录记录实际值），因此无需预缓存整个条目；启用压缩时必须提供异步 `compressStream(source) => AsyncIterable<Uint8Array>`。
- `streamXlsx(sheets, { styles?, compress?, compressStream?, batchChars? })`：固定 XML 部件（workbook/styles 等）
  作为小条目立即输出，工作表逐行流式写入 ZIP；默认 STORED，只有 `compress: true` 且提供 `compressStream` 时写 method 8。
- 服务端 `streamEnrollWorkbook(state, { exportedAt?, compress? })` 与
  `streamCollectWorkbook(form, rows, { summary?, exportedAt?, compress? })` 返回
  `{ filename, asciiFilename, stats, chunks }`：`chunks` 为懒执行的异步字节块迭代器（默认经 `node:zlib` `createDeflateRaw`
  流式压缩，method 8 + data descriptor）；`stats` 为导出前估算（见 3.2）。
- 内存与开销：流式路径不会把整本工作簿或整张工作表的 XML 缓存在内存中，内存主要与单块行缓冲、压缩流窗口和固定部件大小相关；
  但 `stream*Workbook` 会先遍历一次数据计算 `stats`（随后流式阶段再遍历一次），且 `estimate` 本身需要遍历全部行；若调用方改为
  自建行迭代器，可跳过或缓存自己的估算。同步 `build*Workbook` 仍会在内存中物化所有行与整个压缩/未压缩 `.xlsx` 字节。

**估算提示的当前状态**：管理端在导出前使用现有收集表汇总行数与选课名单计数做确认提示（收集表 ≥5000 行、
选课名单 ≥2000 条）；尚未新增独立估算接口或响应头。若后续要接入，可在导出前调用 `estimateEnrollExport(state, { exportedAt })` /
`estimateCollectExport(form, rows, { summary, exportedAt })`，按 `stats.rowCount`、`stats.estimatedCompressedBytes`、`stats.warnings`
返回提示。服务端流式路由在开始写响应前已保留鉴权、404、导出互斥；`stats` 的预遍历目前仍在 `stream*Workbook` 内计算但路由未使用。
后台导出任务与持久化导出队列已实现（见上节「后台导出任务（持久化队列，选课 / 收集表）」）；独立估算接口与导出前流式预读仍未做。

### 3.2 导出前规模估算与提示

`packages/shared/src/xlsx.ts` 提供 `XlsxExportEstimate` 与 `estimateXlsxExport(sheets, options?)`（及数组便捷版 `estimateXlsx()`）：

| 字段 | 含义 |
| --- | --- |
| `sheetCount` / `rowCount` / `maxColumns` | 工作表数、总行数（含表头）、全工作簿最大列数 |
| `nonEmptyCellCount` / `textCharacters` | 实际写入的非空单元格数（含空字符串单元格）与文本总字符数 |
| `estimatedUncompressedBytes` | XML + ZIP 头的粗略未压缩体积估算（启发式，非精确值） |
| `estimatedCompressedBytes` | 按 `XLSX_ESTIMATED_DEFLATE_RATIO`（0.35）估算的压缩后体积（启发式） |
| `warnings` | 面向用户的提示：行数/列数超过 Excel 上限、总行数 ≥ 10000、非空单元格 ≥ 100000、未压缩估算 ≥ 8 MB 等 |

常量：`XLSX_MAX_SHEET_ROWS=1_048_576`、`XLSX_MAX_SHEET_COLUMNS=16_384`（Excel 硬上限，仅提示不自动截断）、
`XLSX_PREFLIGHT_WARN_ROWS=10_000`、`XLSX_PREFLIGHT_WARN_CELLS=100_000`、`XLSX_PREFLIGHT_WARN_BYTES=8*1024*1024`。
估算不构造工作簿字节，但会遍历数据一次；服务端 `stats` 复用同一套逻辑。收集表本身仍受 `COLLECT_DEFAULT_MAX_TOTAL_ROWS`（20000 行）等
既有表单配额约束。

## 4. 边界与安全

- 当前 HTTP 导出路由已改为流式分块响应并默认 DEFLATE 压缩，不再在路由层整包缓冲 `.xlsx` 字节；
  但取数据阶段 `service.exportData()` / `adminSnapshot()` 仍会物化行数据，且 `stream*Workbook` 为计算 `stats` 会先遍历一次数据。
  后台导出任务（见上节）会按分块写入磁盘并在重启后恢复队列/已完成文件；仍受单实例数据目录约束。共享 ZIP 层已支持 ZIP64，服务端另提供
  `POST /api/export-archive` 跨资源流式归档（单资源 >4 GiB 的流式条目限制见该节）；收集表按分片存储并受总行数上限约束，适合单实例中规模导出。
- 所有文本（`.xlsx` 以 inline string、`.csv` 前置单引号）都按普通文本写出，避免以 `=`, `+`, `-`, `@` 开头的内容被 Excel 当公式执行；日期与数字语义单元格只写入数值
  `<v>`，同样不含 `<f>`。工作表名与文件名由服务端清洗/固定，不采用用户输入的 sheet 名。
- 字符串最长保留 32767 字符（Excel 单元格上限），非法 XML 控制字符被移除。
- 导出接口要求创建者 Bearer（选课系统另接受已按角色鉴权的管理员 Bearer）；未授权 401、凭证错误 403、权限不足 403、不存在 404；不会返回其它系统/表格的名单。
- 当前服务端导出已包含交互式表格对象（ListObject）与 AutoFilter，收集表 `select` 列带列表数据验证下拉；仍不包含图表、透视表、
  条件格式或跨工作表隐藏选项源。浏览器电子表格房间本地导出也为表头合法且至少两行的数据表启用交互式表格与 AutoFilter
  （空表/单行/非法或重复表头自动跳过）；浏览器电子表格本地导出对配置了下拉规则的房间也会写出 `dataValidations`（合法且至少两行的数据表同时启用交互式表格）。
  `.csv` 不是 `.xlsx` 的替代品；批量 ZIP 归档分为 `.xlsx` 与 `.csv` 两个独立入口（各入口只打包对应格式，互不混装）。客户端单资源「导出 CSV」与批量 CSV ZIP 在数据较大时（收集表 ≥5000 行、选课名单 ≥2000 条）都会先弹窗确认。
  表格/验证的 OOXML 部件、关系与内容类型由共享层测试与 ZIP 读取校验覆盖；尚未在本环境用桌面 Excel/WPS/LibreOffice 实机打开复核，
  若 Tablet/WPS 版本对表格样式或验证有差异，可只依赖数据本身或关闭相应配置。
- 日期时间语义：选课/收集表导出中的有效时间戳写为 Excel 1900 日期系统序列号并带 `numFmtId=22`（日期用 `14`），按 UTC 纪元分量计算，
  不受运行环境时区影响；Excel 中按对应墙上时间显示。无效/超出范围的日期保留可读文本回退（收集表 time 列保留原字符串）；
  非时间文本不会被误转。1900-03-01 之前的日期遵循 Excel 1900 日期系统兼容规则，当前不支持 1904 日期系统。
- 收集表/选课结果的上传回填导入均不在当前范围（`.xlsx` 与 `.csv` 都未实现）：上传 `.xlsx` 并回填需要额外解析 ZIP/XML 与共享字符串（`sharedStrings.xml`）支持。
  电子表格房间的本地 `.xlsx` 导入见第 5 节。

## 5. 电子表格房间的导入 / 导出

### 5.1 房间与入口

- 大厅「新建房间或应用」的「电子表格」卡片创建独立房间类型（`kind='sheet'`，持久化在 `rooms.json` v3；旧 v1 记录缺少 `kind` 时按 `doc` 加载，旧 v1/v2 记录缺少 `unlisted` 时按公开在列表加载）。表格房间与文档房间共享 6 位短码、口令、观察者、邀请、P2P/服务器模式、离线缓存与 `<短码>.ydoc` 服务端落盘；进入后是单元格网格工作区，而不是 TipTap 富文本文档。
- 新建后自动带一个默认工作表 `Sheet1`（200 行 × 26 列）。支持多工作表切换/新建/重命名/删除、单元格编辑、行列增删和只读观察者；观察者只能查看与导出，不能编辑或导入。
- 数据模型与上限见 [decisions.md](./decisions.md) ADR-018：工作簿最多 20 个工作表，单表最多 2000 行 × 100 列，全工作簿非空单元格最多 20000 个，单个单元格文本最多 32767 字符（按 UTF-16 码元截断且不拆代理对）；工作表名称清洗非法字符并截断到 31 字符，重名自动加序号。
- 协作文档保存输入值、显式录入的公式和下拉规则。客户端根据当前工作表计算结果。旧文档中的等号文本和导入的文本仍保留为文本。

### 5.2 导入 Excel（.xlsx）

入口：电子表格房间右侧「导入 / 导出」面板（与文档编辑页位置一致）的「导入 Excel」（仅可编辑状态可用）。

- **格式与大小**：仅接受 `.xlsx`。旧版 `.xls`（OLE 二进制）与 `.xlsm` 宏工作簿不支持，界面会提示在 Excel/WPS 中另存为 `.xlsx` 后再导入。文件上限 5 MB。
- **ZIP 安全预检**：读取 ZIP 中央目录，拒绝非 ZIP/损坏/截断/多卷/ZIP64 文件、条目数 > 500、解压总量 > 20 MB，以及解压后 > 10 MB 且压缩比 > 100 的异常文件（防 zip bomb）。预检不解压；实际解析由浏览器端 `read-excel-file` 按需动态加载完成（依赖 `fflate` 处理 ZIP/解压，相关组件见 [third-party.md](./third-party.md)）。
- **读取内容**：只读取单元格的文本、数字、布尔与日期值（日期按 UTC 归一化为可读文本，如 `YYYY-MM-DD` 或 `YYYY-MM-DD HH:mm:ss`）；对象/函数等异常值转为安全文本或忽略。文本按单元格规则去除非法 XML 控制字符并截断到 32767 字符。**不执行公式与宏**；公式只保留导入时解析库返回的缓存结果值。在房间中手动输入的公式会独立重算。
- **写入策略**：当前工作簿没有非空单元格时，用导入的工作表整体替换（`replaceSheets`）；已有非空数据时，把导入的工作表追加到末尾（`appendSheets`），并与现有工作表及本批次去重。导入结果仍受 20 个工作表、单表 2000×100、全工作簿 20000 非空单元格限制，超限时报错且不写入。
- **本地处理**：整个导入在浏览器本地完成，文件不会上传到服务器，也不调用服务端接口；导入产生正常的协同编辑更新，进入历史并可撤销。

### 5.3 导出 Excel（.xlsx）

入口：电子表格房间右侧「导入 / 导出」面板（与文档编辑页位置一致）的「Excel (.xlsx)」（只读观察者也可用）。

- **数据与同步兼容路径**：读取当前工作簿全部工作表的二维值快照（裁剪到最后一个非空行/列），经 `Sheet/xlsxIo.ts` 的 `buildWorkbookXlsx()` 复用 `packages/shared/src/xlsx.ts` 的 `buildXlsx()` 同步生成 STORED `.xlsx`；该同步 API 保留给兼容调用方与测试。没有工作表时输出最小 `Sheet1`，空工作表也保留表名并输出最小工作表结构；工作表名称导出前再次清洗/去重。
- **异步本地导出（UI 实际调用）**：按钮调用 `buildWorkbookXlsxAsync(doc)`，采集与同步路径相同的工作表快照，并尝试用浏览器内置 `CompressionStream('deflate-raw')` 经共享 `streamXlsx()` / `streamZip()` 写入 DEFLATE（方法 8，data descriptor）条目，生成体积更小、可被 Excel/WPS/LibreOffice 与浏览器导入读取的 `.xlsx`。`createDeflateRawCompressionStream()` 负责把 `CompressionStream` 适配为共享流式压缩器；压缩流可注入（`compressStream` 选项）便于测试或非浏览器环境。
- **回退 STORED**：若运行时没有 `CompressionStream`、不支持 `deflate-raw`（构造抛错），或压缩流在初始化/中途抛错，异步路径会丢弃可能已产生的半截输出并回退到同步 STORED 构建（结果与 `buildWorkbookXlsx()` 逐字节一致）；也可用 `{ compressStream: null }` 或 `{ compress: false }` 显式走 STORED。
- **沿用共享生成器的约定**：首行加粗、行数大于 1 时冻结首行；按内容估算列宽。文本使用 `inlineStr`（转义 XML、去控制字符、32767 截断），数字写为原生数值单元格，布尔写为 `t="b"`，不写入 `<f>` 公式元素；因此像 `=1+2` 这样的文本不会被 Excel 当作公式执行（防公式注入）。压缩路径与 STORED 路径的 XML 内容一致，仅 ZIP 条目压缩方式与是否使用 data descriptor 不同。
- **交互式表格**：每张工作表传 `table: true`，同步 `buildXlsx()` 与异步 `streamXlsx()` 路径一致；共享层 `planWorkbookTables` 仅在行数 ≥2 且首行是非空、互不重复（大小写不敏感）的字符串表头时才生成 ListObject（自动 `Table1`… 唯一命名）、`xl/tables/tableN.xml`、关系/内容类型与 `<tableParts>`，并带 AutoFilter 和隔行条纹。空表、单行表、表头为空/混入非字符串/重复时自动跳过该表而不报错。电子表格房间没有列类型/枚举元数据，因此不输出 `dataValidations`。
- **UI 与下载**：导出处理器异步等待生成结果，用 ref 互斥防止重复点击/并发生成，生成期间按钮禁用并显示「正在生成…」；状态与错误沿用面板既有的 `ioNote` / `ioError`（`role="status"` / `role="alert"`）提示。文件名为 `buildFileName({ code: room, extension: 'xlsx' })`，即 `<短码>-<YYYYMMDD>.xlsx`（若已有标题上下文会前置标题）；导出的 `Uint8Array` 直接封装为 `Blob` 交给隐藏 `<a download>` 下载，只读快照，不修改文档、不产生协同更新，整个导出在浏览器本地完成、不经过服务端。
- **不导出的内容**：公式（只导出当前显示值）、单元格样式/合并/批注、图表、透视表、条件格式等。房间内设置的下拉列表会写入数据验证区域。合法数据表由交互式表格自带 AutoFilter。

### 5.4 边界与未做

- **房间公式**支持同表引用、四则运算与常用聚合函数。Excel 导入和导出仅交换公式结果，详见[公式与下拉验证](./sheet-calculation.md)。
- **不支持旧格式与宏**：不解析 `.xls` OLE 二进制格式，不导入 `.xlsm` 或执行任何宏/脚本；不接受加密或损坏的 OOXML 包。
- **不是完整 Excel 往返**：不支持单元格格式、合并单元格、多色样式、图表、透视表、条件格式、复杂自定义筛选、导入原表验证规则、批注、图片等；合法表头的数据表有交互式表格与 AutoFilter；日期在导入后为可读文本，不是 Excel 日期序列号。
- **规模与内存**：浏览器本地异步导出经共享 `streamXlsx()` 按块产出压缩字节，但仍会在内存中把各块拼成完整 `.xlsx` 字节并封装为 `Blob` 供隐藏 `<a download>` 下载（尚未实现流式写盘、File System Access 直写或流式下载）；`CompressionStream` 不可用/失败时回退为一次性构造 STORED ZIP。服务端与 MCP 导出的选课/收集表工作簿默认 DEFLATE，体积更小；表格房间仍受 20 表 / 2000×100 / 20000 非空单元格等上限约束，不适合百万行级数据处理。
- **协同语义**：同一单元格并发写入由 Yjs 收敛为单个值（不是逐字符合并）；插入/删除列需要按行平移列键，属 O(行数) 的局部写入。

## 6. 安全与资源边界汇总（电子表格）

| 项 | 限制 / 处理 |
| --- | --- |
| 导入文件类型 | 仅 `.xlsx`；`.xls` / `.xlsm` 明确拒绝并提示另存为 `.xlsx` |
| 导入文件大小 | ≤ 5 MB |
| ZIP 预检 | 条目 ≤ 500；解压总量 ≤ 20 MB；大文件高压缩比（>10 MB 且 >100 倍）拒绝；拒绝多卷/截断/ZIP64 |
| 单元格来源 | 仅文本、数字、布尔、日期；不执行公式/宏，不发起网络请求 |
| 工作簿上限 | 20 个工作表；每表 2000 行 × 100 列；非空单元格 20000；单格文本 32767 字符 |
| 导出安全 | 电子表格房间本地导出：文本按 `inlineStr` 写入，不生成公式单元格；数字/布尔为原生数值；日期按可读文本保存（不使用日期序列号/`numFmt`）；观察者可导出但不可导入。服务端选课/收集表导出另支持日期/数字语义单元格（`numFmtId` 14/22/1/2，见第 2-4 节），无效时间回退文本 |
| 传输 | 导入文件只留在浏览器本地，不上传服务器；导出由浏览器直接下载 |
