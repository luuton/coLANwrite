import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { adminToken } from '../../server/src/adminAuth.ts'
import { startStack } from '../../server/src/stack.ts'
import { loadConfig, type McpConfig } from '../src/config.ts'
import { ensureOk } from '../src/http.ts'
import { handleMcpMessage } from '../src/protocol.ts'
import { listTools } from '../src/tools.ts'

const mcpPackageVersion = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version

/** 读取 ZIP 条目文本，兼容 STORED（方法 0）、DEFLATE（方法 8）与流式 data descriptor */
function readZipEntryTexts(buffer: Buffer): string {
  // 流式导出的条目带 data descriptor（本地头大小为 0），因此从中央目录定位条目。
  let eocd = -1
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65557); index--) {
    if (buffer.readUInt32LE(index) === 0x06054b50) { eocd = index; break }
  }
  if (eocd < 0) return ''
  const total = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  const texts: string[] = []
  for (let count = 0; count < total; count++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) break
    const method = buffer.readUInt16LE(offset + 10)
    const compSize = buffer.readUInt32LE(offset + 20)
    const nameLen = buffer.readUInt16LE(offset + 28)
    const extraLen = buffer.readUInt16LE(offset + 30)
    const commentLen = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    offset += 46 + nameLen + extraLen + commentLen
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) continue
    const localNameLen = buffer.readUInt16LE(localOffset + 26)
    const localExtraLen = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compSize
    if (dataEnd > buffer.length) continue
    const data = buffer.subarray(dataStart, dataEnd)
    if (method === 0) texts.push(data.toString('utf8'))
    else if (method === 8) texts.push(inflateRawSync(data).toString('utf8'))
  }
  return texts.join('\n')
}

test('MCP 配置加载：默认值、环境变量覆盖与错误提示', (t) => {
  const testAdminToken = ['admin', 'test'].join('-')
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-mcp-config-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const tokensFile = join(dir, 'tokens.json')
  writeFileSync(tokensFile, JSON.stringify({
    'collect:ABCDEF': 'a'.repeat(64),
    ENROLL: 'e'.repeat(64),
  }), 'utf8')
  const config = loadConfig({
    COLANWRITE_URL: 'http://example.test:8443/',
    COLANWRITE_ADMIN_TOKEN: testAdminToken,
    COLANWRITE_OWNER_TOKENS_FILE: tokensFile,
    COLANWRITE_OWNER_TOKENS: JSON.stringify({ ABCDEF: 'b'.repeat(64), 'enroll:XYZ234': 'x'.repeat(64) }),
    COLANWRITE_EXPORT_DIR: join(dir, 'exports'),
    COLANWRITE_TLS_INSECURE: 'true',
    COLANWRITE_CA_FILE: '/tmp/colanwrite-ca.pem',
    COLANWRITE_TIMEOUT_MS: '500',
  })
  assert.equal(config.baseUrl, 'http://example.test:8443')
  assert.equal(config.adminToken, testAdminToken)
  assert.equal(config.exportDir, join(dir, 'exports'))
  assert.equal(config.tlsInsecure, true)
  assert.equal(config.caFile, '/tmp/colanwrite-ca.pem')
  assert.equal(config.timeoutMs, 20000, '低于 1000ms 的超时回退默认值')
  assert.equal(config.ownerTokens['collect:ABCDEF'], 'a'.repeat(64), '文件中的 kind:id 保留')
  assert.equal(config.ownerTokens['ABCDEF'], 'b'.repeat(64), '内联短码覆盖文件短码')
  assert.equal(config.ownerTokens['enroll:XYZ234'], 'x'.repeat(64))
  assert.equal(config.ownerTokens['ENROLL'], 'e'.repeat(64))

  const defaults = loadConfig({})
  assert.equal(defaults.baseUrl, 'https://127.0.0.1:8443')
  assert.equal(defaults.adminToken, null)
  assert.equal(defaults.timeoutMs, 20000)
  assert.equal(defaults.tlsInsecure, false)
  assert.equal(defaults.caFile, null)
  assert.equal(defaults.exportDir, join(tmpdir(), 'colanwrite-exports'))
  assert.equal(loadConfig({ COLANWRITE_TIMEOUT_MS: '999999' }).timeoutMs, 120000)

  assert.throws(() => loadConfig({ COLANWRITE_URL: 'ftp://example.test' }), /只支持/)
  assert.throws(() => loadConfig({ COLANWRITE_URL: 'not a url' }), /合法 URL/)
  assert.throws(() => loadConfig({ COLANWRITE_OWNER_TOKENS: '[]' }), /JSON 对象/)
  assert.throws(() => loadConfig({ COLANWRITE_OWNER_TOKENS: '{' }), /不是合法 JSON/)
})

