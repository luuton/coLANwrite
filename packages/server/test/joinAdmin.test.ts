import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'
import type * as YTypes from 'yjs'
import type { CollectForm } from '@colanwrite/shared/collect'
import type { EnrollSystem } from '@colanwrite/shared/enroll'

const dir = mkdtempSync(join(tmpdir(), 'colanwrite-join-admin-'))
const previousDir = process.env['COLANWRITE_DATA_DIR']
process.env['COLANWRITE_DATA_DIR'] = dir
const { startStack } = await import('../src/stack.ts')
const { adminToken } = await import('../src/adminAuth.ts')
import { RoomRegistry } from '../src/room.ts'
import { CollectService, CollectLimitError } from '../src/forms.ts'
import { EnrollService, EnrollConflictError } from '../src/enroll.ts'

const require = createRequire(import.meta.url)
const { HocuspocusProvider } = require('@hocuspocus/provider') as typeof import('@hocuspocus/provider')
const Y = require('yjs') as typeof import('yjs')

const FORM_INPUT = {
  title: '后台管理收集表',
  columns: [
    { label: '姓名', type: 'text', required: true },
    { label: '人数', type: 'number' },
  ],
}

async function startApp(t: { mock: { method: Function } }) {
  t.mock.method(console, 'log', () => {})
  const stack = await startStack({
    port: 0, tls: false, collab: true, signaling: false, api: true, staticDir: null,
    enrollFile: join(dir, 'enroll.json'), formsFile: join(dir, 'forms.json'),
  })
  const addr = stack.server.address() as AddressInfo
  const port = addr.port
  return {
    stack,
    base: `http://127.0.0.1:${port}`,
    wsBase: `ws://127.0.0.1:${port}`,
    admin: adminToken(),
  }
}

