import type { McpConfig } from './config.ts'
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

/**
 * 处理单条 MCP JSON-RPC 2.0 消息（stdio 传输，一行一条 JSON）。
 * 通知（无 id 或 notifications/*）返回 null，不写 stdout。
 */
export async function handleMcpMessage(message: unknown, config: McpConfig): Promise<Record<string, unknown> | null> {
  if (!isRecord(message)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id')
  const id = hasId ? message['id'] : null
  if (message['jsonrpc'] !== '2.0' || typeof message['method'] !== 'string') {
    if (!hasId) return null
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } }
  }
  const method = message['method'] as string
  const params = isRecord(message['params']) ? message['params'] as Record<string, unknown> : {}
  if (!hasId || method.startsWith('notifications/')) return null

  const ok = (result: unknown): Record<string, unknown> => ({ jsonrpc: '2.0', id, result })

  if (method === 'initialize') {
    const supportedVersions = ['2024-11-05', '2025-03-26', '2025-06-18']
    const requested = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '2025-06-18'
    const protocolVersion = supportedVersions.includes(requested) ? requested : '2025-06-18'
    return ok({
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'colanwrite-mcp', version: '0.3.0' },
      instructions: '本地 coLANwrite MCP：管理房间、收集表、选课系统与 Excel 导出。使用前设置 COLANWRITE_URL；需要管理员操作时设置 COLANWRITE_ADMIN_TOKEN；资源创建者操作可传 ownerToken 或在 COLANWRITE_OWNER_TOKENS 配置。',
    })
  }
  if (method === 'ping') return ok({})
  if (method === 'tools/list') return ok({ tools: listTools() })
  if (method === 'tools/call') {
    const name = params['name']
    if (typeof name !== 'string' || name.length === 0) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call 缺少工具名 name' } }
    }
    const ctx: ToolContext = { config }
    try {
      const result = await callTool(name, params['arguments'] ?? {}, ctx)
      return ok(textResult(result))
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error)
      return ok(textResult(messageText, true))
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
}
