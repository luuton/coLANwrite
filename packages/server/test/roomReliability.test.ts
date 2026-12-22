import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import type { FeatureApiContext } from '../src/feature-api.ts'

// DATA_DIR 在模块加载时读取。所有测试只使用临时目录，避免触碰实际服务数据。
const dir = mkdtempSync(join(tmpdir(), 'colanwrite-room-reliability-'))
const previousDir = process.env['COLANWRITE_DATA_DIR']
process.env['COLANWRITE_DATA_DIR'] = dir
after(() => {
  rmSync(dir, { recursive: true, force: true })
  if (previousDir === undefined) delete process.env['COLANWRITE_DATA_DIR']
  else process.env['COLANWRITE_DATA_DIR'] = previousDir
})

const { startStack } = await import('../src/stack.ts')
const { registry } = await import('../src/room.ts')
const { adminToken } = await import('../src/adminAuth.ts')
const { createFeatureGuards } = await import('../src/rateLimit.ts')
const { createFeatureApiContext } = await import('../src/feature-api.ts')

registry.enablePersistence(join(dir, 'rooms.json'))

const require = createRequire(import.meta.url)
const { HocuspocusProvider } = require('@hocuspocus/provider') as typeof import('@hocuspocus/provider')
const Y = require('yjs') as typeof import('yjs')

