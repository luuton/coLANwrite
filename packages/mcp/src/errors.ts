/** JSON-RPC / MCP 协议层错误（用于 resources/prompts 等直接返回 error 对象的方法）。 */
export class McpRpcError extends Error {
  readonly code: number
  constructor(code: number, message: string) {
    super(message)
    this.name = 'McpRpcError'
    this.code = code
  }
}
