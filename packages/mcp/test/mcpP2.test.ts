import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, ServerResponse } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startStack } from '../../server/src/stack.ts'
import { ensureTlsMaterial } from '../../server/src/tls.ts'
import { loadConfig, redactText, redactUnknown, type McpConfig } from '../src/config.ts'
import { McpHttpError, ensureOk, requestJson } from '../src/http.ts'
import { handleMcpMessage } from '../src/protocol.ts'

interface MockRequest {
  method: string
  url: string
  headers: IncomingHttpHeaders
  body: string
}

interface MockResult {
  status?: number
  json?: unknown
  raw?: string
  headers?: Record<string, string>
}

interface MockServer {
  baseUrl: string
  requests: MockRequest[]
  close(): Promise<void>
}

async function startMock(handler: (req: MockRequest) => MockResult | Promise<MockResult>): Promise<MockServer> {
  const requests: MockRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const mockReq: MockRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }
      requests.push(mockReq)
      void Promise.resolve(handler(mockReq)).then((result) => {
        res.statusCode = result.status ?? 200
        if (result.headers) {
          for (const [key, value] of Object.entries(result.headers)) res.setHeader(key, value)
        }
        if (result.raw !== undefined) {
          res.end(result.raw)
        } else {
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify(result.json ?? {}))
        }
      }).catch((error: unknown) => {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ error: String(error) }))
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections?.()
      server.close((error) => (error ? reject(error) : resolve()))
    }),
  }
}

async function closedPortBaseUrl(): Promise<string> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  return `http://127.0.0.1:${address.port}`
}

function makeRpc(config: McpConfig) {
  let id = 0
  const rpc = async (method: string, params?: Record<string, unknown>): Promise<any> => {
    id += 1
    return handleMcpMessage({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }, config) as Promise<any>
  }
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await rpc('tools/call', { name, arguments: args })
    assert.ok(response?.result, `${name} 缺少 result：${JSON.stringify(response)}`)
    const text = response.result.content[0].text as string
    let data: any
    try { data = JSON.parse(text) } catch { data = text }
    return { isError: response.result.isError === true, text, data }
  }
  return { rpc, call }
}

test('MCP 配置解析：映射文件/内联优先级、URL 校验、超时钳制与 CA/TLS 开关', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-mcp-p2-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tokensFile = join(dir, 'tokens.json')
  writeFileSync(tokensFile, JSON.stringify({
    'collect:ABCDEF': 'file-kind-token',
    'collect:GHJKMN': 'file-kind-ghjkmn',
    'ENROLL': 'file-bare-enroll',
    'room:QWERTY': 'room-file-token',
    'IGNORED_NUM': 123,
    '   ': 'ignored-empty-key',
    'empty:': 'ignored-empty-code',
  }), 'utf8')
  const config = loadConfig({
    COLANWRITE_URL: 'https://example.test:8443///',
    COLANWRITE_ADMIN_TOKEN: ' admin-token-env-123 ',
    COLANWRITE_OWNER_TOKENS_FILE: tokensFile,
    COLANWRITE_OWNER_TOKENS: JSON.stringify({
      'collect:abcdef': 'inline-kind-overrides-file',
      'GHJKMN': 'inline-bare-ghjkmn',
      'enroll:XYZ234': ' inline-enroll ',
      'ROOM:QWERTY': 'inline-room-token',
    }),
    COLANWRITE_TLS_INSECURE: 'YES',
    COLANWRITE_CA_FILE: ' /tmp/ca.pem ',
    COLANWRITE_TIMEOUT_MS: '120000',
    COLANWRITE_EXPORT_DIR: ' ',
  })
  assert.equal(config.baseUrl, 'https://example.test:8443')
  assert.equal(config.adminToken, 'admin-token-env-123')
  assert.equal(config.ownerTokens['collect:ABCDEF'], 'inline-kind-overrides-file', '内联同名键（即使大小写不同）覆盖文件值')
  assert.equal(config.ownerTokens['collect:GHJKMN'], 'file-kind-ghjkmn')
  assert.equal(config.ownerTokens['GHJKMN'], 'inline-bare-ghjkmn')
  assert.equal(config.ownerTokens['ENROLL'], 'file-bare-enroll')
  assert.equal(config.ownerTokens['enroll:XYZ234'], 'inline-enroll')
  assert.equal(config.ownerTokens['room:QWERTY'], 'inline-room-token')
  assert.equal('IGNORED_NUM' in config.ownerTokens, false)
  assert.equal(Object.keys(config.ownerTokens).some((key) => key.trim().length === 0 || key.endsWith(':')), false)
  assert.equal(config.tlsInsecure, true)
  assert.equal(config.caFile, '/tmp/ca.pem')
  assert.equal(config.timeoutMs, 120000)
  assert.equal(config.exportDir, join(tmpdir(), 'colanwrite-exports'))

  const defaults = loadConfig({ COLANWRITE_URL: '   ' })
  assert.equal(defaults.baseUrl, 'https://127.0.0.1:8443')
  assert.equal(defaults.adminToken, null)
  assert.equal(defaults.ownerTokens && Object.keys(defaults.ownerTokens).length, 0)
  assert.equal(defaults.tlsInsecure, false)
  assert.equal(defaults.caFile, null)
  assert.equal(defaults.timeoutMs, 20000)

  for (const raw of ['1', 'true', 'TRUE', 'True', 'yes', 'on', 'ON']) {
    assert.equal(loadConfig({ COLANWRITE_TLS_INSECURE: raw }).tlsInsecure, true, raw)
  }
  for (const raw of ['0', 'false', 'FALSE', 'no', 'off', '']) {
    assert.equal(loadConfig({ COLANWRITE_TLS_INSECURE: raw }).tlsInsecure, false, raw)
  }
  assert.equal(loadConfig({ COLANWRITE_CA_FILE: '   ' }).caFile, null)
  assert.equal(loadConfig({ COLANWRITE_TIMEOUT_MS: '1000' }).timeoutMs, 1000)
  assert.equal(loadConfig({ COLANWRITE_TIMEOUT_MS: '2500.9' }).timeoutMs, 2500)
  assert.equal(loadConfig({ COLANWRITE_TIMEOUT_MS: '999' }).timeoutMs, 20000)
  assert.equal(loadConfig({ COLANWRITE_TIMEOUT_MS: '-5' }).timeoutMs, 20000)
  assert.equal(loadConfig({ COLANWRITE_TIMEOUT_MS: 'abc' }).timeoutMs, 20000)
  assert.equal(loadConfig({ COLANWRITE_TIMEOUT_MS: '120001' }).timeoutMs, 120000)

  assert.throws(() => loadConfig({ COLANWRITE_URL: 'ftp://example.test' }), /只支持/)
  assert.throws(() => loadConfig({ COLANWRITE_URL: 'not a url' }), /合法 URL/)
  assert.throws(() => loadConfig({ COLANWRITE_URL: 'https://user:pass@example.test:8443' }), /用户名或密码/)
  assert.throws(() => loadConfig({ COLANWRITE_URL: 'https://example.test:8443/?x=1' }), /查询参数/)
  assert.throws(() => loadConfig({ COLANWRITE_URL: 'https://example.test:8443/#frag' }), /锚点/)
  assert.throws(() => loadConfig({ COLANWRITE_URL: 'https://example.test:8443/app' }), /根地址/)
  assert.throws(() => loadConfig({ COLANWRITE_OWNER_TOKENS: '[]' }), /JSON 对象/)
  assert.throws(() => loadConfig({ COLANWRITE_OWNER_TOKENS: '{' }), /不是合法 JSON/)
  assert.throws(
    () => loadConfig({ COLANWRITE_OWNER_TOKENS_FILE: join(dir, 'missing-tokens.json') }),
    /无法读取 COLANWRITE_OWNER_TOKENS_FILE/,
  )
  const badJsonFile = join(dir, 'bad.json')
  writeFileSync(badJsonFile, '{', 'utf8')
  assert.throws(() => loadConfig({ COLANWRITE_OWNER_TOKENS_FILE: badJsonFile }), /不是合法 JSON/)

  const redacted = redactText(
    `泄漏 ${config.adminToken} 与 ${config.ownerTokens['collect:ABCDEF']} 与 ${config.ownerTokens['enroll:XYZ234']}`,
    config,
  )
  assert.equal(redacted.includes('admin-token-env-123'), false)
  assert.equal(redacted.includes('inline-kind-overrides-file'), false)
  assert.equal(redacted.includes('inline-enroll'), false)
  assert.equal(redacted.includes('***'), true)
  const redactedObject = redactUnknown({
    nested: ['x', config.ownerTokens['room:QWERTY']],
    fresh: 'new-owner-token-echo',
  }, config)
  assert.equal(JSON.stringify(redactedObject).includes('inline-room-token'), false)
  assert.equal(redactedObject.fresh, 'new-owner-token-echo', '未配置的新令牌保持不变')
})