async function jsonReq(
  base: string, method: string, path: string, body?: unknown, token?: string,
): Promise<{ status: number; body: any }> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers['Authorization'] = `Bearer ${token}`
  const res = await fetch(base + path, {
    method,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

async function waitFor(check: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待条件超时')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test.after(() => {
  rmSync(dir, { recursive: true, force: true })
  if (previousDir === undefined) delete process.env['COLANWRITE_DATA_DIR']
  else process.env['COLANWRITE_DATA_DIR'] = previousDir
})

test('统一短码解析：房间/收集表/选课系统可由同一加入入口区分，后台删除会清理资源', { timeout: 20_000 }, async (t) => {
  const app = await startApp(t)
  const clients: Array<{ provider: InstanceType<typeof HocuspocusProvider>; doc: InstanceType<typeof Y.Doc> }> = []
  t.after(async () => {
    for (const { provider, doc } of clients) {
      provider.destroy()
      doc.destroy()
    }
    await app.stack.close()
  })

  // 统一短码分配避开其他命名空间（服务层直接验证）
  const guardedRoom = new RoomRegistry()
  assert.equal(guardedRoom.allocate(undefined, null, null, () => true), null)
  assert.throws(() => new CollectService({ codeTaken: () => true }).create(FORM_INPUT, 'a'.repeat(64)), CollectLimitError)
  assert.throws(() => new EnrollService({ codeTaken: () => true }).createSystem({ title: '被占用' }, 'b'.repeat(64)), EnrollConflictError)

  // 文档房间：公开 / 口令 / 已关闭
  const publicRoom = await jsonReq(app.base, 'POST', '/api/rooms', { title: '统一入口公开房' })
  assert.equal(publicRoom.status, 201)
  const publicJoin = await jsonReq(app.base, 'GET', `/api/join/${publicRoom.body.code}`)
  assert.deepEqual(publicJoin.body, {
    kind: 'room', roomKind: 'doc', code: publicRoom.body.code, title: '统一入口公开房', hasPassword: false, closed: false,
  })

  // 电子表格房间：创建、加入入口、查询、列表与后台均携带 kind
  const sheetRoom = await jsonReq(app.base, 'POST', '/api/rooms', { title: '统一入口表格房', kind: 'sheet' })
  assert.equal(sheetRoom.status, 201)
  assert.equal(sheetRoom.body.kind, 'sheet')
  const sheetJoin = await jsonReq(app.base, 'GET', `/api/join/${sheetRoom.body.code}`)
  assert.deepEqual(sheetJoin.body, {
    kind: 'room', roomKind: 'sheet', code: sheetRoom.body.code, title: '统一入口表格房', hasPassword: false, closed: false,
  })
  const sheetDetail = await jsonReq(app.base, 'GET', `/api/rooms/${sheetRoom.body.code}`)
  assert.equal(sheetDetail.status, 200)
  assert.equal(sheetDetail.body.kind, 'sheet')
  const sheetList = await jsonReq(app.base, 'GET', '/api/rooms')
  assert.equal(sheetList.body.rooms.find((r: { code: string }) => r.code === sheetRoom.body.code).kind, 'sheet')

  // 不公开房间：创建时返回标记，不出现在公开列表与局域网通告数据源，仍可按短码查询和加入
  const unlistedRoom = await jsonReq(app.base, 'POST', '/api/rooms', {
    title: '统一入口不公开房', unlisted: true,
  })
  assert.equal(unlistedRoom.status, 201)
  assert.equal(unlistedRoom.body.unlisted, true)
  const listedCodes = (await jsonReq(app.base, 'GET', '/api/rooms')).body.rooms.map((r: { code: string }) => r.code)
  assert.ok(!listedCodes.includes(unlistedRoom.body.code), '不公开房间不应出现在 GET /api/rooms')
  assert.equal(listedCodes.includes(sheetRoom.body.code), true, '默认房间仍出现在公开列表')
  const unlistedDetail = await jsonReq(app.base, 'GET', `/api/rooms/${unlistedRoom.body.code}`)
  assert.equal(unlistedDetail.status, 200)
  assert.equal(unlistedDetail.body.unlisted, true)
  assert.equal(unlistedDetail.body.hasPassword, false)
  assert.equal((await jsonReq(app.base, 'GET', `/api/join/${unlistedRoom.body.code}`)).status, 200)

  // 非法房间类型/公开设置应直接拒绝且不创建房间
  const beforeInvalid = await jsonReq(app.base, 'GET', '/api/rooms')
  assert.equal((await jsonReq(app.base, 'POST', '/api/rooms', { title: '非法类型', kind: 'slides' })).status, 400)
  assert.equal((await jsonReq(app.base, 'POST', '/api/rooms', { title: '非法类型', kind: 1 })).status, 400)
  assert.equal((await jsonReq(app.base, 'POST', '/api/rooms', { title: '非法公开设置', unlisted: 'yes' })).status, 400)
  assert.equal((await jsonReq(app.base, 'POST', '/api/rooms', { title: '非法公开设置', unlisted: 1 })).status, 400)
  const afterInvalid = await jsonReq(app.base, 'GET', '/api/rooms')
  assert.equal(afterInvalid.body.rooms.length, beforeInvalid.body.rooms.length)

  const lockedRoom = await jsonReq(app.base, 'POST', '/api/rooms', { title: '统一入口口令房', password: 'password123' })
  assert.equal(lockedRoom.status, 201)
  const lockedJoin = await jsonReq(app.base, 'GET', `/api/join/${lockedRoom.body.code.toLowerCase()}`)
  assert.equal(lockedJoin.body.kind, 'room')
  assert.equal(lockedJoin.body.hasPassword, true)
  assert.equal((await jsonReq(app.base, 'POST', `/api/rooms/${lockedRoom.body.code}/close`, { ownerToken: lockedRoom.body.ownerToken })).status, 200)
  const closedJoin = await jsonReq(app.base, 'GET', `/api/join/${lockedRoom.body.code}`)
  assert.equal(closedJoin.body.kind, 'room')
  assert.equal(closedJoin.body.closed, true)

  // 收集表：加入入口只返回类型/短码/标题，不泄露列定义、行或凭证
  const createdForm = await jsonReq(app.base, 'POST', '/api/forms', FORM_INPUT)
  assert.equal(createdForm.status, 201)
  const form = createdForm.body.form as CollectForm
  const formOwner = createdForm.body.ownerToken as string
  const formJoin = await jsonReq(app.base, 'GET', `/api/join/${form.id}`)
  assert.equal(formJoin.status, 200)
  assert.deepEqual(formJoin.body, { kind: 'collect', code: form.id, title: FORM_INPUT.title })
  assert.deepEqual(Object.keys(formJoin.body).sort(), ['code', 'kind', 'title'])

  // 选课系统：同样只返回类型/短码/标题
  const createdSystem = await jsonReq(app.base, 'POST', '/api/enroll/systems', { title: '统一入口选课' })
  assert.equal(createdSystem.status, 201)
  const system = createdSystem.body.system as EnrollSystem
  const systemOwner = createdSystem.body.ownerToken as string
  assert.equal(system.phase, 'pending')
  const systemJoin = await jsonReq(app.base, 'GET', `/api/join/${system.id}`)
  assert.equal(systemJoin.status, 200)
  assert.deepEqual(systemJoin.body, { kind: 'enroll', code: system.id, title: '统一入口选课' })

  assert.equal((await jsonReq(app.base, 'GET', '/api/join/BAD')).status, 400)
  assert.equal((await jsonReq(app.base, 'GET', '/api/join/ZZZZZZ')).status, 404)

  // 准备收集表写入与磁盘分片文件
  const submitted = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/responses`, {
    answers: { c1: '张三', c2: '3' }, author: '张三',
  })
  assert.equal(submitted.status, 201)
  const shardDoc = `collect-${form.id}-shard-0`
  const shardFile = join(dir, `${encodeURIComponent(shardDoc)}.ydoc`)
  await waitFor(() => existsSync(shardFile))
  const shardOwnerDoc = new Y.Doc()
  const shardOwner = new HocuspocusProvider({
    url: `${app.wsBase}/collab`, name: shardDoc, document: shardOwnerDoc, token: formOwner,
  })
  clients.push({ provider: shardOwner, doc: shardOwnerDoc })
  await new Promise<void>((resolve) => {
    if (shardOwner.synced) resolve()
    else shardOwner.on('synced', () => resolve())
  })

  // 准备选课系统的课程、名单与实时订阅
  assert.equal((await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/courses`, {
    id: 'c1', title: '课程一', capacity: 2,
  }, systemOwner)).status, 201)
  assert.equal((await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/start`, undefined, systemOwner)).status, 200)
  const identified = await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/identify`, { studentId: 'S001' })
  assert.equal(identified.status, 200)
  const enrolled = await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/enroll`, {
    courseId: 'c1', identityToken: identified.body.identityToken, nonce: 'nonce-admin-0001',
  })
  assert.equal(enrolled.body.ok, true)

  const enrollSocket = new WebSocket(`${app.wsBase}/enroll-ws?system=${system.id}`)
  const firstFrame = new Promise<string>((resolve, reject) => {
    enrollSocket.once('message', (data) => resolve(String(data)))
    enrollSocket.once('error', reject)
  })
  const socketClosed = new Promise<number>((resolve) => {
    enrollSocket.once('close', (code) => resolve(code))
  })
  assert.equal(JSON.parse(await firstFrame).type, 'enroll-state')

  // 未带管理令牌不能查看/删除；后台列表包含两类应用且不泄露敏感信息
  assert.equal((await jsonReq(app.base, 'GET', '/api/admin/rooms')).status, 401)
  assert.equal((await jsonReq(app.base, 'DELETE', `/api/admin/collect-forms/${form.id}`)).status, 401)
  assert.equal((await jsonReq(app.base, 'DELETE', `/api/admin/enroll-systems/${system.id}`)).status, 401)

  const adminList = await jsonReq(app.base, 'GET', '/api/admin/rooms', undefined, app.admin)
  assert.equal(adminList.status, 200)
  const listedForm = adminList.body.collectForms.find((item: { id: string }) => item.id === form.id)
  assert.ok(listedForm, '后台应列出收集表')
  assert.equal(listedForm.title, FORM_INPUT.title)
  assert.equal(listedForm.columnCount, 2)
  assert.equal(listedForm.shardCount, 1)
  assert.equal(listedForm.hasOwner, true)
  assert.ok(listedForm.diskBytes > 0)
  const listedSystem = adminList.body.enrollSystems.find((item: { id: string }) => item.id === system.id)
  assert.ok(listedSystem, '后台应列出选课系统')
  assert.equal(listedSystem.courseCount, 1)
  assert.equal(listedSystem.enrolledCount, 1)
  assert.equal(listedSystem.hasOwner, true)
  assert.ok(adminList.body.stats.collectForms >= 1)
  assert.ok(adminList.body.stats.enrollSystems >= 1)
  const listedSheet = adminList.body.rooms.find((item: { code: string }) => item.code === sheetRoom.body.code)
  assert.ok(listedSheet, '后台应列出表格房间')
  assert.equal(listedSheet.kind, 'sheet')
  assert.equal(listedSheet.unlisted, false)
  const listedUnlisted = adminList.body.rooms.find((item: { code: string }) => item.code === unlistedRoom.body.code)
  assert.ok(listedUnlisted, '后台应列出不公开房间')
  assert.equal(listedUnlisted.unlisted, true)
  const rawList = JSON.stringify(adminList.body)
  assert.ok(!rawList.includes(formOwner), '后台列表不得泄露收集表创建者 token')
  assert.ok(!rawList.includes(systemOwner), '后台列表不得泄露选课系统创建者 token')
  assert.ok(!rawList.includes('S001'), '后台列表不得包含名单学号')
  assert.ok(!rawList.includes('张三'), '后台列表不得包含收集表行内容')

  // 管理端删除收集表：清理登记、分片 .ydoc 与创建者视图
  const removedForm = await jsonReq(app.base, 'DELETE', `/api/admin/collect-forms/${form.id}`, undefined, app.admin)
  assert.equal(removedForm.status, 200)
  assert.deepEqual(removedForm.body, { ok: true, id: form.id, shards: 1, filesRemoved: 1 })
  assert.equal(existsSync(shardFile), false, '分片 .ydoc 应被清理')
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${form.id}/public`)).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${form.id}`, undefined, formOwner)).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', `/api/join/${form.id}`)).status, 404)
  assert.ok(!JSON.stringify(JSON.parse(readFileSync(join(dir, 'forms.json'), 'utf8'))).includes(form.id), 'forms.json 不应残留已删除收集表')

  // 管理端删除选课系统：清理课程/名单/身份 token，并断开实时订阅
  const removedSystem = await jsonReq(app.base, 'DELETE', `/api/admin/enroll-systems/${system.id}`, undefined, app.admin)
  assert.equal(removedSystem.status, 200)
  assert.deepEqual(removedSystem.body, { ok: true, id: system.id })
  assert.equal(await socketClosed, 1008)
  assert.equal((await jsonReq(app.base, 'GET', `/api/enroll/systems/${system.id}/public`)).status, 404)
  assert.equal((await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/identify`, { studentId: 'S001' })).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', `/api/enroll/systems/${system.id}/admin`, undefined, systemOwner)).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', `/api/join/${system.id}`)).status, 404)
  assert.equal((await jsonReq(app.base, 'DELETE', `/api/admin/enroll-systems/${system.id}`, undefined, app.admin)).status, 404)
  const persisted = JSON.parse(readFileSync(join(dir, 'enroll.json'), 'utf8')) as { systems: Array<{ id: string }>; nonces: unknown[] }
  assert.ok(!persisted.systems.some((item) => item.id === system.id), 'enroll.json 不应残留已删除系统')
  const persistedRaw = JSON.stringify(persisted)
  assert.ok(!persistedRaw.includes(`${system.id}:`), '幂等 nonce 应随系统一起清理')

  const listAfter = await jsonReq(app.base, 'GET', '/api/admin/rooms', undefined, app.admin)
  assert.ok(!listAfter.body.collectForms.some((item: { id: string }) => item.id === form.id))
  assert.ok(!listAfter.body.enrollSystems.some((item: { id: string }) => item.id === system.id))
})

