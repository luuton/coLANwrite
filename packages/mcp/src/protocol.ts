import { redactText, redactUnknown, type McpConfig } from './config.ts'
import { McpRpcError } from './errors.ts'
import { getPrompt, listPrompts } from './prompts.ts'
import { listResources, listResourceTemplates, readResource } from './resources.ts'
import { callTool, listTools } from './tools.ts'
import type { ToolContext } from './tools.ts'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function textResult(result: unknown, isError = false): Record<string, unknown> {
  let text: string
  try { text = JSON.stringify(result, null, 2) ?? String(result) } catch { text = String(result) }
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  }
}

function rpcError(id: unknown, code: number, message: string): Record<string, unknown> {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

export interface McpMessageOptions {
  /** 输出 JSON-RPC 通知（如 notifications/progress）；缺省时不发送进度 */
  emit?: (message: Record<string, unknown>) => void
}

function readProgressToken(params: Record<string, unknown>): string | number | null {
  const meta = params['_meta']
  if (!isRecord(meta)) return null
  const token = meta['progressToken']
  if (typeof token === 'string') return token.length > 0 && token.length <= 256 ? token : null
  if (typeof token === 'number') return Number.isFinite(token) ? token : null
  return null
}

/**
 * 处理单条 MCP JSON-RPC 2.0 消息（stdio 传输，一行一条 JSON）。
 * 通知（无 id 或 notifications/*）返回 null，不写 stdout。
 */
export async function handleMcpMessage(
  message: unknown,
  config: McpConfig,
  options: McpMessageOptions = {},
): Promise<Record<string, unknown> | null> {
  if (!isRecord(message)) {
    return rpcError(null, -32600, 'Invalid Request')
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
  const id = hasId ? message['id'] : null
  if (message['jsonrpc'] !== '2.0' || typeof message['method'] !== 'string') {
    if (!hasId) return null
    return rpcError(id, -32600, 'Invalid Request')
  }
  const method = message['method'] as string
  const params = isRecord(message['params']) ? message['params'] as Record<string, unknown> : {}
  // JSON-RPC 通知没有 id；MCP 的 notifications/* 一律静默处理，不返回响应
  if (!hasId || method.startsWith('notifications/')) return null

  const ok = (result: unknown): Record<string, unknown> => ({ jsonrpc: '2.0', id, result })

  if (method === 'initialize') {
    const supportedVersions = ['2024-11-05', '2025-03-26', '2025-06-18']
    const requested = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '2025-06-18'
    const protocolVersion = supportedVersions.includes(requested) ? requested : '2025-06-18'
    return ok({
      protocolVersion,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
      serverInfo: { name: 'colanwrite-mcp', version: '0.5.0' },
      instructions: '本地 coLANwrite MCP：管理房间、收集表、选课系统与 Excel 导出。使用前设置 COLANWRITE_URL；需要管理员操作时设置 COLANWRITE_ADMIN_TOKEN；资源创建者操作可传 ownerToken 或在 COLANWRITE_OWNER_TOKENS 配置。可用 owned_resources 查看已配置凭证的资源，用 resources/read 读取无凭证说明与公开摘要，用 prompts/list 获取常用工作流模板。',
    })
  }
  if (method === 'ping') return ok({})
  if (method === 'tools/list') return ok({ tools: listTools() })
  if (method === 'tools/call') {
    const name = params['name']
    if (typeof name !== 'string' || name.length === 0) {
      return rpcError(id, -32602, 'tools/call 缺少工具名 name')
    }
    const progressToken = readProgressToken(params)
    const emit = options.emit
    let lastProgress = -Infinity
    const progress = progressToken !== null && emit
      ? (value: number, total?: number, messageText?: string): void => {
          if (!Number.isFinite(value) || value < 0 || value < lastProgress) return
          lastProgress = value
          const payload: Record<string, unknown> = { progressToken, progress: value }
          if (typeof total === 'number' && Number.isFinite(total) && total >= 0) payload['total'] = total
          if (typeof messageText === 'string' && messageText.trim().length > 0) {
            payload['message'] = redactText(messageText.trim().slice(0, 200), config)
          }
          try {
            emit({ jsonrpc: '2.0', method: 'notifications/progress', params: payload })
          } catch { /* 进度通知失败不影响工具执行 */ }
        }
      : undefined
    const ctx: ToolContext = progress ? { config, progress } : { config }
    try {
      const result = await callTool(name, params['arguments'] ?? {}, ctx)
      return ok(textResult(redactUnknown(result, config)))
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error)
      return ok(textResult(redactText(messageText, config), true))
    }
  }
  if (method === 'resources/list') {
    return ok(redactUnknown(listResources(), config))
  }
  if (method === 'resources/templates/list') {
    return ok(redactUnknown(listResourceTemplates(), config))
  }
  if (method === 'resources/read') {
    const uri = params['uri']
    if (typeof uri !== 'string' || uri.trim().length === 0) {
      return rpcError(id, -32602, 'resources/read 缺少资源 URI uri')
    }
    try {
      const result = await readResource(uri, config)
      return ok(redactUnknown(result, config))
    } catch (error) {
      if (error instanceof McpRpcError) {
        return rpcError(id, error.code, redactText(error.message, config))
      }
      return rpcError(id, -32603, redactText(error instanceof Error ? error.message : String(error), config))
    }
  }
  if (method === 'prompts/list') {
    return ok(redactUnknown(listPrompts(), config))
  }
  if (method === 'prompts/get') {
    const name = params['name']
    if (typeof name !== 'string' || name.length === 0) {
      return rpcError(id, -32602, 'prompts/get 缺少提示词名称 name')
    }
    try {
      const result = getPrompt(name, params['arguments'])
      return ok(redactUnknown(result, config))
    } catch (error) {
      if (error instanceof McpRpcError) {
        return rpcError(id, error.code, redactText(error.message, config))
      }
      return rpcError(id, -32603, redactText(error instanceof Error ? error.message : String(error), config))
    }
  }
  return rpcError(id, -32601, `Method not found: ${method}`)
}