test('MCP 配置模板：.mcp.example.json 无密钥占位且 .gitignore 仅忽略本机 .mcp.json', () => {
  const templatePath = fileURLToPath(new URL('../../../.mcp.example.json', import.meta.url))
  const template = JSON.parse(readFileSync(templatePath, 'utf8')) as Record<string, any>
  const entry = template['mcpServers']?.['colanwrite']
  assert.ok(entry, '模板缺少 mcpServers.colanwrite')
  assert.equal(typeof entry.command, 'string')
  assert.equal(entry.command.includes('<REPO_ROOT>'), true)
  const env = entry.env as Record<string, string>
  const allowedKeys = new Set([
    'COLANWRITE_URL', 'COLANWRITE_ADMIN_TOKEN', 'COLANWRITE_OWNER_TOKENS_FILE', 'COLANWRITE_EXPORT_DIR',
    'COLANWRITE_CA_FILE', 'COLANWRITE_TLS_INSECURE', 'COLANWRITE_TIMEOUT_MS', 'COLANWRITE_MCP_DEBUG',
  ])
  for (const key of Object.keys(env)) assert.equal(allowedKeys.has(key), true, `未知模板变量 ${key}`)
  assert.equal(Object.prototype.hasOwnProperty.call(env, 'COLANWRITE_OWNER_TOKENS'), false, '模板不应内联令牌映射')
  for (const key of [
    'COLANWRITE_ADMIN_TOKEN', 'COLANWRITE_OWNER_TOKENS_FILE', 'COLANWRITE_EXPORT_DIR', 'COLANWRITE_CA_FILE',
  ]) {
    assert.match(env[key] ?? '', /^<[A-Z0-9_]+>$/, `${key} 必须是无密钥占位符`)
  }
  assert.equal(env['COLANWRITE_URL'], 'https://127.0.0.1:8443')
  assert.equal(env['COLANWRITE_TLS_INSECURE'], '0')
  assert.equal(env['COLANWRITE_TIMEOUT_MS'], '20000')
  assert.equal(env['COLANWRITE_MCP_DEBUG'], '0')
  assert.equal(/[0-9a-f]{32,}/i.test(JSON.stringify(template)), false, '模板不得包含真实令牌样式')
  assert.equal(/(?:password|secret|token)=[A-Za-z0-9_-]{6,}/i.test(JSON.stringify(template)), false)

  const sanitizedEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    if (!/^<[A-Z0-9_]+>$/.test(value)) sanitizedEnv[key] = value
  }
  const loaded = loadConfig(sanitizedEnv)
  assert.equal(loaded.baseUrl, 'https://127.0.0.1:8443')
  assert.equal(loaded.adminToken, null)
  assert.equal(loaded.caFile, null)
  assert.equal(loaded.ownerTokens && Object.keys(loaded.ownerTokens).length, 0)

  const gitignore = readFileSync(fileURLToPath(new URL('../../../.gitignore', import.meta.url)), 'utf8')
  const lines = gitignore.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
  assert.equal(lines.includes('.mcp.json'), true, '.gitignore 必须忽略本机 .mcp.json')
  assert.equal(lines.includes('.mcp.example.json'), false, '示例模板不应被忽略')
  assert.equal(lines.includes('*.json'), false)
})

