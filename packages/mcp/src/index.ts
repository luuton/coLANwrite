import { createInterface } from 'node:readline'
import { loadConfig } from './config.ts'
import { handleMcpMessage } from './protocol.ts'
import { listTools } from './tools.ts'

let config: ReturnType<typeof loadConfig>
try {
  config = loadConfig(process.env)
} catch (error) {
  console.error(`[colanwrite-mcp] 配置错误：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

function writeMessage(payload: unknown): void {
  try {
    process.stdout.write(JSON.stringify(payload) + '\n')
  } catch {
    process.exit(0)
  }
}

process.stdout.on('error', () => process.exit(0))
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
let chain: Promise<void> = Promise.resolve()

rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  chain = chain.then(async () => {
    let message: unknown
    try {
      message = JSON.parse(trimmed)
    } catch {
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    try {
      const response = await handleMcpMessage(message, config, { emit: writeMessage })
      if (response) writeMessage(response)
    } catch (error) {
      console.error(`[colanwrite-mcp] 内部错误：${error instanceof Error ? error.stack ?? error.message : String(error)}`)
      const id = message && typeof message === 'object' && 'id' in message ? (message as { id?: unknown }).id ?? null : null
      writeMessage({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Internal error' } })
    }
  }).catch((error) => {
    console.error(`[colanwrite-mcp] 队列错误：${error instanceof Error ? error.message : String(error)}`)
  })
})

rl.on('close', () => {
  void chain.finally(() => { process.exit(0) })
})

if (process.env['COLANWRITE_MCP_DEBUG'] === '1') {
  console.error(`[colanwrite-mcp] base=${config.baseUrl} tools=${listTools().length} exportDir=${config.exportDir}`)
}
