# Excel（.xlsx）导出实现说明

收集表与选课结果导出的是真正的 Excel 工作簿（Office Open XML，`.xlsx`），不是把 CSV 改扩展名。
Excel、WPS、LibreOffice 都能直接打开；数字列使用原生数值单元格，含多工作表、加粗表头、冻结首行与列宽。
实现全部位于仓库内，**零第三方依赖**，也没有运行时联网。

## 1. 为什么是 ZIP + OOXML

`.xlsx` 本质上是一个 ZIP 容器，内部是固定路径的 XML 文件。项目没有引入 SheetJS/ExcelJS 等库，而是：

- `packages/shared/src/xlsx.ts`：
  - `buildStoredZip()`：手写 ZIP 的本地文件头、中央目录与 EOCD，使用 **STORED（方法 0，不压缩）**；
    固定 DOS 时间戳（1980-01-01），相同输入生成确定性字节，同时写入正确 CRC32。
  - `buildXlsx(sheets)`：生成 OOXML 包，包含：
    - `[Content_Types].xml`
    - `_rels/.rels`
    - `xl/workbook.xml`、`xl/_rels/workbook.xml.rels`
    - `xl/styles.xml`（首行表头加粗样式 1）
    - `xl/worksheets/sheetN.xml`
  - 字符串用 `t="inlineStr"` 写入（XML 转义、去除非法控制字符、超长截断到 32767 字符），
    数字与布尔值使用原生 `<v>`（布尔带 `t="b"`），`null/undefined` 省略单元格。
  - 工作表校验：最多 255 个、至少 1 个；名称不超过 31 字符，不能含 `\ / : * ? [ ]`、不能首尾 `'`、不能大小写不敏感重名。
  - 美观设置：每个表首行加粗；行数大于 1 时冻结首行 `ySplit="1"`；按内容估算列宽（中文按 2 宽，上限 60；显式宽度上限 120）。
  - `sanitizeXlsxFilename()`：清理文件名非法字符、压缩空白、截断并确保 `.xlsx` 后缀。
- 说明：**不压缩**换来实现简单、无需 Node `zlib` 与第三方库，代价是文件体积比 DEFLATE 压缩的 xlsx 更大；
  对收集表/选课结果这种中小型数据交换足够，若未来导出数万行可再加 ZIP DEFLATE 或流式写入。

## 2. 工作簿内容

服务端组装在 `packages/server/src/excel-export.ts`：

### 选课结果 `buildEnrollWorkbook`

入口：`GET /api/enroll/systems/:id/export.xlsx`（创建者 Bearer），前端「导出 Excel」与 MCP `enroll_export_excel` 调用同一接口。

| 工作表 | 列 |
| --- | --- |
| `系统信息` | 项目/内容：标题、短码、生命周期状态、创建/定时/开始/关闭时间、学生标识正则规则、提示、导出时间 |
| `课程汇总` | 课程ID、课程标题、容量、已选人数、剩余名额、状态版本、更新时间 |
| `选课名单` | 课程ID、课程标题、座位、学生标识、名额版本（按课程名单顺序） |

文件名：服务端 `选课结果-<短码>.xlsx`（ASCII 回退 `enroll-<短码>.xlsx`）；浏览器端另按统一下载命名规则生成
`<系统标题>-<短码>-<YYYYMMDD>.xlsx`。数据来自 `EnrollService.adminSnapshot()`，只允许创建者访问，导出会记录审计事件 `enroll-exported`。

### 收集表结果 `buildCollectWorkbook`

入口：`GET /api/forms/:id/export.xlsx`（创建者 Bearer），前端「导出 Excel」与 MCP `collect_export_excel` 调用同一接口。

| 工作表 | 说明 |
| --- | --- |
| `填写数据` | 序号、响应ID、提交时间、填写人，以及按表单顺序的全部列标题；仅包含未被墓碑删除的行，按统一排序输出 |
| `统计汇总` | 列ID、列标题、类型、非空填写数、数字个数、合计、平均、最小值、最大值、时间范围 |
| `选项统计` | 列ID、列标题、选项、计数（展开 select 列的每个选项） |

- 数据由 `CollectService.exportData()` 一次扫描所有开放分片得到，同时复用同一次扫描生成统计，避免 summary 与导出不一致或重复读盘。
- 数字列导出为原生数值单元格（`collectCellForExport`），文本列含数字仍是文本；select/time 为字符串；空值省略单元格。
- 墓碑行（`_deleted=true`）不会出现在导出中，与汇总口径一致。
- 文件名：服务端 `收集表-<短码>-<标题>.xlsx`（ASCII 回退 `collect-<短码>.xlsx`）；导出记录审计事件 `collect-exported`。

## 3. HTTP 响应与下载

`feature-api.ts` 的 `sendWorkbook()` 统一设置：

- `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`
- `Content-Length`
- `Content-Disposition: attachment; filename="<ascii 文件名>"; filename*=UTF-8''<RFC 5987 编码文件名>`
- `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`
- `Access-Control-Allow-Origin: *`、`Access-Control-Expose-Headers: Content-Disposition`

浏览器端 `packages/client/src/api/{enroll,forms}.ts` 用 `fetch` 取回 Blob，经 `ui/export/download.ts` 的 `downloadBlob()` 以隐藏 `<a download>` 触发下载并延迟回收 object URL。
MCP 工具则把二进制直接写入 `COLANWRITE_EXPORT_DIR` 或 `savePath`，只返回路径和字节数。

## 4. 边界与安全

- 每个工作簿一次性在内存中构造并发送；当前导出不是流式，超大数据集（几十万行）会占用与文件同量级甚至数倍的内存。收集表按每片 3000/500 行分片，适合在单实例中做中规模导出。
- 所有文本都按 inline string 写入而非公式，避免以 `=`、`+`、`@` 开头的内容被 Excel 当公式执行；工作表名与文件名由服务端清洗/固定，不采用用户输入的 sheet 名。
- 字符串最长保留 32767 字符（Excel 单元格上限），非法 XML 控制字符被移除。
- 导出接口要求创建者 Bearer；未授权 401、凭证错误 403、不存在 404；不会返回其它系统/表格的名单。
- 当前只导出 `.xlsx` 数据工作簿，不包含 Excel 交互式「表格对象」（ListObject）、筛选器、数据验证下拉、图表或透视表；如果要把下拉选项/筛选做成 Excel 原生交互表格，需要额外生成 `xl/tables/tableN.xml` 与关系/内容类型条目（当前未实现）。
- 日期时间在导出中是可读字符串（ISO/本地时间文本），不是 Excel 日期序列号；所以显示稳定但排序按文本规则。如未来需要按日期排序可转换为 Excel 日期数值并设置 number format。
- 导入/预览不在本轮范围：上传 `.xlsx` 并回填收集表需要额外解析 ZIP/XML 与共享字符串（`sharedStrings.xml`）支持。