test('MCP 凭证解析优先级与管理令牌参数拒绝', async (t) => {
  const mock = await startMock(() => ({ json: { ok: true } }))
  t.after(() => mock.close())
  const testAdminToken = ['env', 'admin', 'token', '123'].join('-')
  const config = loadConfig({
    COLANWRITE_URL: mock.baseUrl,
    COLANWRITE_ADMIN_TOKEN: testAdminToken,
    COLANWRITE_OWNER_TOKENS: JSON.stringify({
      'collect:ABCDEF': 'kind-token-abcdef',
      'ABCDEF': 'short-token-abcdef',
      'GHJKMN': 'bare-token-ghjkmn',
      'enroll:XYZ234': 'kind-token-xyz234',
    }),
  })
  const { call } = makeRpc(config)

  let result = await call('collect_get', { id: 'abcdef' })
  assert.equal(result.isError, false)
  assert.equal(mock.requests.at(-1)?.headers.authorization, 'Bearer kind-token-abcdef', 'kind:id 优先于裸短码且大小写不敏感')

  result = await call('collect_get', { id: 'ABCDEF', ownerToken: 'explicit-token-999' })
  assert.equal(result.isError, false)
  assert.equal(mock.requests.at(-1)?.headers.authorization, 'Bearer explicit-token-999', '显式 ownerToken 优先级最高')

  result = await call('collect_get', { id: 'GHJKMN' })
  assert.equal(result.isError, false)
  assert.equal(mock.requests.at(-1)?.headers.authorization, 'Bearer bare-token-ghjkmn')

  result = await call('enroll_admin_get', { id: 'xyz234' })
  assert.equal(result.isError, false)
  assert.equal(mock.requests.at(-1)?.headers.authorization, 'Bearer kind-token-xyz234')

  result = await call('room_rename', { code: 'GHJKMN', title: '改名' })
  assert.equal(result.isError, false)
  const renameBody = JSON.parse(mock.requests.at(-1)?.body ?? '{}') as { ownerToken?: string }
  assert.equal(renameBody.ownerToken, 'bare-token-ghjkmn')

  result = await call('collect_get', { id: 'ZZZZZZ' })
  assert.equal(result.isError, true)
  assert.match(result.text, /缺少创建者凭证/)

  result = await call('admin_overview', { adminToken: 'attacker-token-xyz' })
  assert.equal(result.isError, true)
  assert.match(result.text, /管理令牌只能通过环境变量 COLANWRITE_ADMIN_TOKEN 提供，不能通过工具参数传入/)
  assert.equal(result.text.includes('attacker-token-xyz'), false)
  assert.equal(result.text.includes(testAdminToken), false)

  const beforeAdmin = mock.requests.length
  result = await call('admin_overview', {})
  assert.equal(result.isError, false)
  assert.equal(mock.requests.length, beforeAdmin + 1)
  assert.equal(mock.requests.at(-1)?.headers.authorization, `Bearer ${testAdminToken}`)

  const noAdmin = makeRpc({ ...config, adminToken: null })
  result = await noAdmin.call('admin_overview', {})
  assert.equal(result.isError, true)
  assert.match(result.text, /缺少管理令牌/)
  result = await noAdmin.call('admin_overview', { adminToken: 'any-arg-token' })
  assert.equal(result.isError, true)
  assert.match(result.text, /不能通过工具参数传入/)
})

test('MCP HTTP 错误中文化、连接失败与敏感值脱敏', async (t) => {
  const statusExpectations: Array<[number, string]> = [
    [400, '请求参数或格式不正确'],
    [401, '身份验证失败'],
    [403, '凭证无效或无权访问'],
    [404, '资源不存在'],
    [409, '资源状态冲突'],
    [429, '请求过于频繁'],
    [500, 'coLANwrite 服务内部错误'],
    [503, '服务暂不可用'],
  ]
  for (const [status, label] of statusExpectations) {
    assert.throws(
      () => ensureOk({ status, headers: {}, body: Buffer.from(JSON.stringify({ error: 'err', reason: 'REASON' })) }, '/api/x'),
      (error: unknown) => error instanceof McpHttpError && error.status === status && error.code === 'REASON' &&
        error.message.includes(`HTTP ${status}`) && error.message.includes(label) && error.message.includes('err'),
    )
  }
  assert.throws(
    () => ensureOk({ status: 418, headers: {}, body: Buffer.from('oops') }, '/api/x'),
    (error: unknown) => error instanceof Error && error.message.includes('HTTP 418') && error.message.includes('请求失败'),
  )

  const adminSecret = 'env-admin-secret-123'
  const ownerSecret = 'configured-owner-secret-456'
  const mock = await startMock((req) => {
    if (req.url === '/api/info') return { json: { service: 'colanwrite', leakedAdmin: adminSecret, nested: { leakedOwner: ownerSecret } } }
    if (req.url === '/api/health') return { json: { ok: true } }
    return { status: 500, json: { error: `服务器错误 ${ownerSecret}`, reason: 'BOOM' } }
  })
  t.after(() => mock.close())
  const config = loadConfig({
    COLANWRITE_URL: mock.baseUrl,
    COLANWRITE_ADMIN_TOKEN: adminSecret,
    COLANWRITE_OWNER_TOKENS: JSON.stringify({ 'collect:ABCDEF': ownerSecret }),
  })
  const { call } = makeRpc(config)

  const info = await call('server_info')
  assert.equal(info.isError, false)
  assert.equal(info.text.includes(adminSecret), false, '工具输出不得泄漏管理令牌')
  assert.equal(info.text.includes(ownerSecret), false, '工具输出不得泄漏创建者凭证')
  assert.equal(info.text.includes('***'), true)

  const overview = await call('admin_overview')
  assert.equal(overview.isError, true)
  assert.equal(overview.text.includes(ownerSecret), false, '错误信息也不得泄漏创建者凭证')
  assert.equal(overview.text.includes(adminSecret), false)
  assert.equal(overview.text.includes('***'), true)
  assert.match(overview.text, /HTTP 500/)
  assert.match(overview.text, /服务内部错误/)

  await assert.rejects(
    () => requestJson(config, 'GET', '/api/boom'),
    (error: unknown) => error instanceof McpHttpError && !error.message.includes(ownerSecret) && error.message.includes('***'),
  )

  const deadBase = await closedPortBaseUrl()
  const dead = makeRpc(loadConfig({ COLANWRITE_URL: deadBase, COLANWRITE_TIMEOUT_MS: '1000' }))
  const failed = await dead.call('server_info')
  assert.equal(failed.isError, true)
  assert.match(failed.text, /HTTP 502/)
  assert.match(failed.text, /无法连接 coLANwrite 服务/)
})

