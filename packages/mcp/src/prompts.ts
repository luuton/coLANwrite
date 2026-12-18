import { normalizeShortCode } from '@colanwrite/shared/protocol'
import { McpRpcError } from './errors.ts'

export interface McpPromptArgument {
  name: string
  description: string
  required?: boolean
}

export interface McpPromptDefinition {
  name: string
  description: string
  arguments: McpPromptArgument[]
}

interface PromptMessage {
  role: 'user'
  content: { type: 'text'; text: string }
}

const PROMPT_DEFINITIONS: McpPromptDefinition[] = [
  {
    name: 'collect_workflow',
    description: '创建并管理收集表：创建、查看定义/分片/汇总、提交记录与导出 Excel。',
    arguments: [
      { name: 'code', description: '可选：已有收集表的 6 位短码；留空表示新建收集表' },
      { name: 'title', description: '可选：新建收集表或任务说明中使用的标题（最多 80 字符）' },
    ],
  },
  {
    name: 'enroll_workflow',
    description: '配置并运营选课系统：创建、学生标识规则、课程容量、定时/开始/关闭、识别与选课。',
    arguments: [
      { name: 'code', description: '可选：已有选课系统的 6 位短码；留空表示新建选课系统' },
      { name: 'title', description: '可选：选课系统标题（最多 80 字符）' },
    ],
  },
  {
    name: 'export_excel_workflow',
    description: '导出收集表或选课结果 .xlsx（或可选 format:"csv" 单表扁平 CSV），并可选择附带脱敏摘要预览（不含名单或文件内容）。',
    arguments: [
      { name: 'kind', description: '可选：collect 或 enroll；省略则按短码自动判断' },
      { name: 'code', description: '可选：目标资源短码' },
      { name: 'savePath', description: '可选：本机保存路径或目录（最多 240 字符）' },
    ],
  },
  {
    name: 'admin_cleanup_workflow',
    description: '管理员核查并清理房间/收集表/选课系统（高风险、不可恢复操作前的确认流程）。',
    arguments: [
      { name: 'code', description: '可选：待清理资源的 6 位短码' },
    ],
  },
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

const CONTROL_CHARS = new RegExp(
  '[' +
    String.fromCharCode(0) + '-' + String.fromCharCode(31) +
    String.fromCharCode(127) +
    String.fromCharCode(0x2028) +
    String.fromCharCode(0x2029) +
    ']+',
  'g',
)

/** 去除控制字符/换行并限制长度，避免参数破坏提示词结构或塞入超长文本。 */
function sanitizeTextArg(value: unknown, name: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new McpRpcError(-32602, `提示词参数 ${name} 必须是文本`)
  }
  const cleaned = value
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length === 0) return undefined
  return cleaned.slice(0, maxLength)
}

function readCodeArg(args: Record<string, unknown>, name = 'code'): string | undefined {
  const raw = sanitizeTextArg(args[name], name, 32)
  if (raw === undefined) return undefined
  const code = normalizeShortCode(raw)
  if (!code) throw new McpRpcError(-32602, `提示词参数 ${name} 必须是 6 位合法短码`)
  return code
}

function readKindArg(args: Record<string, unknown>, name = 'kind'): 'collect' | 'enroll' | undefined {
  const raw = sanitizeTextArg(args[name], name, 20)
  if (raw === undefined) return undefined
  const lower = raw.toLowerCase()
  if (lower !== 'collect' && lower !== 'enroll') {
    throw new McpRpcError(-32602, `提示词参数 ${name} 必须是 collect 或 enroll`)
  }
  return lower
}

