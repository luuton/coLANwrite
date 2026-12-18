import { normalizeShortCode } from '@colanwrite/shared/protocol'
import { redactText, type McpConfig } from './config.ts'
import { McpRpcError } from './errors.ts'
import { McpHttpError, requestJson } from './http.ts'
import { listTools } from './tools.ts'

export interface McpResourceDefinition {
  uri: string
  name: string
  description: string
  mimeType: string
}

export interface McpResourceTemplate {
  uriTemplate: string
  name: string
  description: string
  mimeType: string
}

export const RESOURCE_DEFINITIONS: McpResourceDefinition[] = [
  {
    uri: 'colanwrite://server/info',
    name: '服务信息与健康状态',
    description: '读取 /api/info 与 /api/health 的公开服务声明和健康状态（无需凭证；不含令牌、房间或名单）。',
    mimeType: 'application/json',
  },
  {
    uri: 'colanwrite://config/summary',
    name: 'MCP 非敏感配置摘要',
    description: '展示 base URL、超时、TLS 开关与凭证是否已配置等非敏感摘要；不包含令牌值或短码映射键。',
    mimeType: 'application/json',
  },
  {
    uri: 'colanwrite://help/tools',
    name: '工具清单与参数说明',
    description: '列出本地 MCP 工具名称、描述、输入 Schema 以及可用资源/提示词名称。',
    mimeType: 'application/json',
  },
  {
    uri: 'colanwrite://help/workflows',
    name: '常用工作流说明',
    description: '收集表、选课、Excel 导出与管理员清理的推荐调用顺序和安全边界。',
    mimeType: 'text/markdown',
  },
]

export const RESOURCE_TEMPLATES: McpResourceTemplate[] = [
  {
    uriTemplate: 'colanwrite://resource/{code}',
    name: '按短码读取公开摘要',
    description: '通过公开 GET /api/join/:code 解析短码，只返回 kind/code/title 等公开字段（等同于 join_resolve，不含凭证、名单或私有内容）。',
    mimeType: 'application/json',
  },
]

const HELP_WORKFLOWS = `# coLANwrite 本地 MCP 工作流

本服务只提供本机 stdio，不开放网络端口，也不包含远程 Streamable HTTP 传输。

## 1. 发现可管理资源
1. 调用 \`server_info\` 确认 coLANwrite 服务在线。
2. 调用 \`owned_resources\` 列出已配置在 \`COLANWRITE_OWNER_TOKENS\` / 映射文件中的资源短码、标题与状态。
   该工具只返回 \`hasCredential: true\` 与公开状态，绝不返回任何令牌值；单条资源不可达时标记 \`available: false\`。
3. 只有管理员任务才使用 \`admin_overview\`（需要环境变量 \`COLANWRITE_ADMIN_TOKEN\`）。

## 2. 收集表
\`collect_create\` → 保存一次性 ownerToken 到本机映射 → \`collect_public_get\` 获取表头 →
\`collect_submit\` 提交记录 → \`collect_summary\` / \`collect_shards\` 查看汇总与分片 →
\`collect_export_excel\` 导出 .xlsx（可选 \`includeSummary: true\` 只返回脱敏计数；也可传 \`format: "csv"\` 导出单表扁平 CSV）。

## 3. 选课系统
\`enroll_create\` → \`enroll_configure_student_id\` → 课程 CRUD →
\`enroll_schedule_start\` / \`enroll_schedule_close\` / \`enroll_start\` / \`enroll_close\` →
学生端 \`enroll_identify\` + \`enroll_enroll\` / \`enroll_drop\`（重试复用同一 nonce）→
\`enroll_export_excel\`（可选 \`includeSummary: true\` 只返回课程/已选计数，不含名单或学号；也可传 \`format: "csv"\` 导出单表扁平名单 CSV）。

## 4. Excel 导出
默认结果保持 \`{ savedPath, filename, bytes }\`。\`includeSummary: true\` 时额外返回 \`summary\`：
- 收集表：总行数、填写人数、分片数、列数与各列填充计数；
- 选课系统：课程数、总容量、已选人数与逐课程计数。
不会返回学生名单、学号、文件 base64 或完整文件内容。

## 5. 安全边界
- 管理令牌只能来自 \`COLANWRITE_ADMIN_TOKEN\` 环境变量，不能通过工具参数传入。
- 创建者凭证按 \`ownerToken\` 参数 → \`<kind>:<短码>\` → 裸短码的优先级解析。
- 工具结果与错误信息会屏蔽已配置的令牌值；资源与提示词不包含任何凭证或学生名单。
- 含令牌的配置请复制 \`.mcp.example.json\` 为 \`.mcp.json\`（已被 \`.gitignore\` 忽略）后填写，切勿提交密钥。
`