test('MCP resources 与 prompts：能力声明、只读安全内容与参数校验', async (t) => {
  const mock = await startMock((req) => {
    if (req.url === '/api/info') return { json: { service: 'colanwrite', capabilities: { forms: true, enroll: true } } }
    if (req.url === '/api/health') return { json: { ok: true } }
    if (req.url === '/api/join/ABCDEF') {
      return { json: { kind: 'room', code: 'ABCDEF', title: '演示房间', roomKind: 'doc', hasPassword: false, closed: false, extraPrivate: 'should-not-leak' } }
    }
    if (req.url === '/api/join/ZZZZZZ') return { status: 404, json: { error: '未找到该短码对应的房间、收集表或选课系统' } }
    return { status: 404, json: { error: 'not found' } }
  })
  t.after(() => mock.close())
  const adminSecret = 'res-admin-secret-789'
  const ownerSecret = 'res-owner-secret-321'
  const config = loadConfig({
    COLANWRITE_URL: mock.baseUrl,
    COLANWRITE_ADMIN_TOKEN: adminSecret,
    COLANWRITE_OWNER_TOKENS: JSON.stringify({ 'room:ABCDEF': ownerSecret }),
  })
  const { rpc } = makeRpc(config)

  const init = await rpc('initialize', { protocolVersion: '2025-06-18' })
  assert.deepEqual(init.result.capabilities.tools, { listChanged: false })
  assert.deepEqual(init.result.capabilities.resources, { subscribe: false, listChanged: false })
  assert.deepEqual(init.result.capabilities.prompts, { listChanged: false })
  assert.match(init.result.instructions, /owned_resources/)
  assert.equal(JSON.stringify(init).includes(ownerSecret), false)
  assert.equal(JSON.stringify(init).includes(adminSecret), false)

  const resourceList = await rpc('resources/list')
  const uris = resourceList.result.resources.map((item: { uri: string }) => item.uri)
  for (const uri of [
    'colanwrite://server/info',
    'colanwrite://config/summary',
    'colanwrite://help/tools',
    'colanwrite://help/workflows',
  ]) {
    assert.equal(uris.includes(uri), true, `缺少资源 ${uri}`)
  }
  assert.equal(JSON.stringify(resourceList).includes(ownerSecret), false)
  for (const resource of resourceList.result.resources) {
    assert.equal(typeof resource.name, 'string')
    assert.equal(typeof resource.description, 'string')
    assert.equal(typeof resource.mimeType, 'string')
  }

  const templateList = await rpc('resources/templates/list')
  assert.equal(templateList.result.resourceTemplates[0].uriTemplate, 'colanwrite://resource/{code}')

  const configRead = await rpc('resources/read', { uri: 'colanwrite://config/summary' })
  const configText = configRead.result.contents[0].text as string
  assert.equal(configText.includes(ownerSecret), false)
  assert.equal(configText.includes(adminSecret), false)
  assert.equal(configText.includes('ABCDEF'), false, '配置摘要不应暴露短码映射键')
  const configData = JSON.parse(configText) as Record<string, unknown>
  assert.equal(configData['baseUrl'], mock.baseUrl)
  assert.equal(configData['adminTokenConfigured'], true)
  assert.equal(configData['ownerTokenEntries'], 1)
  assert.equal(configData['caFileConfigured'], false)
  assert.equal(configData['tlsInsecure'], false)

  const toolsRead = await rpc('resources/read', { uri: 'colanwrite://help/tools' })
  const toolsText = toolsRead.result.contents[0].text as string
  const toolsData = JSON.parse(toolsText) as { tools: Array<{ name: string }> }
  assert.equal(toolsData.tools.some((item) => item.name === 'owned_resources'), true)
  assert.equal(toolsText.includes(ownerSecret), false)

  const workflowsRead = await rpc('resources/read', { uri: 'colanwrite://help/workflows' })
  assert.equal(workflowsRead.result.contents[0].mimeType, 'text/markdown')
  const workflowsText = workflowsRead.result.contents[0].text as string
  assert.match(workflowsText, /includeSummary/)
  assert.match(workflowsText, /stdio/)
  assert.match(workflowsText, /owned_resources/)

  const infoRead = await rpc('resources/read', { uri: 'colanwrite://server/info' })
  const infoData = JSON.parse(infoRead.result.contents[0].text as string) as any
  assert.equal(infoData.available, true)
  assert.equal(infoData.info.capabilities.forms, true)
  assert.equal(infoData.health.ok, true)

  const publicRead = await rpc('resources/read', { uri: 'colanwrite://resource/abcdef' })
  const publicData = JSON.parse(publicRead.result.contents[0].text as string) as Record<string, unknown>
  assert.equal(publicData['kind'], 'room')
  assert.equal(publicData['code'], 'ABCDEF')
  assert.equal(publicData['title'], '演示房间')
  assert.equal(publicData['hasPassword'], false)
  assert.equal('extraPrivate' in publicData, false, '公开资源模板只返回白名单字段')

  const missingUri = await rpc('resources/read', {})
  assert.equal(missingUri.error.code, -32602)
  const unknownUri = await rpc('resources/read', { uri: 'colanwrite://nope/x' })
  assert.equal(unknownUri.error.code, -32002)
  const notFoundResource = await rpc('resources/read', { uri: 'colanwrite://resource/ZZZZZZ' })
  assert.equal(notFoundResource.error.code, -32002)
  const badCodeResource = await rpc('resources/read', { uri: 'colanwrite://resource/123' })
  assert.equal(badCodeResource.error.code, -32602)

  const promptList = await rpc('prompts/list')
  const promptNames = promptList.result.prompts.map((item: { name: string }) => item.name)
  for (const name of ['collect_workflow', 'enroll_workflow', 'export_excel_workflow', 'admin_cleanup_workflow']) {
    assert.equal(promptNames.includes(name), true, `缺少提示词 ${name}`)
  }
  for (const prompt of promptList.result.prompts) {
    assert.equal(typeof prompt.description, 'string')
    assert.equal(Array.isArray(prompt.arguments), true)
  }
  assert.equal(JSON.stringify(promptList).includes(ownerSecret), false)

  const dirtyTitle = '测试' + String.fromCharCode(0) + '标题' + String.fromCharCode(10) + '第二行'
  const collectPrompt = await rpc('prompts/get', {
    name: 'collect_workflow',
    arguments: { code: 'abcdef', title: dirtyTitle },
  })
  assert.equal(collectPrompt.result.messages[0].role, 'user')
  const collectPromptText = collectPrompt.result.messages[0].content.text as string
  assert.match(collectPromptText, /ABCDEF/)
  assert.match(collectPromptText, /测试 标题 第二行/)
  assert.equal(collectPromptText.includes(String.fromCharCode(0)), false)
  assert.equal(collectPromptText.includes(ownerSecret), false)

  const dirtySavePath = '/tmp/out' + String.fromCharCode(10) + '.xlsx'
  const exportPrompt = await rpc('prompts/get', {
    name: 'export_excel_workflow',
    arguments: { kind: 'collect', code: 'xyz234', savePath: dirtySavePath },
  })
  const exportPromptText = exportPrompt.result.messages[0].content.text as string
  assert.match(exportPromptText, /collect/)
  assert.match(exportPromptText, /XYZ234/)
  assert.equal(exportPromptText.includes(dirtySavePath), false)

  for (const params of [
    {},
    { name: 'no_such_prompt' },
    { name: 'collect_workflow', arguments: { code: '12' } },
    { name: 'collect_workflow', arguments: { code: 123 } },
    { name: 'export_excel_workflow', arguments: { kind: 'room' } },
  ]) {
    const bad = await rpc('prompts/get', params)
    assert.equal(bad.error.code, -32602, JSON.stringify(params))
  }
  const badArgs = await rpc('prompts/get', { name: 'collect_workflow', arguments: [] })
  assert.equal(badArgs.error.code, -32602)

  assert.equal(await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, config), null)
  assert.equal(await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/progress', params: {} }, config), null)
  assert.equal(await handleMcpMessage({ jsonrpc: '2.0', id: 900, method: 'prompts/list', params: {} }, config) !== null, true)
  const unknownMethod = await rpc('no/such/method')
  assert.equal(unknownMethod.error.code, -32601)

  const deadBase = await closedPortBaseUrl()
  const dead = makeRpc(loadConfig({ COLANWRITE_URL: deadBase, COLANWRITE_TIMEOUT_MS: '1000' }))
  const degraded = await dead.rpc('resources/read', { uri: 'colanwrite://server/info' })
  assert.ok(degraded.result, '服务不可达时 resources/read 仍应返回可解析内容')
  const degradedData = JSON.parse(degraded.result.contents[0].text as string) as any
  assert.equal(degradedData.available, false)
  assert.match(degradedData.error, /无法连接 coLANwrite 服务/)
})