test('MCP HTTP 错误解析：null/数组/文本响应体不会触发未捕获 TypeError', () => {
  for (const body of ['null', '[]', '"oops"', JSON.stringify({ error: '坏请求' })]) {
    assert.throws(
      () => ensureOk({ status: 400, headers: {}, body: Buffer.from(body) }, '/api/test'),
      (error: unknown) => error instanceof Error && error.message.includes('HTTP 400'),
    )
  }
  assert.doesNotThrow(() => ensureOk({ status: 200, headers: {}, body: Buffer.alloc(0) }, '/api/test'))
})

test('MCP JSON-RPC：初始化、通知、ping、工具清单与协议错误', async () => {
  const config = loadConfig({})
  assert.equal(await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, config), null)
  assert.equal(await handleMcpMessage({ jsonrpc: '2.0', method: 'ping' }, config), null, '无 id 的消息视为通知')

  const init = await handleMcpMessage({
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' },
  }, config) as any
  assert.equal(init.jsonrpc, '2.0')
  assert.equal(init.id, 1)
  assert.equal(init.result.protocolVersion, '2025-03-26', '回显客户端协议版本')
  assert.equal(init.result.serverInfo.name, 'colanwrite-mcp')
  assert.equal(init.result.serverInfo.version, mcpPackageVersion, 'MCP 版本与 package.json 保持一致')
  assert.deepEqual(init.result.capabilities.tools, { listChanged: false })
  assert.deepEqual(init.result.capabilities.resources, { subscribe: false, listChanged: false })
  assert.deepEqual(init.result.capabilities.prompts, { listChanged: false })
  const fallbackInit = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'initialize' }, config) as any
  assert.equal(fallbackInit.result.protocolVersion, '2025-06-18')
  const unsupportedInit = await handleMcpMessage({
    jsonrpc: '2.0', id: 20, method: 'initialize', params: { protocolVersion: '1999-01-01' },
  }, config) as any
  assert.equal(unsupportedInit.result.protocolVersion, '2025-06-18', '不支持的协议版本回落到最新版本')

  const ping = await handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'ping' }, config) as any
  assert.deepEqual(ping, { jsonrpc: '2.0', id: 3, result: {} })

  const listed = await handleMcpMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' }, config) as any
  const names = listed.result.tools.map((tool: { name: string }) => tool.name)
  assert.deepEqual(names, listTools().map((tool) => tool.name))
  assert.equal(names.length >= 30, true)
  for (const expected of [
    'server_info', 'join_resolve', 'owned_resources', 'admin_overview', 'room_create', 'collect_create', 'collect_export_excel',
    'enroll_create', 'enroll_schedule_close', 'enroll_configure_student_id', 'enroll_enroll', 'enroll_export_excel',
  ]) {
    assert.equal(names.includes(expected), true, `缺少工具 ${expected}`)
  }
  const owned = listed.result.tools.find((tool: { name: string }) => tool.name === 'owned_resources')
  assert.equal(owned.annotations.readOnlyHint, true)
  assert.deepEqual(Object.keys(owned.inputSchema.properties).sort(), ['kind'])
  const exported = listed.result.tools.find((tool: { name: string }) => tool.name === 'collect_export_excel')
  assert.equal(exported.inputSchema.type, 'object')
  assert.deepEqual(Object.keys(exported.inputSchema.properties).sort(), ['format', 'id', 'includeSummary', 'ownerToken', 'savePath'])
  assert.deepEqual(exported.inputSchema.required, ['id'])
  for (const tool of listed.result.tools) {
    assert.equal(tool.inputSchema.type, 'object')
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.description.length > 0, true)
  }

  const resourcesListed = await handleMcpMessage({ jsonrpc: '2.0', id: 5, method: 'resources/list' }, config) as any
  assert.equal(resourcesListed.result.resources.length >= 4, true)
  const unknown = await handleMcpMessage({ jsonrpc: '2.0', id: 51, method: 'no/such/method' }, config) as any
  assert.equal(unknown.error.code, -32601)
  const invalidRequest = await handleMcpMessage({ id: 6, method: 'ping' }, config) as any
  assert.equal(invalidRequest.error.code, -32600)
  const invalidFrame = await handleMcpMessage(null, config) as any
  assert.equal(invalidFrame.error.code, -32600)
  assert.equal(invalidFrame.id, null)
  const missingName = await handleMcpMessage({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} }, config) as any
  assert.equal(missingName.error.code, -32602)

  const unknownTool = await handleMcpMessage({
    jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} },
  }, config) as any
  assert.equal(unknownTool.result.isError, true)
  assert.match(unknownTool.result.content[0].text, /未知工具/)
  const badArgs = await handleMcpMessage({
    jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'server_info', arguments: 'oops' },
  }, config) as any
  assert.equal(badArgs.result.isError, true)
  assert.match(badArgs.result.content[0].text, /工具参数必须是对象/)
})

