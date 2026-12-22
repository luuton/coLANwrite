import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { loadConfig, type McpConfig } from '../src/config.ts'
import { loadHttpConfig, startMcpHttpServer, type McpHttpConfig, type StartMcpHttpServerOptions } from '../src/http-server.ts'

const TEST_TOKEN = 'mcp-http-test-token-'.repeat(2)
const ADMIN_TOKEN = ['unit', 'test', 'admin', 'token'].join('-').repeat(2)
const OWNER_TOKEN = 'owner-test-token-'.repeat(2)

function baseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    COLANWRITE_URL: 'http://127.0.0.1:9',
    COLANWRITE_OWNER_TOKENS: '{}',
    COLANWRITE_MCP_HTTP_TOKEN: TEST_TOKEN,
    COLANWRITE_MCP_HTTP_HOST: '127.0.0.1',
    COLANWRITE_MCP_HTTP_PORT: '0',
    ...overrides,
  }
}

async function startTestServer(
  t: TestContext,
  envOverrides: NodeJS.ProcessEnv = {},
  options: StartMcpHttpServerOptions = {},
): Promise<{ handle: Awaited<ReturnType<typeof startMcpHttpServer>>; config: McpConfig; httpConfig: McpHttpConfig }> {
  const env = baseEnv(envOverrides)
  const config = loadConfig(env)
  const httpConfig = loadHttpConfig(env, config)
  const handle = await startMcpHttpServer(config, httpConfig, options)
  t.after(async () => { await handle.close() })
  return { handle, config, httpConfig }
}

function authHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${TEST_TOKEN}`,
    'Content-Type': 'application/json',
    ...headers,
  }
}

function post(
  handle: { url: string },
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(handle.url, {
    method: 'POST',
    headers: authHeaders(headers),
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

test('MCP HTTP 配置：专用令牌校验与安全默认值', async () => {
  assert.throws(() => loadHttpConfig({}), /COLANWRITE_MCP_HTTP_TOKEN/)
  assert.throws(() => loadHttpConfig({ COLANWRITE_MCP_HTTP_TOKEN: 'too-short' }), /32/)
  assert.throws(
    () => loadHttpConfig({
      COLANWRITE_MCP_HTTP_TOKEN: ADMIN_TOKEN,
      COLANWRITE_ADMIN_TOKEN: ADMIN_TOKEN,
    }),
    /ADMIN_TOKEN|管理令牌/,
  )
  assert.throws(
    () => loadHttpConfig({
      COLANWRITE_MCP_HTTP_TOKEN: OWNER_TOKEN,
      COLANWRITE_OWNER_TOKENS: JSON.stringify({ ABCDEF: OWNER_TOKEN }),
    }),
    /创建者凭证|OWNER_TOKENS/,
  )
  assert.throws(
    () => loadHttpConfig({
      COLANWRITE_MCP_HTTP_TOKEN: TEST_TOKEN,
      COLANWRITE_MCP_HTTP_HOST: '0.0.0.0',
    }),
    /ALLOW_REMOTE/,
  )
  assert.throws(
    () => loadHttpConfig({
      COLANWRITE_MCP_HTTP_TOKEN: TEST_TOKEN,
      COLANWRITE_MCP_HTTP_PORT: '70000',
    }),
    /0-65535/,
  )
  assert.throws(
    () => loadHttpConfig({
      COLANWRITE_MCP_HTTP_TOKEN: TEST_TOKEN,
      COLANWRITE_MCP_HTTP_ALLOWED_ORIGINS: 'not-an-origin',
    }),
    /ALLOWED_ORIGINS/,
  )

  const defaults = loadHttpConfig({ COLANWRITE_MCP_HTTP_TOKEN: TEST_TOKEN })
  assert.equal(defaults.host, '127.0.0.1')
  assert.equal(defaults.port, 3921)
  assert.equal(defaults.allowRemote, false)
  assert.deepEqual(defaults.allowedOrigins, [])
  assert.deepEqual(defaults.allowedHosts, [])

  const remote = loadHttpConfig({
    COLANWRITE_MCP_HTTP_TOKEN: TEST_TOKEN,
    COLANWRITE_MCP_HTTP_HOST: '0.0.0.0',
    COLANWRITE_MCP_HTTP_ALLOW_REMOTE: '1',
    COLANWRITE_MCP_HTTP_PORT: '4000',
    COLANWRITE_MCP_HTTP_ALLOWED_ORIGINS: 'https://app.example.com, https://admin.example.com/',
    COLANWRITE_MCP_HTTP_ALLOWED_HOSTS: 'mcp.example.com, localhost',
  })
  assert.equal(remote.host, '0.0.0.0')
  assert.equal(remote.port, 4000)
  assert.equal(remote.allowRemote, true)
  assert.deepEqual(remote.allowedOrigins, ['https://app.example.com', 'https://admin.example.com'])
  assert.deepEqual(remote.allowedHosts, ['mcp.example.com', 'localhost'])

  // 即使绕过 loadHttpConfig，startMcpHttpServer 也应拒绝复用管理令牌
  const adminConfig = loadConfig({ COLANWRITE_ADMIN_TOKEN: ADMIN_TOKEN })
  await assert.rejects(
    startMcpHttpServer(adminConfig, { ...defaults, token: ADMIN_TOKEN, port: 0 }),
    /ADMIN_TOKEN|管理令牌/,
  )
})

test('MCP HTTP 鉴权：缺少或错误 Bearer 令牌返回 401', async (t) => {
  const { handle } = await startTestServer(t)
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })

  const missing = await fetch(handle.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  })
  assert.equal(missing.status, 401)
  assert.equal(missing.headers.get('www-authenticate'), 'Bearer')
  assert.match(missing.headers.get('content-type') ?? '', /application\/json/)
  const missingJson = await missing.json() as Record<string, unknown>
  assert.equal(missingJson.error, 'unauthorized')
  assert.equal(JSON.stringify(missingJson).includes(TEST_TOKEN), false, '响应不应泄漏令牌')

  for (const authorization of [
    'Bearer wrong-token',
    'Basic abc',
    `Bearer ${TEST_TOKEN}x`,
    'Bearer ',
    '',
  ]) {
    const response = await fetch(handle.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: authorization },
      body,
    })
    assert.equal(response.status, 401, `Authorization: ${JSON.stringify(authorization)}`)
    assert.equal(response.headers.get('www-authenticate'), 'Bearer')
    const json = await response.json() as Record<string, unknown>
    assert.equal(json.error, 'unauthorized')
  }
  assert.equal(handle.sessionCount(), 0)
})

test('MCP HTTP 会话：initialize、tools/list、通知、DELETE 与未知会话', async (t) => {
  const { handle } = await startTestServer(t)

  const initRes = await post(handle, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  })
  assert.equal(initRes.status, 200)
  assert.match(initRes.headers.get('content-type') ?? '', /application\/json/)
  const sessionId = initRes.headers.get('mcp-session-id')
  assert.ok(sessionId)
  assert.match(sessionId, /^[0-9a-f-]{36}$/i)
  assert.equal(initRes.headers.get('mcp-protocol-version'), '2025-06-18')
  const initJson = await initRes.json() as any
  assert.equal(initJson.jsonrpc, '2.0')
  assert.equal(initJson.id, 1)
  assert.equal(initJson.result.protocolVersion, '2025-06-18')
  assert.equal(initJson.result.serverInfo.name, 'colanwrite-mcp')
  assert.equal(handle.sessionCount(), 1)

  const listRes = await post(
    handle,
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { 'Mcp-Session-Id': sessionId },
  )
  assert.equal(listRes.status, 200)
  const listJson = await listRes.json() as any
  assert.equal(listJson.id, 2)
  assert.ok(Array.isArray(listJson.result.tools))
  assert.ok(listJson.result.tools.length > 0)

  // 简单客户端可省略会话头（无状态调用）
  const stateless = await post(handle, { jsonrpc: '2.0', id: 3, method: 'ping' })
  assert.equal(stateless.status, 200)
  assert.deepEqual((await stateless.json() as any).result, {})

  const notification = await post(
    handle,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { 'Mcp-Session-Id': sessionId },
  )
  assert.equal(notification.status, 202)
  assert.equal((await notification.text()).length, 0)

  const badJson = await post(handle, '{not-json', { 'Mcp-Session-Id': sessionId })
  assert.equal(badJson.status, 400)
  const badJsonBody = await badJson.json() as any
  assert.equal(badJsonBody.jsonrpc, '2.0')
  assert.equal(badJsonBody.id, null)
  assert.equal(badJsonBody.error.code, -32700)

  const unknownSession = await post(
    handle,
    { jsonrpc: '2.0', id: 4, method: 'ping' },
    { 'Mcp-Session-Id': '00000000-0000-4000-8000-000000000000' },
  )
  assert.equal(unknownSession.status, 404)
  assert.equal((await unknownSession.json() as any).error, 'session_not_found')

  const getRes = await fetch(handle.url, {
    headers: { Authorization: `Bearer ${TEST_TOKEN}` },
  })
  assert.equal(getRes.status, 405)
  assert.match(getRes.headers.get('allow') ?? '', /POST/)
  assert.match(getRes.headers.get('allow') ?? '', /DELETE/)

  const deleted = await fetch(handle.url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Mcp-Session-Id': sessionId },
  })
  assert.equal(deleted.status, 204)
  assert.equal(handle.sessionCount(), 0)

  const afterDelete = await post(
    handle,
    { jsonrpc: '2.0', id: 5, method: 'tools/list' },
    { 'Mcp-Session-Id': sessionId },
  )
  assert.equal(afterDelete.status, 404)
  assert.equal((await afterDelete.json() as any).error, 'session_not_found')

  const deleteUnknown = await fetch(handle.url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${TEST_TOKEN}`, 'Mcp-Session-Id': sessionId },
  })
  assert.equal(deleteUnknown.status, 404)
})