test('创建者后台删除选课系统：仅创建者可调用，删除后课程/名单/名额状态全部失效', { timeout: 15_000 }, async (t) => {
  const app = await startApp(t)
  t.after(() => app.stack.close())

  const created = await jsonReq(app.base, 'POST', '/api/enroll/systems', { title: '待删除选课系统' })
  assert.equal(created.status, 201)
  const system = created.body.system as EnrollSystem
  const ownerToken = created.body.ownerToken as string
  assert.equal((await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/courses`, {
    id: 'c1', title: '课程一', capacity: 1,
  }, ownerToken)).status, 201)
  assert.equal((await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/start`, undefined, ownerToken)).status, 200)
  const identified = await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/identify`, { studentId: 'S001' })
  assert.equal(identified.status, 200)
  const identityToken = identified.body.identityToken as string
  const enrolled = await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/enroll`, {
    courseId: 'c1', identityToken, nonce: 'nonce-owner-0001',
  })
  assert.equal(enrolled.body.ok, true)

  assert.equal((await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/delete`)).status, 401)
  assert.equal((await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/delete`, undefined, 'c'.repeat(64))).status, 403)
  const deleted = await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/delete`, undefined, ownerToken)
  assert.equal(deleted.status, 200)
  assert.deepEqual(deleted.body, { ok: true, id: system.id })

  assert.equal((await jsonReq(app.base, 'GET', `/api/enroll/systems/${system.id}/public`)).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', `/api/enroll/systems/${system.id}/public`, undefined, identityToken)).status, 404)
  assert.equal((await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/identify`, { studentId: 'S001' })).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', `/api/enroll/systems/${system.id}/admin`, undefined, ownerToken)).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', `/api/join/${system.id}`)).status, 404)
  assert.equal((await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/delete`, undefined, ownerToken)).status, 404)
})