test('owned_resources：只读发现、去重、筛选、降级且不泄露令牌', async (t) => {
  const mock = await startMock((req) => {
    if (req.url === '/api/join/ABCDEF') {
      return { json: { kind: 'room', code: 'ABCDEF', title: '房间A', closed: true, hasPassword: true } }
    }
    if (req.url === '/api/join/GHJKMN') return { json: { kind: 'collect', code: 'GHJKMN', title: '表B' } }
    if (req.url === '/api/forms/GHJKMN/public') {
      return { json: { form: { id: 'GHJKMN', title: '表B公开', status: 'closed', deadlineAt: null } } }
    }
    if (req.url === '/api/join/LMNPQR') return { json: { kind: 'enroll', code: 'LMNPQR', title: '选课C' } }
    if (req.url === '/api/enroll/systems/LMNPQR/public') {
      return { json: { state: { system: { id: 'LMNPQR', title: '选课C公开', phase: 'open' } } } }
    }
    return { status: 404, json: { error: 'not found' } }
  })
  t.after(() => mock.close())
  const secrets = [
    'room-secret-token-1',
    'collect-secret-token-2',
    'bare-secret-token-3',
    'bare-enroll-secret-token-4',
    'deleted-secret-token-5',
    'admin-not-used-in-owned',
  ]
  const config = loadConfig({
    COLANWRITE_URL: mock.baseUrl,
    COLANWRITE_ADMIN_TOKEN: secrets[5],
    COLANWRITE_OWNER_TOKENS: JSON.stringify({
      'room:ABCDEF': secrets[0],
      'collect:GHJKMN': secrets[1],
      'GHJKMN': secrets[2],
      'LMNPQR': secrets[3],
      'enroll:ZZZZZZ': secrets[4],
    }),
  })
  const { call } = makeRpc(config)
  const result = await call('owned_resources')
  assert.equal(result.isError, false)
  assert.equal(result.data.count, 4, '同一短码的具类型键与裸键只列一次')
  const byCode = new Map(result.data.resources.map((item: any) => [item.code, item]))
  const room = byCode.get('ABCDEF') as any
  assert.equal(room.kind, 'room')
  assert.equal(room.title, '房间A')
  assert.equal(room.state, 'closed')
  assert.equal(room.hasPassword, true)
  assert.equal(room.hasCredential, true)
  assert.equal(room.available, true)
  const collect = byCode.get('GHJKMN') as any
  assert.equal(collect.kind, 'collect')
  assert.equal(collect.title, '表B公开')
  assert.equal(collect.state, 'closed')
  assert.equal(collect.available, true)
  assert.equal(result.data.resources.filter((item: any) => item.code === 'GHJKMN').length, 1)
  const enroll = byCode.get('LMNPQR') as any
  assert.equal(enroll.kind, 'enroll')
  assert.equal(enroll.title, '选课C公开')
  assert.equal(enroll.state, 'open')
  assert.equal(enroll.available, true)
  const deleted = byCode.get('ZZZZZZ') as any
  assert.equal(deleted.kind, 'enroll')
  assert.equal(deleted.hasCredential, true)
  assert.equal(deleted.available, false)
  assert.match(deleted.error, /HTTP 404|资源不存在/)

  for (const secret of secrets) {
    assert.equal(result.text.includes(secret), false, `owned_resources 不得包含令牌 ${secret}`)
  }
  for (const req of mock.requests) {
    assert.equal(req.headers.authorization, undefined, 'owned_resources 只调用公开接口，不应发送凭证')
  }

  const onlyCollect = await call('owned_resources', { kind: 'collect' })
  assert.equal(onlyCollect.isError, false)
  assert.equal(onlyCollect.data.count, 1)
  assert.equal(onlyCollect.data.resources[0].code, 'GHJKMN')
  const badKind = await call('owned_resources', { kind: 'room:ABC' })
  assert.equal(badKind.isError, true)
  assert.match(badKind.text, /kind 必须是/)

  const empty = await makeRpc(loadConfig({ COLANWRITE_URL: mock.baseUrl })).call('owned_resources', {})
  assert.equal(empty.isError, false)
  assert.deepEqual(empty.data, { resources: [], count: 0 })

  const deadBase = await closedPortBaseUrl()
  const deadConfig = loadConfig({
    COLANWRITE_URL: deadBase,
    COLANWRITE_TIMEOUT_MS: '1000',
    COLANWRITE_OWNER_TOKENS: JSON.stringify({ 'room:ABCDEF': 'dead-secret-token' }),
  })
  const dead = await makeRpc(deadConfig).call('owned_resources', {})
  assert.equal(dead.isError, false, '服务不可达时 owned_resources 应降级而不是整体失败')
  assert.equal(dead.data.count, 1)
  assert.equal(dead.data.resources[0].available, false)
  assert.match(dead.data.resources[0].error, /无法连接 coLANwrite 服务/)
  assert.equal(dead.text.includes('dead-secret-token'), false)
})