function quoteArg(value: string): string {
  return `「${value.replace(/[`]/g, "'")}」`
}

export function listPrompts(): { prompts: McpPromptDefinition[] } {
  return { prompts: PROMPT_DEFINITIONS.map((item) => ({ ...item, arguments: item.arguments.map((arg) => ({ ...arg })) })) }
}

export function getPrompt(name: string, rawArgs: unknown): { description: string; messages: PromptMessage[] } {
  const definition = PROMPT_DEFINITIONS.find((item) => item.name === name)
  if (!definition) throw new McpRpcError(-32602, `未知提示词：${name}`)
  let args: Record<string, unknown> = {}
  if (rawArgs !== undefined && rawArgs !== null) {
    if (!isRecord(rawArgs)) throw new McpRpcError(-32602, '提示词参数 arguments 必须是对象')
    args = rawArgs
  }
  const code = readCodeArg(args)
  let text: string
  switch (definition.name) {
    case 'collect_workflow': {
      const title = sanitizeTextArg(args['title'], 'title', 80)
      text = [
        `请协助管理 coLANwrite 收集表。${code ? `目标短码：${quoteArg(code)}。` : '如果尚未创建，请先调用 collect_create 新建收集表。'}`,
        title ? `标题：${quoteArg(title)}。` : '',
        '推荐流程：',
        '1. 先调用 server_info 确认服务可用；可用 owned_resources 查看已配置凭证的收集表（只返回短码/标题/状态，不返回令牌）。',
        '2. 新建时调用 collect_create，并提醒用户妥善保存一次性 ownerToken；后续凭证由环境变量或本机映射文件提供。',
        '3. 查看完整定义、分片清单与统计汇总分别用 collect_get、collect_shards、collect_summary。',
        '4. 提交记录前先用 collect_public_get 获取最小表头，再用 collect_submit 提交（answers 键为 c1、c2…）。',
        '5. 导出 Excel 用 collect_export_excel；需要预览时传 includeSummary:true，只返回脱敏计数，不返回名单或文件内容。',
        '安全边界：不要把 ownerToken 或管理令牌写入对话、日志或仓库；创建者凭证只用于对应资源。',
      ].filter(Boolean).join('\n')
      break
    }
    case 'enroll_workflow': {
      const title = sanitizeTextArg(args['title'], 'title', 80)
      text = [
        `请协助配置 coLANwrite 选课系统。${code ? `目标短码：${quoteArg(code)}。` : '如果尚未创建，请先调用 enroll_create 新建（默认未开始）。'}`,
        title ? `标题：${quoteArg(title)}。` : '',
        '推荐流程：',
        '1. 调用 owned_resources 或 join_resolve 确认选课系统短码与当前阶段；owned_resources 不会返回令牌。',
        '2. 用 enroll_configure_student_id 配置学生标识正则与提示（整串匹配、安全子集，避免危险嵌套量词）。',
        '3. 用 enroll_add_course / enroll_update_course / enroll_remove_course 维护课程与容量。',
        '4. 生命周期：enroll_schedule_start 设置/取消定时开始，enroll_schedule_close 设置/取消定时自动结束（closeAt），enroll_start 立即开始，enroll_close 结束；结束后学生仍可查看个人结果。',
        '5. 学生端先 enroll_identify 换取短期 identityToken，再用 enroll_enroll / enroll_drop；重试必须复用同一 nonce。',
        '6. 创建者导出选课结果用 enroll_export_excel；可传 includeSummary:true 获取课程与已选人数计数，不返回名单/学号。',
        '安全边界：enroll_admin_get 与导出均含敏感名单，只允许创建者调用；不要泄露 ownerToken、identityToken 或学生身份信息。删除系统（enroll_delete）前必须确认。',
      ].filter(Boolean).join('\n')
      break
    }
    case 'export_excel_workflow': {
      const kind = readKindArg(args)
      const savePath = sanitizeTextArg(args['savePath'], 'savePath', 240)
      const target = kind ?? 'collect 或 enroll'
      text = [
        `请协助导出 coLANwrite 的导出文件（默认 .xlsx；如用户要求轻量扁平表，可用 format:"csv"）。资源类型：${target}。${code ? `目标短码：${quoteArg(code)}。` : ''}`,
        savePath ? `期望保存位置：${quoteArg(savePath)}。` : '',
        '推荐流程：',
        '1. 用 owned_resources 确认可管理资源与短码；如短码未知，可结合 join_resolve 或让用户提供短码。',
        '2. 收集表调用 collect_export_excel；选课系统调用 enroll_export_excel；凭证会按短码从环境变量映射或显式 ownerToken 解析。默认 format=xlsx；如确需 CSV，显式传 format:"csv"（CSV 是单表扁平文本，不冒充 .xlsx）。',
        '3. 如需确认行数/列数/课程数/已选人数，传 includeSummary:true；摘要只包含脱敏计数，不包含学生名单或 base64 文件内容。',
        '4. 默认结果只返回 savedPath、filename、bytes（以及可选 summary）；不要把导出文件内容读入对话。',
        '5. 未指定 savePath 时写入 COLANWRITE_EXPORT_DIR；覆盖导出目录之外的已有文件会被拒绝。',
      ].filter(Boolean).join('\n')
      break
    }
    case 'admin_cleanup_workflow': {
      text = [
        `请作为管理员核查并清理 coLANwrite 资源。${code ? `目标短码：${quoteArg(code)}。` : '如未指定短码，先列出待确认资源。'}`,
        '推荐流程：',
        '1. 先调用 admin_overview 查看房间、收集表与选课系统摘要及运行时统计（需要环境变量 COLANWRITE_ADMIN_TOKEN）。',
        '2. 文档房间先 admin_close_room 再 admin_delete_room；收集表与选课系统用 admin_delete_collect / admin_delete_enroll（不可恢复）。',
        '3. 删除前确认用户已备份或导出必要数据；删除后短码可被重新分配。',
        '安全边界：管理令牌只能来自环境变量，绝不能通过工具参数传入，也不要写入对话或仓库；管理员工具与创建者工具权限严格分离。',
      ].join('\n')
      break
    }
    default:
      throw new McpRpcError(-32602, `未知提示词：${name}`)
  }
  return {
    description: definition.description,
    messages: [{ role: 'user', content: { type: 'text', text } }],
  }
}