test('MCP 工具端到端：房间、收集表、选课规则、选课与 Excel 导出', { timeout: 30_000 }, async (t) => {
  t.mock.method(console, 'log', () => {})
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-mcp-e2e-'))
  const stack = await startStack({
    port: 0, tls: false, collab: true, signaling: false, api: true, staticDir: null,
    enrollFile: join(dir, 'enroll.json'), formsFile: join(dir, 'forms.json'),
  })
  t.after(async () => {
    await stack.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const address = stack.server.address() as AddressInfo
  const base = `http://127.0.0.1:${address.port}`
  const config: McpConfig = {
    baseUrl: base,
    adminToken: adminToken(),
    ownerTokens: {},
    exportDir: join(dir, 'exports'),
    tlsInsecure: false,
    caFile: null,
    timeoutMs: 10_000,
  }
  let rpcId = 0
  const rpc = async (method: string, params?: Record<string, unknown>): Promise<any> => {
    rpcId += 1
    return handleMcpMessage({ jsonrpc: '2.0', id: rpcId, method, ...(params ? { params } : {}) }, config)
  }
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await rpc('tools/call', { name, arguments: args })
    assert.ok(response?.result, `${name} 缺少 result：${JSON.stringify(response)}`)
    const text = response.result.content[0].text as string
    let parsed: any
    try { parsed = JSON.parse(text) } catch { parsed = text }
    return { isError: response.result.isError === true, text, data: parsed }
  }
  const ok = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args)
    if (result.isError) throw new Error(`${name} 调用失败：${result.text}`)
    return result.data
  }
  const isErrorWith = async (name: string, args: Record<string, unknown>, pattern: RegExp) => {
    const result = await call(name, args)
    assert.equal(result.isError, true, `${name} 应返回错误：${result.text}`)
    assert.match(result.text, pattern)
    return result
  }

  const server = await ok('server_info')
  assert.equal(server.info.capabilities.forms, true)
  assert.equal(server.info.capabilities.enroll, true)
  assert.equal(server.health.ok, true)

  // 房间：创建、查询、解析、改名、关闭
  const room = await ok('room_create', { title: 'MCP 房间' })
  assert.match(room.code, /^[A-Z0-9]{6}$/)
  assert.match(room.ownerToken, /^[0-9a-f]{64}$/)
  config.ownerTokens[`room:${room.code}`] = room.ownerToken
  const roomInfo = await ok('room_get', { code: room.code })
  assert.equal(roomInfo.title, 'MCP 房间')
  const joined = await ok('join_resolve', { code: room.code.toLowerCase() })
  assert.equal(joined.kind, 'room')
  const renamed = await ok('room_rename', { code: room.code, title: 'MCP 改名房间' })
  assert.equal(renamed.title, 'MCP 改名房间')
  const closedRoom = await ok('room_close', { code: room.code })
  assert.equal(closedRoom.ok, true)
  await isErrorWith('room_rename', { code: room.code, title: '不能改' }, /已关闭/)

  // 收集表：创建、配置 ownerToken 映射、公开读取、提交、汇总、开放分片、导出
  const collectColumns = [
    { label: '姓名', type: 'text', required: true },
    { label: '人数', type: 'number' },
    { label: '方式', type: 'select', options: ['现场', '线上'] },
    { label: '时间', type: 'time' },
  ]
  const collectCreated = await ok('collect_create', { title: 'MCP 收集表', columns: collectColumns })
  const formId = collectCreated.form.id as string
  const collectOwner = collectCreated.ownerToken as string
  assert.match(formId, /^[A-Z0-9]{6}$/)
  assert.match(collectOwner, /^[0-9a-f]{64}$/)
  config.ownerTokens[`collect:${formId}`] = collectOwner
  const publicForm = await ok('collect_public_get', { id: formId })
  assert.equal(publicForm.form.title, 'MCP 收集表')
  assert.equal('shardCount' in publicForm.form, false)
  const collectDef = await ok('collect_get', { id: formId })
  assert.equal(collectDef.form.id, formId)
  const collectDefLower = await ok('collect_get', { id: formId.toLowerCase() })
  assert.equal(collectDefLower.form.id, formId, '短码大小写不敏感，映射键查找也兼容大写短码')
  const collectJoined = await ok('join_resolve', { code: formId })
  assert.equal(collectJoined.kind, 'collect')

  const submitted = await ok('collect_submit', {
    id: formId,
    answers: { c1: '张三', c2: '3', c3: '现场', c4: '2026-12-17T09:30' },
    author: '张三',
  })
  assert.equal(submitted.ok, true)
  assert.match(submitted.responseId, /^[0-9a-f-]{36}$/)
  await ok('collect_submit', {
    id: formId,
    answers: { c1: '李四', c2: '5', c3: '线上', c4: '2026-12-17T10:00' },
    author: '李四',
  })
  await isErrorWith('collect_submit', { id: formId, answers: { c2: '3' } }, /缺少必填|必填|400/)

  const summary = await ok('collect_summary', { id: formId })
  assert.equal(summary.summary.totalRows, 2)
  assert.equal(summary.summary.authors, 2)
  assert.equal(summary.summary.columns[0].filled, 2)
  assert.equal(summary.summary.columns[1].sum, 8)
  assert.deepEqual(summary.summary.columns[2].counts, { 现场: 1, 线上: 1 })
  await isErrorWith('collect_summary', { id: formId, ownerToken: '0'.repeat(64) }, /403|凭证无效/)

  const shardsBefore = await ok('collect_shards', { id: formId })
  assert.equal(shardsBefore.shardCount, 1)
  assert.equal(shardsBefore.shards[0].rows, 2)
  const opened = await ok('collect_open_next_shard', { id: formId, afterIndex: 0 })
  assert.deepEqual(opened, { index: 1, shardCount: 2, created: true })
  const shardsAfter = await ok('collect_shards', { id: formId })
  assert.equal(shardsAfter.shardCount, 2)
  assert.equal(shardsAfter.shards[1].index, 1)

  const exportDefault = await ok('collect_export_excel', { id: formId })
  assert.deepEqual(Object.keys(exportDefault).sort(), ['bytes', 'filename', 'savedPath'], '默认导出结果保持向后兼容的三字段形状')
  assert.equal(exportDefault.savedPath, join(dir, 'exports', exportDefault.filename))
  assert.equal(exportDefault.filename.startsWith(`收集表-${formId}-`), true)
  assert.equal(exportDefault.filename.endsWith('.xlsx'), true)
  const collectBytes = readFileSync(exportDefault.savedPath)
  assert.equal(collectBytes.length, exportDefault.bytes)
  assert.deepEqual([...collectBytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  assert.equal(collectBytes.length > 4000, true)
  const collectArchive = readZipEntryTexts(collectBytes)
  assert.equal(collectArchive.includes('填写数据'), true)
  assert.equal(collectArchive.includes('统计汇总'), true)
  assert.equal(collectArchive.includes('选项统计'), true)
  assert.equal(collectArchive.includes('张三'), true)
  assert.equal(collectArchive.includes('李四'), true)
  assert.equal(collectArchive.includes('现场'), true)

  // 显式指定文件保存路径；错误凭证由工具返回 isError
  const customPath = join(dir, 'custom-collect.xlsx')
  const exportCustom = await ok('collect_export_excel', { id: formId, savePath: customPath })
  assert.equal(exportCustom.savedPath, customPath)
  assert.deepEqual([...readFileSync(customPath).subarray(0, 2)], [0x50, 0x4b])
  const exportAgain = await ok('collect_export_excel', { id: formId })
  assert.equal(exportAgain.savedPath, exportDefault.savedPath, '默认导出目录内同名文件允许覆盖')
  const outsidePath = join(dir, 'outside.txt')
  writeFileSync(outsidePath, 'keep-me', 'utf8')
  await isErrorWith('collect_export_excel', { id: formId, savePath: outsidePath }, /目标文件已存在/)
  assert.equal(readFileSync(outsidePath, 'utf8'), 'keep-me', '不允许覆盖导出目录之外已有的文件')
  await isErrorWith('collect_export_excel', { id: formId, ownerToken: '0'.repeat(64) }, /403/)
  await isErrorWith('collect_export_excel', { id: formId, includeSummary: 'yes' }, /布尔值/)

  const collectExportSummary = await ok('collect_export_excel', { id: formId, includeSummary: true })
  assert.equal(collectExportSummary.summary.totalRows, 2)
  assert.equal(collectExportSummary.summary.authors, 2)
  assert.equal(collectExportSummary.summary.columnCount, 4)
  assert.equal(collectExportSummary.summary.columns[0].filled, 2)
  const collectSummaryText = JSON.stringify(collectExportSummary)
  assert.equal(collectSummaryText.includes('张三'), false, '摘要不泄露填写人/内容')
  assert.equal(collectSummaryText.includes('李四'), false)
  assert.equal(collectSummaryText.includes('base64'), false)
  assert.equal(readFileSync(collectExportSummary.savedPath).subarray(0, 2).toString('latin1').startsWith('PK'), true)

  // 选课系统：创建（默认未开始）、定时设置/取消、规则配置、开始、识别与选课
  const enrollCreated = await ok('enroll_create', {
    title: 'MCP 选课',
    courses: [{ id: 'c1', title: '课程一', capacity: 2 }],
  })
  const systemId = enrollCreated.system.id as string
  const enrollOwner = enrollCreated.ownerToken as string
  assert.match(systemId, /^[A-Z0-9]{6}$/)
  assert.match(enrollOwner, /^[0-9a-f]{64}$/)
  assert.equal(enrollCreated.system.phase, 'pending')
  config.ownerTokens[`enroll:${systemId}`] = enrollOwner
  const enrollJoined = await ok('join_resolve', { code: systemId })
  assert.equal(enrollJoined.kind, 'enroll')
  const pendingPublic = await ok('enroll_public_get', { id: systemId })
  assert.equal(pendingPublic.state.system.phase, 'pending')
  assert.equal(pendingPublic.state.viewer, null)

  const scheduledAt = Date.now() + 60_000
  const scheduled = await ok('enroll_schedule_start', { id: systemId, startAt: scheduledAt })
  assert.equal(scheduled.system.startAt, scheduledAt)
  const unscheduled = await ok('enroll_schedule_start', { id: systemId, startAt: null })
  assert.equal(unscheduled.system.startAt, null)
  const scheduledCloseAt = Date.now() + 120_000
  const scheduledClose = await ok('enroll_schedule_close', { id: systemId, closeAt: scheduledCloseAt })
  assert.equal(scheduledClose.system.closeAt, scheduledCloseAt)
  const unscheduledClose = await ok('enroll_schedule_close', { id: systemId, closeAt: null })
  assert.equal(unscheduledClose.system.closeAt, null)
  await isErrorWith('enroll_schedule_close', { id: systemId, closeAt: 'soon' }, /closeAt/)

  await isErrorWith('enroll_configure_student_id', { id: systemId, pattern: '(a+)+' }, /400|嵌套/)
  const configured = await ok('enroll_configure_student_id', {
    id: systemId, pattern: '^[0-9]{6}$', hint: '请输入 6 位数字学号',
  })
  assert.equal(configured.system.studentIdPattern, '^[0-9]{6}$')
  assert.equal(configured.system.studentIdHint, '请输入 6 位数字学号')
  const publicWithRule = await ok('enroll_public_get', { id: systemId })
  assert.equal(publicWithRule.state.system.studentIdPattern, '^[0-9]{6}$')
  assert.equal(publicWithRule.state.system.studentIdHint, '请输入 6 位数字学号')

  const started = await ok('enroll_start', { id: systemId })
  assert.equal(started.system.phase, 'open')
  await isErrorWith('enroll_identify', { id: systemId, studentId: 'S001' }, /6 位数字学号/)
  const identified = await ok('enroll_identify', { id: systemId, studentId: '202601', displayName: '王五' })
  assert.equal(identified.ok, true)
  const identityToken = identified.identityToken as string
  assert.equal(identified.identity.studentId, '202601')
  assert.equal(identified.identity.displayName, '王五')

  const enrolled = await ok('enroll_enroll', {
    id: systemId, courseId: 'c1', identityToken, nonce: 'mcp_nonce_0001',
  })
  assert.equal(enrolled.ok, true)
  assert.equal(enrolled.courseId, 'c1')
  assert.equal(enrolled.seat, 1)
  const replay = await ok('enroll_enroll', {
    id: systemId, courseId: 'c1', identityToken, nonce: 'mcp_nonce_0001',
  })
  assert.equal(replay.ok, true)
  assert.equal(replay.seat, 1)
  const viewerPublic = await ok('enroll_public_get', { id: systemId, identityToken })
  assert.equal(viewerPublic.state.viewer.studentId, '202601')
  assert.deepEqual(viewerPublic.state.viewer.enrolled, [{ courseId: 'c1', seat: 1 }])

  const added = await ok('enroll_add_course', { id: systemId, courseId: 'c2', title: '课程二', capacity: 1 })
  assert.equal(added.course.id, 'c2')
  const updatedCourse = await ok('enroll_update_course', {
    id: systemId, courseId: 'c2', title: '课程二改', capacity: 2,
  })
  assert.equal(updatedCourse.course.title, '课程二改')
  assert.equal(updatedCourse.course.capacity, 2)
  const removedCourse = await ok('enroll_remove_course', { id: systemId, courseId: 'c2' })
  assert.equal(removedCourse.ok, true)

  const dropped = await ok('enroll_drop', {
    id: systemId, courseId: 'c1', identityToken, nonce: 'mcp_nonce_0002',
  })
  assert.equal(dropped.ok, true)
  const reEnrolled = await ok('enroll_enroll', {
    id: systemId, courseId: 'c1', identityToken, nonce: 'mcp_nonce_0003',
  })
  assert.equal(reEnrolled.ok, true)
  assert.equal(reEnrolled.seat, 1)

  const adminState = await ok('enroll_admin_get', { id: systemId })
  assert.deepEqual(adminState.state.courses[0].roster, ['202601'])
  assert.equal(adminState.state.system.studentIdPattern, '^[0-9]{6}$')
  await isErrorWith('enroll_admin_get', { id: systemId, ownerToken: '0'.repeat(64) }, /403/)

  const enrollExport = await ok('enroll_export_excel', { id: systemId })
  assert.deepEqual(Object.keys(enrollExport).sort(), ['bytes', 'filename', 'savedPath'])
  assert.equal(enrollExport.savedPath, join(dir, 'exports', enrollExport.filename))
  assert.equal(enrollExport.filename, `选课结果-${systemId}.xlsx`)
  const enrollBytes = readFileSync(enrollExport.savedPath)
  assert.equal(enrollBytes.length, enrollExport.bytes)
  assert.deepEqual([...enrollBytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  const enrollArchive = readZipEntryTexts(enrollBytes)
  assert.equal(enrollArchive.includes('系统信息'), true)
  assert.equal(enrollArchive.includes('课程汇总'), true)
  assert.equal(enrollArchive.includes('选课名单'), true)
  assert.equal(enrollArchive.includes('202601'), true)
  assert.equal(enrollArchive.includes('课程一'), true)

  const enrollExportSummary = await ok('enroll_export_excel', { id: systemId, includeSummary: true })
  assert.equal(enrollExportSummary.summary.courseCount, 1)
  assert.equal(enrollExportSummary.summary.enrolledCount, 1)
  assert.equal(enrollExportSummary.summary.totalCapacity, 2)
  assert.equal(enrollExportSummary.summary.courses[0].enrolled, 1)
  assert.equal(enrollExportSummary.summary.courses[0].remaining, 1)
  const enrollSummaryText = JSON.stringify(enrollExportSummary)
  assert.equal(enrollSummaryText.includes('202601'), false, '摘要不泄露学生标识或名单')
  assert.equal(enrollSummaryText.includes('roster'), false)
  assert.equal(enrollSummaryText.includes('allowedStudentIds'), false)
  assert.equal(enrollSummaryText.includes('base64'), false)

  const closed = await ok('enroll_close', { id: systemId })
  assert.equal(closed.system.phase, 'closed')

  // 只读资源发现：仅凭已配置 ownerTokens 列出可管理资源，绝不返回令牌
  const owned = await ok('owned_resources')
  assert.equal(owned.count, 3)
  const ownedByCode = new Map(owned.resources.map((item: { code: string }) => [item.code, item]))
  const ownRoom = ownedByCode.get(room.code) as any
  assert.equal(ownRoom.kind, 'room')
  assert.equal(ownRoom.title, 'MCP 改名房间')
  assert.equal(ownRoom.state, 'closed')
  assert.equal(ownRoom.hasCredential, true)
  assert.equal(ownRoom.available, true)
  const ownCollect = ownedByCode.get(formId) as any
  assert.equal(ownCollect.kind, 'collect')
  assert.equal(ownCollect.title, 'MCP 收集表')
  assert.equal(ownCollect.hasCredential, true)
  assert.equal(ownCollect.available, true)
  const ownEnroll = ownedByCode.get(systemId) as any
  assert.equal(ownEnroll.kind, 'enroll')
  assert.equal(ownEnroll.title, 'MCP 选课')
  assert.equal(ownEnroll.state, 'closed')
  assert.equal(ownEnroll.hasCredential, true)
  const ownedText = JSON.stringify(owned)
  for (const secret of [room.ownerToken, collectOwner, enrollOwner, config.adminToken!]) {
    assert.equal(ownedText.includes(secret), false, 'owned_resources 不得包含任何令牌值')
  }
  const ownedCollectOnly = await ok('owned_resources', { kind: 'collect' })
  assert.equal(ownedCollectOnly.count, 1)
  assert.equal(ownedCollectOnly.resources[0].code, formId)
  await isErrorWith('owned_resources', { kind: 'xlsx' }, /kind 必须是/)

  // 管理端：总览、缺少令牌报错、清理房间/收集表/选课系统
  const overview = await ok('admin_overview')
  assert.equal(overview.rooms.some((r: { code: string }) => r.code === room.code), true)
  assert.equal(overview.collectForms.some((f: { id: string }) => f.id === formId), true)
  assert.equal(overview.enrollSystems.some((s: { id: string }) => s.id === systemId), true)
  assert.equal(overview.stats.collectForms >= 1, true)
  assert.equal(overview.stats.enrollSystems >= 1, true)
  const savedAdmin = config.adminToken
  config.adminToken = null
  await isErrorWith('admin_overview', {}, /缺少管理令牌/)
  config.adminToken = savedAdmin

  const removedRoom = await ok('admin_delete_room', { code: room.code })
  assert.equal(removedRoom.ok, true)
  const removedCollect = await ok('admin_delete_collect', { id: formId })
  assert.equal(removedCollect.ok, true)
  assert.equal(removedCollect.id, formId)
  await isErrorWith('collect_public_get', { id: formId }, /404|不存在/)
  const removedEnroll = await ok('admin_delete_enroll', { id: systemId })
  assert.equal(removedEnroll.ok, true)
  assert.equal(removedEnroll.id, systemId)
  await isErrorWith('enroll_public_get', { id: systemId }, /404|不存在/)
})

test('MCP stdio 入口：逐行 JSON-RPC、通知静默、错误码与正常退出', { timeout: 10_000 }, async () => {
  const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url))
  const cwd = fileURLToPath(new URL('../../..', import.meta.url))
  const child = spawn(process.execPath, ['--experimental-strip-types', entry], {
    cwd,
    env: { ...process.env, COLANWRITE_URL: 'http://127.0.0.1:9', COLANWRITE_OWNER_TOKENS: '{}' },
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
    'not-json',
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } }),
  ].join('\n') + '\n')
  child.stdin.end()
  assert.equal(await exitCode, 0, `stderr: ${stderr}`)
  const messages = stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(messages.length, 5, stdout)
  assert.equal(messages[0].id, null)
  assert.equal(messages[0].error.code, -32700)
  assert.equal(messages[1].id, 1)
  assert.equal(messages[1].result.serverInfo.name, 'colanwrite-mcp')
  assert.equal(messages[2].id, 2)
  assert.deepEqual(messages[2].result, {})
  assert.equal(messages[3].id, 3)
  assert.equal(messages[3].result.tools.length >= 30, true)
  assert.equal(messages[4].id, 4)
  assert.equal(messages[4].result.isError, true)
  assert.match(messages[4].result.content[0].text, /未知工具/)
  // 未设置 COLANWRITE_MCP_DEBUG 时 stderr 不应输出内容，避免污染 MCP 日志
  assert.equal(stderr.trim(), '')
})