test('MCP 导出 format：csv 走 /export.csv、保留 .csv 文件名与 BOM，默认仍为 xlsx，非法值中文报错', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-mcp-csv-'))
  const csvCollect = String.fromCharCode(0xFEFF) +
    '记录ID,提交时间,填写者,姓名\r\nrow-1,2024-05-06 07:08:09,张三,李四\r\n'
  const csvEnroll = String.fromCharCode(0xFEFF) +
    '系统短码,系统标题,课程ID,课程名称,容量,已选人数,剩余名额,学号\r\n' +
    'ENR123,选课,c1,课程一,10,1,9,202601\r\n'
  const xlsxCollectBytes = 'PK' + String.fromCharCode(3, 4) + 'mock-xlsx'
  const utf8Name = (name: string): string => `UTF-8''${encodeURIComponent(name)}`

  const mock = await startMock((req) => {
    if (req.url === '/api/forms/FORM12/export.csv') {
      return {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="collect-FORM12.csv"; filename*=${utf8Name('收集表-FORM12-收集表 测试.csv')}`,
        },
        raw: csvCollect,
      }
    }
    if (req.url === '/api/forms/FORM12/export.xlsx') {
      return {
        headers: {
          'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'content-disposition': `attachment; filename="collect-FORM12.xlsx"; filename*=${utf8Name('收集表-FORM12-收集表-测试.xlsx')}`,
        },
        raw: xlsxCollectBytes,
      }
    }
    if (req.url === '/api/forms/FORM12/summary') {
      return {
        json: {
          summary: {
            formId: 'FORM12',
            totalRows: 2,
            authors: 2,
            shards: [{ index: 0, rows: 2 }],
            columns: [{ id: 'c1', label: '姓名', type: 'text', filled: 2 }],
          },
        },
      }
    }
    if (req.url === '/api/enroll/systems/ENR123/export.csv') {
      return {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="enroll-ENR123.csv"; filename*=${utf8Name('选课结果-ENR123.csv')}`,
        },
        raw: csvEnroll,
      }
    }
    if (req.url === '/api/enroll/systems/ENR123/admin') {
      return {
        json: {
          state: {
            system: { id: 'ENR123', title: '选课', phase: 'open' },
            courses: [{ id: 'c1', title: '课程一', capacity: 10, used: 1, remaining: 9 }],
          },
        },
      }
    }
    return { status: 404, json: { error: 'not found' } }
  })
  t.after(async () => {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const config = loadConfig({
    COLANWRITE_URL: mock.baseUrl,
    COLANWRITE_OWNER_TOKENS: JSON.stringify({
      'collect:FORM12': 'collect-owner-secret',
      'enroll:ENR123': 'enroll-owner-secret',
    }),
    COLANWRITE_EXPORT_DIR: join(dir, 'exports'),
  })
  const { rpc, call } = makeRpc(config)

  const listed = await rpc('tools/list')
  for (const toolName of ['collect_export_excel', 'enroll_export_excel']) {
    const tool = listed.result.tools.find((item: { name: string }) => item.name === toolName)
    assert.deepEqual(tool.inputSchema.properties.format.enum, ['xlsx', 'csv'])
    assert.equal(tool.inputSchema.properties.format.type, 'string')
  }

  // 收集表 CSV：调用 /export.csv、同凭证、UTF-8 文件名保留 .csv、保存内容含 BOM 且为 UTF-8 文本
  const collectCsvExport = await call('collect_export_excel', { id: 'FORM12', format: 'csv' })
  assert.equal(collectCsvExport.isError, false, collectCsvExport.text)
  assert.deepEqual(Object.keys(collectCsvExport.data).sort(), ['bytes', 'filename', 'savedPath'])
  assert.equal(collectCsvExport.data.filename, '收集表-FORM12-收集表-测试.csv')
  assert.equal(collectCsvExport.data.savedPath, join(dir, 'exports', '收集表-FORM12-收集表-测试.csv'))
  assert.equal(collectCsvExport.data.bytes, Buffer.byteLength(csvCollect, 'utf8'))
  const savedCollectCsv = readFileSync(collectCsvExport.data.savedPath)
  assert.deepEqual([...savedCollectCsv.subarray(0, 3)], [0xEF, 0xBB, 0xBF])
  assert.equal(savedCollectCsv.toString('utf8'), csvCollect)
  const collectCsvReq = mock.requests.at(-1)!
  assert.equal(collectCsvReq.method, 'GET')
  assert.equal(collectCsvReq.url, '/api/forms/FORM12/export.csv')
  assert.equal(collectCsvReq.headers.authorization, 'Bearer collect-owner-secret')

  // CSV + includeSummary：先取摘要，再导出 CSV，摘要形状不变且不含填写内容
  const collectCsvSummary = await call('collect_export_excel', {
    id: 'FORM12', format: 'csv', includeSummary: true,
  })
  assert.equal(collectCsvSummary.isError, false, collectCsvSummary.text)
  assert.deepEqual(Object.keys(collectCsvSummary.data).sort(), ['bytes', 'filename', 'savedPath', 'summary'])
  assert.equal(collectCsvSummary.data.summary.totalRows, 2)
  assert.equal(collectCsvSummary.data.summary.columnCount, 1)
  assert.equal(collectCsvSummary.text.includes('李四'), false)
  assert.deepEqual(mock.requests.slice(-2).map((req) => req.url), [
    '/api/forms/FORM12/summary', '/api/forms/FORM12/export.csv',
  ])

  // 默认与显式 xlsx 保持原路径与文件名；savePath 对 CSV 同样生效
  const beforeXlsx = mock.requests.length
  const defaultExport = await call('collect_export_excel', { id: 'FORM12' })
  assert.equal(defaultExport.isError, false, defaultExport.text)
  assert.equal(defaultExport.data.filename, '收集表-FORM12-收集表-测试.xlsx')
  assert.equal(mock.requests.at(-1)?.url, '/api/forms/FORM12/export.xlsx')
  const explicitXlsx = await call('collect_export_excel', { id: 'FORM12', format: 'xlsx' })
  assert.equal(explicitXlsx.isError, false, explicitXlsx.text)
  assert.equal(explicitXlsx.data.filename, '收集表-FORM12-收集表-测试.xlsx')
  assert.equal(mock.requests.at(-1)?.url, '/api/forms/FORM12/export.xlsx')
  assert.equal(mock.requests.length, beforeXlsx + 2)
  assert.equal(readFileSync(defaultExport.data.savedPath).toString('utf8'), xlsxCollectBytes)

  const customCsvPath = join(dir, 'custom-export.csv')
  const customCsv = await call('collect_export_excel', { id: 'FORM12', format: 'csv', savePath: customCsvPath })
  assert.equal(customCsv.isError, false, customCsv.text)
  assert.equal(customCsv.data.savedPath, customCsvPath)
  assert.equal(readFileSync(customCsvPath).toString('utf8'), csvCollect)

  // 选课 CSV：路径、凭证、中文文件名与摘要
  const enrollCsvExport = await call('enroll_export_excel', {
    id: 'ENR123', format: 'csv', includeSummary: true,
  })
  assert.equal(enrollCsvExport.isError, false, enrollCsvExport.text)
  assert.equal(enrollCsvExport.data.filename, '选课结果-ENR123.csv')
  assert.equal(enrollCsvExport.data.savedPath, join(dir, 'exports', '选课结果-ENR123.csv'))
  assert.equal(readFileSync(enrollCsvExport.data.savedPath, 'utf8'), csvEnroll)
  assert.equal(enrollCsvExport.data.summary.courseCount, 1)
  assert.equal(enrollCsvExport.data.summary.enrolledCount, 1)
  assert.equal(enrollCsvExport.data.summary.courses[0].remaining, 9)
  assert.equal(enrollCsvExport.text.includes('202601'), false, '摘要结果不泄露名单/学号')
  assert.deepEqual(mock.requests.slice(-2).map((req) => req.url), [
    '/api/enroll/systems/ENR123/admin', '/api/enroll/systems/ENR123/export.csv',
  ])
  assert.equal(mock.requests.at(-1)?.headers.authorization, 'Bearer enroll-owner-secret')

  // 非法 format 在发起任何 HTTP 请求前返回中文错误
  const beforeInvalid = mock.requests.length
  for (const bad of ['pdf', 'xls', 'json', 'csv2']) {
    const invalid = await call('collect_export_excel', { id: 'FORM12', format: bad })
    assert.equal(invalid.isError, true)
    assert.match(invalid.text, /参数 format 必须是 xlsx 或 csv 之一/)
  }
  const invalidEnroll = await call('enroll_export_excel', { id: 'ENR123', format: 'xls' })
  assert.equal(invalidEnroll.isError, true)
  assert.match(invalidEnroll.text, /参数 format 必须是 xlsx 或 csv 之一/)
  const nonStringFormat = await call('enroll_export_excel', { id: 'ENR123', format: 123 })
  assert.equal(nonStringFormat.isError, true)
  assert.match(nonStringFormat.text, /参数 format 必须是文本/)
  assert.equal(mock.requests.length, beforeInvalid, '非法 format 不应发起 HTTP 请求')
})