function contentItem(uri: string, mimeType: string, payload: unknown): { uri: string; mimeType: string; text: string } {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  return { uri, mimeType, text }
}

async function readServerInfo(uri: string, config: McpConfig): Promise<{ contents: Array<Record<string, unknown>> }> {
  const errors: string[] = []
  let info: unknown = null
  let health: unknown = null
  try {
    info = await requestJson(config, 'GET', '/api/info')
  } catch (error) {
    errors.push(redactText(error instanceof Error ? error.message : String(error), config))
  }
  try {
    health = await requestJson(config, 'GET', '/api/health')
  } catch (error) {
    errors.push(redactText(error instanceof Error ? error.message : String(error), config))
  }
  const payload = errors.length === 0
    ? { available: true, info, health }
    : { available: false, error: errors.join('；'), info, health }
  return { contents: [contentItem(uri, 'application/json', payload)] }
}

async function readPublicResource(
  uri: string,
  rawCode: string,
  config: McpConfig,
): Promise<{ contents: Array<Record<string, unknown>> }> {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawCode)
  } catch {
    throw new McpRpcError(-32602, '资源 URI 中的短码编码不合法')
  }
  const code = normalizeShortCode(decoded)
  if (!code) throw new McpRpcError(-32602, '短码格式不合法（应为 6 位字母数字）')
  try {
    const data = await requestJson<Record<string, unknown>>(config, 'GET', `/api/join/${encodeURIComponent(code)}`)
    const record = data && typeof data === 'object' ? data : {}
    const kind = typeof record['kind'] === 'string' ? record['kind'] : null
    const safe: Record<string, unknown> = {
      kind,
      code: typeof record['code'] === 'string' ? record['code'] : code,
      title: typeof record['title'] === 'string' ? record['title'] : null,
    }
    if (kind === 'room') {
      if (typeof record['roomKind'] === 'string') safe['roomKind'] = record['roomKind']
      safe['hasPassword'] = record['hasPassword'] === true
      safe['closed'] = record['closed'] === true
    }
    return { contents: [contentItem(uri, 'application/json', safe)] }
  } catch (error) {
    if (error instanceof McpHttpError) {
      if (error.status === 404) throw new McpRpcError(-32002, `未找到短码 ${code} 对应的公开资源`)
      if (error.status === 400) throw new McpRpcError(-32602, redactText(error.message, config))
      throw new McpRpcError(-32603, redactText(`读取公开资源失败：${error.message}`, config))
    }
    throw new McpRpcError(-32603, redactText(error instanceof Error ? error.message : String(error), config))
  }
}

export function listResources(): { resources: McpResourceDefinition[] } {
  return { resources: RESOURCE_DEFINITIONS.map((item) => ({ ...item })) }
}

export function listResourceTemplates(): { resourceTemplates: McpResourceTemplate[] } {
  return { resourceTemplates: RESOURCE_TEMPLATES.map((item) => ({ ...item })) }
}

export async function readResource(
  rawUri: string,
  config: McpConfig,
): Promise<{ contents: Array<Record<string, unknown>> }> {
  const uri = rawUri.trim()
  if (uri === 'colanwrite://server/info') return readServerInfo(uri, config)
  if (uri === 'colanwrite://config/summary') {
    return {
      contents: [contentItem(uri, 'application/json', {
        baseUrl: config.baseUrl,
        timeoutMs: config.timeoutMs,
        tlsInsecure: config.tlsInsecure,
        caFileConfigured: config.caFile !== null,
        adminTokenConfigured: config.adminToken !== null,
        ownerTokenEntries: Object.keys(config.ownerTokens).length,
      })],
    }
  }
  if (uri === 'colanwrite://help/tools') {
    return {
      contents: [contentItem(uri, 'application/json', {
        tools: listTools(),
        resources: RESOURCE_DEFINITIONS.map((item) => ({ uri: item.uri, name: item.name, mimeType: item.mimeType })),
        resourceTemplates: RESOURCE_TEMPLATES,
      })],
    }
  }
  if (uri === 'colanwrite://help/workflows') {
    return { contents: [contentItem(uri, 'text/markdown', HELP_WORKFLOWS)] }
  }
  const resourceMatch = /^colanwrite:\/\/resource\/([^/?#]+)$/i.exec(uri)
  if (resourceMatch?.[1]) return readPublicResource(uri, resourceMatch[1], config)
  throw new McpRpcError(-32002, `未找到资源：${rawUri}`)
}