async function waitFor(check: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function startApp(t: TestContext, options: { collab?: boolean; featureContext?: FeatureApiContext } = {}) {
  t.mock.method(console, 'log', () => {})
  const stack = await startStack({
    port: 0,
    tls: false,
    collab: options.collab ?? true,
    signaling: false,
    api: true,
    staticDir: null,
    enrollFile: null,
    formsFile: null,
    auditFile: null,
    exportJobsDir: null,
    ...(options.featureContext ? { featureContext: options.featureContext } : {}),
  })
  const addr = stack.server.address() as AddressInfo
  return {
    stack,
    base: `http://127.0.0.1:${addr.port}`,
    wsBase: `ws://127.0.0.1:${addr.port}`,
    admin: adminToken(),
  }
}

async function jsonReq(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
  headers?: Record<string, string>,
): Promise<{ status: number; body: any; headers: Headers }> {
  const initHeaders: Record<string, string> = { ...(headers ?? {}) }
  if (body !== undefined) initHeaders['Content-Type'] = 'application/json'
  if (token) initHeaders['Authorization'] = `Bearer ${token}`
  const res = await fetch(base + path, {
    method,
    headers: Object.keys(initHeaders).length > 0 ? initHeaders : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers }
}

test('管理端删除在线房间：拒绝旧连接写入、卸载活跃文档且待处理落盘不会复活 .ydoc', { timeout: 20_000 }, async (t) => {
  const app = await startApp(t)
  const clients: Array<{ provider: InstanceType<typeof HocuspocusProvider>; doc: InstanceType<typeof Y.Doc> }> = []
  t.after(async () => {
    for (const { provider, doc } of clients) {
      try { provider.destroy() } catch { /* 已被服务端断开 */ }
      try { doc.destroy() } catch { /* 忽略清理失败 */ }
    }
    await app.stack.close()
  })

  const created = await jsonReq(app.base, 'POST', '/api/rooms', { title: '在线删除测试' })
  assert.equal(created.status, 201)
  const code = created.body.code as string
  const file = join(dir, `${encodeURIComponent(code)}.ydoc`)

  const doc = new Y.Doc()
  const provider = new HocuspocusProvider({
    url: `${app.wsBase}/collab`, name: code, document: doc, token: '',
  })
  clients.push({ provider, doc })
  await new Promise<void>((resolve, reject) => {
    if (provider.synced) { resolve(); return }
    const timer = setTimeout(() => reject(new Error('等待协同同步超时')), 4000)
    provider.on('synced', () => { clearTimeout(timer); resolve() })
  })
  const collab = app.stack.collab!
  const serverDoc = collab.activeDocument(code)
  assert.ok(serverDoc)

  doc.getText('body').insert(0, '初始内容')
  await waitFor(() => existsSync(file), '首次落盘')

  // 删除前立刻再编辑一次，让保存落在防抖/待处理队列中；随后马上删除。
  const received = new Promise<void>((resolve) => serverDoc.once('update', () => resolve()))
  doc.getText('body').insert(0, '待处理修改')
  await received

  const removed = await jsonReq(app.base, 'DELETE', `/api/admin/rooms/${code}`, undefined, app.admin)
  assert.equal(removed.status, 200)
  assert.equal(removed.body.ok, true)
  assert.equal(removed.body.fileRemoved, true)
  assert.equal(registry.has(code), false)
  assert.equal(collab.activeDocument(code), undefined, '活跃文档应已卸载')
  assert.equal(existsSync(file), false, '删除后 .ydoc 应立即不存在')

  // 等待防抖窗口并主动刷新待处理写入，已删除文件不能被卸载/延迟保存写回。
  await new Promise((resolve) => setTimeout(resolve, 300))
  await collab.instance.hocuspocus.flushPendingStores()
  assert.equal(existsSync(file), false, '待处理落盘不得复活 .ydoc')

  // 旧连接继续提交修改也不能重新建立文档或写回文件。
  try { doc.getText('body').insert(0, '删除后写入') } catch { /* 连接已关闭 */ }
  await new Promise((resolve) => setTimeout(resolve, 150))
  await collab.instance.hocuspocus.flushPendingStores()
  assert.equal(collab.activeDocument(code), undefined)
  assert.equal(existsSync(file), false, '旧连接不得把已删除文档写回磁盘')
})

test('删除房间中途失败时回滚注册表并保留原文件以便恢复或重试', { timeout: 15_000 }, async (t) => {
  const app = await startApp(t)
  t.after(() => app.stack.close())

  const created = await jsonReq(app.base, 'POST', '/api/rooms', { title: '删除失败回滚' })
  assert.equal(created.status, 201)
  const code = created.body.code as string
  const file = join(dir, `${encodeURIComponent(code)}.ydoc`)
  // 用目录占住目标路径，使 unlink 在 Windows/POSIX 都稳定失败。
  mkdirSync(file)
  writeFileSync(join(file, 'keep.txt'), 'keep')

  const removed = await jsonReq(app.base, 'DELETE', `/api/admin/rooms/${code}`, undefined, app.admin)
  assert.equal(removed.status, 503)
  assert.equal(registry.has(code), true, '删除失败必须恢复房间记录')
  assert.equal(registry.get(code)!.title, '删除失败回滚')
  assert.ok(registry.get(code)!.ownerHash, '创建者归属必须保留')
  assert.equal(existsSync(file), true, '删除失败必须保留原路径以便重试')
  const saved = JSON.parse(readFileSync(join(dir, 'rooms.json'), 'utf8')) as { rooms: Array<{ code: string }> }
  assert.ok(saved.rooms.some((room) => room.code === code), 'rooms.json 应恢复该房间')
  const lookup = await jsonReq(app.base, 'GET', `/api/rooms/${code}`)
  assert.equal(lookup.status, 200)
})

test('损坏 .ydoc 读取 fail-closed，拒绝加载并保留原文件不被覆盖', { timeout: 15_000 }, async (t) => {
  const app = await startApp(t)
  t.after(() => app.stack.close())

  const created = await jsonReq(app.base, 'POST', '/api/rooms', { title: '损坏文档' })
  assert.equal(created.status, 201)
  const code = created.body.code as string
  const file = join(dir, `${encodeURIComponent(code)}.ydoc`)
  const corrupt = Buffer.from([0xff, 0x00, 0x01])
  writeFileSync(file, corrupt)

  const collab = app.stack.collab!
  const hocuspocus = collab.instance.hocuspocus
  let rejected = false
  try {
    const connection = await hocuspocus.openDirectConnection(code, {})
    await connection.disconnect()
  } catch {
    rejected = true
  }
  assert.equal(rejected, true, '损坏文件必须拒绝加载而不是当作空文档')
  assert.equal(collab.activeDocument(code), undefined)
  await hocuspocus.flushPendingStores()
  assert.deepEqual(readFileSync(file), corrupt, '损坏原文件必须原样保留')

  // 再次尝试仍拒绝，且文件字节不变。
  let rejectedAgain = false
  try {
    const connection = await hocuspocus.openDirectConnection(code, {})
    await connection.disconnect()
  } catch {
    rejectedAgain = true
  }
  assert.equal(rejectedAgain, true)
  assert.deepEqual(readFileSync(file), corrupt)
})

test('房间创建复用 create 按 requestIp 限流并返回 429 与 Retry-After', { timeout: 15_000 }, async (t) => {
  const previous = process.env['COLANWRITE_TRUSTED_PROXIES']
  process.env['COLANWRITE_TRUSTED_PROXIES'] = '127.0.0.1'
  t.after(() => {
    if (previous === undefined) delete process.env['COLANWRITE_TRUSTED_PROXIES']
    else process.env['COLANWRITE_TRUSTED_PROXIES'] = previous
  })
  const featureContext = createFeatureApiContext()
  featureContext.guards = createFeatureGuards({ env: {}, limitsPerMinute: { create: 2 } })
  const app = await startApp(t, { collab: false, featureContext })
  t.after(() => app.stack.close())

  const create = (ip: string) => jsonReq(app.base, 'POST', '/api/rooms', { title: '限流房间' }, undefined, {
    'X-Forwarded-For': ip,
  })
  assert.equal((await create('203.0.113.10')).status, 201)
  assert.equal((await create('203.0.113.10')).status, 201)
  const limited = await create('203.0.113.10')
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers.get('retry-after')) >= 1)
  assert.ok(limited.body.error)
  // 不同 requestIp 使用独立令牌桶。
  assert.equal((await create('203.0.113.11')).status, 201)
})