test('MCP 进度通知：tools/call 的 _meta.progressToken 触发按序 notifications/progress', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-mcp-progress-'))
  const csv = String.fromCharCode(0xFEFF) + '列A\r\n值1\r\n'
  const mock = await startMock((req) => {
    if (req.url === '/api/forms/FORM12/summary') {
      return { json: { summary: { formId: 'FORM12', totalRows: 1, authors: 1, columns: [] } } }
    }
    if (req.url === '/api/forms/FORM12/export.csv') {
      return { headers: { 'content-type': 'text/csv; charset=utf-8' }, raw: csv }
    }
    return { status: 404, json: { error: 'not found' } }
  })
  t.after(async () => {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const config = loadConfig({
    COLANWRITE_URL: mock.baseUrl,
    COLANWRITE_OWNER_TOKENS: JSON.stringify({ 'collect:FORM12': 'owner-secret-progress' }),
    COLANWRITE_EXPORT_DIR: join(dir, 'exports'),
  })
  const notifications: any[] = []
  let seq = 0
  const rpc = (method: string, params?: Record<string, unknown>) => handleMcpMessage(
    { jsonrpc: '2.0', id: ++seq, method, ...(params ? { params } : {}) },
    config,
    { emit: (message) => notifications.push(message) },
  ) as Promise<any>

  const response = await rpc('tools/call', {
    name: 'collect_export_excel',
    arguments: { id: 'FORM12', format: 'csv', includeSummary: true },
    _meta: { progressToken: 'progress-1' },
  })
  assert.ok(response.result)
  assert.equal(response.result.isError, undefined)
  assert.equal(notifications.length, 4)
  for (const notification of notifications) {
    assert.equal(notification.jsonrpc, '2.0')
    assert.equal(notification.method, 'notifications/progress')
    assert.equal(notification.params.progressToken, 'progress-1')
    assert.equal(notification.params.total, 4)
  }
  assert.deepEqual(notifications.map((item) => item.params.progress), [1, 2, 3, 4])
  assert.match(notifications[0].params.message, /摘要/)
  assert.match(notifications[1].params.message, /下载 CSV/)
  assert.match(notifications[2].params.message, /写入/)
  assert.match(notifications[3].params.message, /完成/)
  assert.equal(JSON.stringify(notifications).includes('owner-secret-progress'), false)

  notifications.length = 0
  const numeric = await rpc('tools/call', {
    name: 'collect_export_excel',
    arguments: { id: 'FORM12', format: 'csv' },
    _meta: { progressToken: 42 },
  })
  assert.ok(numeric.result)
  assert.deepEqual(notifications.map((item) => item.params.progress), [1, 2, 3])
  assert.deepEqual(notifications.map((item) => item.params.total), [3, 3, 3])
  assert.ok(notifications.every((item) => item.params.progressToken === 42))

  notifications.length = 0
  await rpc('tools/call', { name: 'collect_export_excel', arguments: { id: 'FORM12', format: 'csv' } })
  assert.equal(notifications.length, 0, '未提供 progressToken 时不发送进度通知')

  await rpc('tools/call', {
    name: 'collect_export_excel',
    arguments: { id: 'FORM12', format: 'csv' },
    _meta: { progressToken: { invalid: true } },
  })
  assert.equal(notifications.length, 0, '非法 progressToken 被忽略')

  notifications.length = 0
  const invalid = await rpc('tools/call', {
    name: 'collect_export_excel',
    arguments: { id: 'FORM12', format: 'pdf' },
    _meta: { progressToken: 'progress-err' },
  })
  assert.equal(invalid.result.isError, true)
  assert.equal(notifications.length, 0, '参数校验失败前不发送进度')
})

test('MCP TLS/CA：回环自签默认放宽、显式 CA 校验与缺失 CA 报错', { timeout: 25_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-mcp-tls-'))
  const certDir = join(dir, 'certs')
  mkdirSync(certDir, { recursive: true })
  let stack: Awaited<ReturnType<typeof startStack>> | undefined
  t.after(async () => {
    await stack?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await ensureTlsMaterial({
    dir: certDir,
    force: true,
    targets: { ips: ['127.0.0.1'], dns: ['localhost'] },
  })
  stack = await startStack({
    port: 0,
    tls: true,
    autoCert: false,
    certDir,
    collab: false,
    signaling: false,
    api: true,
    staticDir: null,
  })
  const address = stack.server.address() as AddressInfo
  const url = `https://127.0.0.1:${address.port}`

  const loopback = loadConfig({ COLANWRITE_URL: url })
  assert.equal(loopback.caFile, null)
  assert.equal(loopback.tlsInsecure, false)
  const health1 = await requestJson<{ ok: boolean }>(loopback, 'GET', '/api/health')
  assert.equal(health1.ok, true, '本机回环自签证书默认放宽校验（现有行为）')

  const withCa = loadConfig({ COLANWRITE_URL: url, COLANWRITE_CA_FILE: join(certDir, 'ca.pem') })
  const health2 = await requestJson<{ ok: boolean }>(withCa, 'GET', '/api/health')
  assert.equal(health2.ok, true, '显式 CA 文件可用于校验自签证书')

  const missingCa = loadConfig({ COLANWRITE_URL: url, COLANWRITE_CA_FILE: join(certDir, 'missing-ca.pem') })
  await assert.rejects(
    () => requestJson(missingCa, 'GET', '/api/health'),
    (error: unknown) => error instanceof McpHttpError && error.status === 500 &&
      error.message.includes('HTTP 500') && error.message.includes('无法读取 COLANWRITE_CA_FILE'),
  )

  const insecure = loadConfig({ COLANWRITE_URL: url, COLANWRITE_TLS_INSECURE: '1' })
  const health3 = await requestJson<{ ok: boolean }>(insecure, 'GET', '/api/health')
  assert.equal(health3.ok, true)

  const { call } = makeRpc(withCa)
  const info = await call('server_info')
  assert.equal(info.isError, false)
  assert.equal(info.data.health.ok, true)
})

test('MCP stdio：resources/prompts 响应只写 stdout 且通知静默', { timeout: 10_000 }, async () => {
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url))
  const cwd = fileURLToPath(new URL('../../..', import.meta.url))
  const child = spawn(process.execPath, ['--experimental-strip-types', entry], {
    cwd,
    env: {
      ...process.env,
      COLANWRITE_URL: 'http://127.0.0.1:9',
      COLANWRITE_OWNER_TOKENS: '{}',
      COLANWRITE_MCP_DEBUG: '0',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => { stdout += chunk })
  child.stderr.on('data', (chunk: string) => { stderr += chunk })
  const exitCode = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)))
  child.stdin.write([
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/templates/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'prompts/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'prompts/get', params: { name: 'collect_workflow' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'resources/read', params: { uri: 'colanwrite://config/summary' } }),
  ].join('\n') + '\n')
  child.stdin.end()
  assert.equal(await exitCode, 0, `stderr: ${stderr}`)
  const messages = stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as any)
  assert.equal(messages.length, 6, stdout)
  assert.deepEqual(messages.map((message) => message.id), [1, 2, 3, 4, 5, 6])
  assert.equal(typeof messages[1].result.resources, 'object')
  assert.equal(typeof messages[2].result.resourceTemplates, 'object')
  assert.equal(typeof messages[3].result.prompts, 'object')
  assert.equal(messages[4].result.messages[0].role, 'user')
  assert.equal(JSON.parse(messages[5].result.contents[0].text).adminTokenConfigured, false)
  assert.equal(stderr.trim(), '')
})
