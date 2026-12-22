import { createInterface } from 'node:readline'
import { loadConfig, type McpConfig } from './config.ts'
import { loadHttpConfig, startMcpHttpServer } from './http-server.ts'
import { handleMcpMessage } from './protocol.ts'
import { listTools } from './tools.ts'

let config: McpConfig
try {
  config = loadConfig(process.env)
} catch (error) {
  console.error(`[colanwrite-mcp] 配置错误：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

function wantsHttpTransport(env: NodeJS.ProcessEnv): boolean {
  const transport = env['COLANWRITE_MCP_TRANSPORT']?.trim().toLowerCase()
  if (transport === 'http') return true
  if (transport && transport !== 'stdio') {
    throw new Error(`不支持的 COLANWRITE_MCP_TRANSPORT：${transport}（仅支持 stdio 或 http）`)
  }
  const port = env['COLANWRITE_MCP_HTTP_PORT']?.trim()
  return port !== undefined && port !== ''
}

function runStdio(stdioConfig: McpConfig): void {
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
        const response = await handleMcpMessage(message, stdioConfig, { emit: writeMessage })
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
    console.error(`[colanwrite-mcp] base=${stdioConfig.baseUrl} tools=${listTools().length} exportDir=${stdioConfig.exportDir}`)
  }
}

async function runHttp(httpConfig: McpConfig): Promise<void> {
  let serverConfig: ReturnType<typeof loadHttpConfig>
  try {
    serverConfig = loadHttpConfig(process.env, httpConfig)
  } catch (error) {
    console.error(`[colanwrite-mcp] 配置错误：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
  try {
    const handle = await startMcpHttpServer(httpConfig, serverConfig)
    console.error(`[colanwrite-mcp] Streamable HTTP 已启动：${handle.url}`)
    if (process.env['COLANWRITE_MCP_DEBUG'] === '1') {
      console.error(`[colanwrite-mcp] base=${httpConfig.baseUrl} tools=${listTools().length} exportDir=${httpConfig.exportDir}`)
    }
    let stopping = false
    const shutdown = (): void => {
      if (stopping) return
      stopping = true
      void handle.close().then(
        () => process.exit(0),
        () => process.exit(0),
      )
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)
  } catch (error) {
    console.error(`[colanwrite-mcp] HTTP 启动失败：${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

let useHttp: boolean
try {
  useHttp = wantsHttpTransport(process.env)
} catch (error) {
  console.error(`[colanwrite-mcp] 配置错误：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

if (useHttp) {
  void runHttp(config)
} else {
  runStdio(config)
}