test('MCP HTTP SSE：Accept text/event-stream 流式返回最终响应', async (t) => {
  const { handle } = await startTestServer(t)
  const sseRes = await post(
    handle,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { Accept: 'text/event-stream' },
  )
  assert.equal(sseRes.status, 200)
  assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/)
  assert.ok(sseRes.headers.get('mcp-session-id'))
  const text = await sseRes.text()
  assert.match(text, /^event: message\ndata: /)
  const events = text.split('\n\n').filter((chunk) => chunk.trim().length > 0)
  assert.equal(events.length, 1)
  const firstEvent = events[0]
  assert.ok(firstEvent)
  const dataLine = firstEvent.split('\n').find((line) => line.startsWith('data: '))
  assert.ok(dataLine)
  const payload = JSON.parse(dataLine.slice('data: '.length)) as any
  assert.equal(payload.jsonrpc, '2.0')
  assert.equal(payload.id, 1)
  assert.equal(payload.result.serverInfo.name, 'colanwrite-mcp')

  const toolsSse = await post(
    handle,
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { Accept: 'application/json, text/event-stream' },
  )
  assert.equal(toolsSse.status, 200)
  assert.match(toolsSse.headers.get('content-type') ?? '', /text\/event-stream/)
  const toolsText = await toolsSse.text()
  const toolPayload = JSON.parse(
    toolsText.split('\n').find((line) => line.startsWith('data: '))!.slice('data: '.length),
  ) as any
  assert.equal(toolPayload.id, 2)
  assert.ok(toolPayload.result.tools.length > 0)

  const notifySse = await post(
    handle,
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { Accept: 'text/event-stream' },
  )
  assert.equal(notifySse.status, 202)
  assert.equal((await notifySse.text()).length, 0)
})

test('MCP HTTP 请求体上限：超过 1 MiB 返回 413', async (t) => {
  const { handle } = await startTestServer(t)
  const big = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'ping',
    params: { pad: 'x'.repeat(1024 * 1024 + 1024) },
  })
  const res = await post(handle, big)
  assert.equal(res.status, 413)
  assert.equal((await res.json() as any).error, 'payload_too_large')
})

test('MCP HTTP Origin 与 CORS：不匹配 403，允许来源回显且不使用 *', async (t) => {
  const { handle } = await startTestServer(t, {
    COLANWRITE_MCP_HTTP_ALLOWED_ORIGINS: 'https://app.example.com',
  })
  const ping = { jsonrpc: '2.0', id: 1, method: 'ping' }

  const rejected = await post(handle, ping, { Origin: 'https://evil.example.com' })
  assert.equal(rejected.status, 403)
  assert.equal((await rejected.json() as any).error, 'forbidden')
  assert.equal(rejected.headers.get('access-control-allow-origin'), null)

  const sameOrigin = `http://127.0.0.1:${handle.port}`
  const same = await post(handle, ping, { Origin: sameOrigin })
  assert.equal(same.status, 200)
  assert.equal(same.headers.get('access-control-allow-origin'), sameOrigin)
  assert.deepEqual((await same.json() as any).result, {})

  const allowed = await post(handle, ping, { Origin: 'https://app.example.com' })
  assert.equal(allowed.status, 200)
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example.com')
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://app.example.com', '不得返回 *')

  const preflight = await fetch(handle.url, {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://app.example.com',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization, content-type, mcp-session-id',
    },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://app.example.com')
  assert.match(preflight.headers.get('access-control-allow-methods') ?? '', /POST/)
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Authorization/i)

  const badPreflight = await fetch(handle.url, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example.com', 'Access-Control-Request-Method': 'POST' },
  })
  assert.equal(badPreflight.status, 403)
})
