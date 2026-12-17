import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { adminToken } from '../src/adminAuth.ts'
import { startStack } from '../src/stack.ts'

const TEST_ADMIN_VALUE = 'audit-test-admin-token-0123456789abcdef'
process.env['ADMIN_TOKEN'] = TEST_ADMIN_VALUE

interface ApiResult {
  status: number
  body: any
  text: string
  headers: Headers
}

async function request(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<ApiResult> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let parsed: any = null
  if (text) {
    try { parsed = JSON.parse(text) } catch { parsed = text }
  }
  return { status: res.status, body: parsed, text, headers: res.headers }
}

async function startAuditApp(dir: string) {
  const oldLog = console.log
  console.log = () => {}
  let stack: Awaited<ReturnType<typeof startStack>>
  try {
    stack = await startStack({
      port: 0,
      tls: false,
      collab: false,
      signaling: false,
      api: true,
      staticDir: null,
      enrollFile: join(dir, 'enroll.json'),
      formsFile: join(dir, 'forms.json'),
      auditFile: join(dir, 'audit.jsonl'),
    })
  } finally {
    console.log = oldLog
  }
  const address = stack.server.address() as AddressInfo
  const base = `http://127.0.0.1:${address.port}`
  let stopped = false
  return {
    stack,
    base,
    dir,
    async stop() {
      if (stopped) return
      stopped = true
      await stack.close()
    },
  }
}

function tempDir(t: { after: (fn: () => Promise<void> | void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-audit-api-'))
  t.after(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

async function createEnroll(
  base: string,
  title: string,
): Promise<{ systemId: string; ownerToken: string }> {
  const created = await request(base, 'POST', '/api/enroll/systems', { title })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  return { systemId: created.body.system.id, ownerToken: created.body.ownerToken }
}

test('操作审计 API：管理端/创建者鉴权、过滤分页、隐私与系统隔离', async (t) => {
  const dir = tempDir(t)
  const app = await startAuditApp(dir)
  t.after(async () => { await app.stop() })
  const admin = adminToken()
  assert.equal(admin, TEST_ADMIN_VALUE)

  // 管理端审计必须先通过管理令牌
  assert.equal((await request(app.base, 'GET', '/api/admin/audit')).status, 401)
  assert.equal((await request(app.base, 'GET', '/api/admin/audit', undefined, 'wrong-admin-token')).status, 401)

  const roomRes = await request(app.base, 'POST', '/api/rooms', {
    title: '审计房间',
    password: 'ROOM-PASS-SECRET-2026',
  })
  assert.equal(roomRes.status, 201)
  const roomCode = roomRes.body.code as string
  const roomOwnerToken = roomRes.body.ownerToken as string

  const formRes = await request(app.base, 'POST', '/api/forms', {
    title: '审计收集表',
    columns: [
      { label: '姓名', type: 'text' },
      { label: '学号', type: 'text' },
    ],
  })
  assert.equal(formRes.status, 201)
  const formId = formRes.body.form.id as string
  const formOwnerToken = formRes.body.ownerToken as string

  const enrollA = await createEnroll(app.base, '选课审计A')
  const courseA = await request(
    app.base, 'POST', `/api/enroll/systems/${enrollA.systemId}/courses`,
    { id: 'cs101', title: '分布式系统', capacity: 10 }, enrollA.ownerToken,
  )
  assert.equal(courseA.status, 201)
  const startedA = await request(
    app.base, 'POST', `/api/enroll/systems/${enrollA.systemId}/start`, undefined, enrollA.ownerToken,
  )
  assert.equal(startedA.status, 200, JSON.stringify(startedA.body))
  const exportedA = await request(
    app.base, 'GET', `/api/enroll/systems/${enrollA.systemId}/export.csv`, undefined, enrollA.ownerToken,
  )
  assert.equal(exportedA.status, 200)
  // 导出事件在流式响应结束后记录，等待它落入内存审计存储
  let exportSeen = false
  for (let attempt = 0; attempt < 50 && !exportSeen; attempt++) {
    const probe = await request(
      app.base, 'GET',
      `/api/admin/audit?event=enroll-exported&system=${enrollA.systemId}`,
      undefined, admin,
    )
    exportSeen = probe.status === 200 &&
      probe.body.entries.some((entry: any) => entry.event === 'enroll-exported')
    if (!exportSeen) await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(exportSeen, true, '导出后应记录 enroll-exported 审计事件')
  // 触发 warn 级审计事件，同时验证请求体中的敏感标记不会进入审计记录
  const identifiedFail = await request(
    app.base, 'POST', `/api/enroll/systems/${enrollA.systemId}/identify`,
    { studentId: 'STUDENT-LEAK-2026', credential: 'CREDENTIAL-LEAK-2026-' + 'x'.repeat(600) },
  )
  assert.equal(identifiedFail.status, 400)

  const enrollB = await createEnroll(app.base, '选课审计B')
  const courseB = await request(
    app.base, 'POST', `/api/enroll/systems/${enrollB.systemId}/courses`,
    { id: 'cs202', title: '编译原理', capacity: 8 }, enrollB.ownerToken,
  )
  assert.equal(courseB.status, 201)

  // 管理端：全量与基本结构
  const all = await request(app.base, 'GET', '/api/admin/audit', undefined, admin)
  assert.equal(all.status, 200)
  assert.ok(Array.isArray(all.body.entries))
  assert.ok(all.body.entries.length >= 8)
  assert.equal(typeof all.body.total, 'number')
  const seqs = all.body.entries.map((entry: any) => entry.seq)
  assert.deepEqual(seqs, [...seqs].sort((a: number, b: number) => b - a), '应按 seq 倒序')
  const events = new Set(all.body.entries.map((entry: any) => entry.event))
  for (const expected of [
    'room-created', 'collect-form-created', 'enroll-system-created',
    'enroll-course-added', 'enroll-system-started', 'enroll-exported', 'enroll-identify-failed',
  ]) {
    assert.equal(events.has(expected), true, `管理端应包含 ${expected}`)
  }
  for (const secret of [
    TEST_ADMIN_VALUE, roomOwnerToken, formOwnerToken, enrollA.ownerToken, enrollB.ownerToken,
    'ROOM-PASS-SECRET-2026', 'STUDENT-LEAK-2026', 'CREDENTIAL-LEAK-2026',
  ]) {
    assert.equal(all.text.includes(secret), false, `审计响应不得包含敏感内容 ${secret}`)
  }
  assert.equal(all.body.entries.find((e: any) => e.event === 'room-created').fields.hasPassword, true)
  assert.equal(all.body.entries.find((e: any) => e.event === 'room-created').fields.password, undefined)
  assert.equal(all.body.entries.find((e: any) => e.event === 'enroll-identify-failed').level, 'warn')

  // 过滤：kind / system / form / room / event / level
  const roomEntries = await request(app.base, 'GET', '/api/admin/audit?kind=room', undefined, admin)
  assert.equal(roomEntries.status, 200)
  assert.ok(roomEntries.body.entries.length >= 1)
  assert.equal(roomEntries.body.entries.every((e: any) => e.kind === 'room'), true)
  assert.equal(roomEntries.body.entries.some((e: any) => e.event === 'room-created'), true)

  const collectEntries = await request(app.base, 'GET', '/api/admin/audit?kind=collect', undefined, admin)
  assert.equal(collectEntries.body.entries.every((e: any) => e.kind === 'collect'), true)
  assert.equal(collectEntries.body.entries.some((e: any) => e.event === 'collect-form-created'), true)

  const enrollEntries = await request(app.base, 'GET', '/api/admin/audit?kind=enroll', undefined, admin)
  assert.equal(enrollEntries.body.entries.every((e: any) => e.kind === 'enroll'), true)
  assert.equal(enrollEntries.body.entries.some((e: any) => e.event === 'enroll-course-added'), true)

  const sysA = await request(app.base, 'GET', `/api/admin/audit?system=${enrollA.systemId}&limit=200`, undefined, admin)
  assert.equal(sysA.status, 200)
  assert.ok(sysA.body.entries.length >= 4)
  assert.equal(sysA.body.entries.every((e: any) => e.fields.system === enrollA.systemId), true)
  assert.equal(sysA.body.entries.some((e: any) => e.fields.system === enrollB.systemId), false)
  assert.equal(sysA.body.entries.some((e: any) => e.event === 'enroll-course-added' && e.fields.course === 'cs101'), true)
  assert.equal(sysA.body.entries.some((e: any) => e.event === 'enroll-system-started'), true)
  assert.equal(sysA.body.entries.some((e: any) => e.event === 'enroll-exported' && e.fields.format === 'csv'), true)

  const sysB = await request(app.base, 'GET', `/api/admin/audit?system=${enrollB.systemId}`, undefined, admin)
  assert.equal(sysB.body.entries.every((e: any) => e.fields.system === enrollB.systemId), true)
  assert.equal(sysB.body.entries.some((e: any) => e.event === 'enroll-course-added' && e.fields.course === 'cs202'), true)

  const byForm = await request(app.base, 'GET', `/api/admin/audit?form=${formId}`, undefined, admin)
  assert.ok(byForm.body.entries.length >= 1)
  assert.equal(byForm.body.entries.every((e: any) => e.fields.form === formId), true)
  assert.equal(byForm.body.entries.some((e: any) => e.event === 'collect-form-created'), true)

  const byRoom = await request(app.base, 'GET', `/api/admin/audit?room=${roomCode}`, undefined, admin)
  assert.ok(byRoom.body.entries.length >= 1)
  assert.equal(byRoom.body.entries.every((e: any) => e.fields.room === roomCode), true)

  const byEvent = await request(app.base, 'GET', '/api/admin/audit?event=enroll-identify-failed', undefined, admin)
  assert.ok(byEvent.body.entries.length >= 1)
  assert.equal(byEvent.body.entries.every((e: any) => e.event === 'enroll-identify-failed'), true)

  const warnEntries = await request(app.base, 'GET', '/api/admin/audit?level=warn', undefined, admin)
  assert.ok(warnEntries.body.entries.length >= 1)
  assert.equal(warnEntries.body.entries.every((e: any) => e.level === 'warn'), true)
  assert.equal(warnEntries.body.entries.some((e: any) => e.event === 'enroll-identify-failed'), true)

  // 分页：limit + nextBeforeSeq / beforeSeq / cursor
  const page1 = await request(
    app.base, 'GET', `/api/admin/audit?system=${enrollA.systemId}&limit=2`, undefined, admin,
  )
  assert.equal(page1.status, 200)
  assert.equal(page1.body.entries.length, 2)
  assert.equal(typeof page1.body.nextBeforeSeq, 'number')
  assert.equal(page1.body.nextBeforeSeq, page1.body.entries[1].seq)
  assert.ok(page1.body.total >= 4)
  const page2 = await request(
    app.base, 'GET',
    `/api/admin/audit?system=${enrollA.systemId}&limit=200&beforeSeq=${page1.body.nextBeforeSeq}`,
    undefined, admin,
  )
  assert.equal(page2.status, 200)
  assert.ok(page2.body.entries.length >= 2)
  assert.equal(page2.body.entries.every((e: any) => e.seq < page1.body.nextBeforeSeq), true)
  assert.equal(page2.body.entries.some((e: any) => page1.body.entries.some((p: any) => p.seq === e.seq)), false)
  const viaCursor = await request(
    app.base, 'GET',
    `/api/admin/audit?system=${enrollA.systemId}&limit=200&cursor=${page1.body.nextBeforeSeq}`,
    undefined, admin,
  )
  assert.deepEqual(viaCursor.body.entries.map((e: any) => e.seq), page2.body.entries.map((e: any) => e.seq))

  // 非法参数 400；过大 limit 被限制而非报错
  for (const query of [
    'limit=abc', 'limit=0', 'kind=unknown', 'level=debug', 'beforeSeq=abc', 'cursor=0',
    'event=bad event', 'system=??', 'form=12',
  ]) {
    const bad = await request(app.base, 'GET', `/api/admin/audit?${query}`, undefined, admin)
    assert.equal(bad.status, 400, query)
    assert.equal(typeof bad.body.error, 'string')
  }
  assert.equal((await request(app.base, 'GET', '/api/admin/audit?limit=999', undefined, admin)).status, 200)

  // 创建者审计：鉴权语义（404/401/403）与严格隔离
  assert.equal((await request(app.base, 'GET', `/api/enroll/systems/${enrollA.systemId}/audit`)).status, 401)
  assert.equal(
    (await request(app.base, 'GET', `/api/enroll/systems/${enrollA.systemId}/audit`, undefined, 'wrong-owner-token')).status,
    403,
  )
  assert.equal(
    (await request(app.base, 'GET', `/api/enroll/systems/${enrollA.systemId}/audit`, undefined, enrollB.ownerToken)).status,
    403,
  )
  const unknownCode = [enrollA.systemId, enrollB.systemId].includes('ZZZZZZ') ? 'YYYYYY' : 'ZZZZZZ'
  assert.equal(
    (await request(app.base, 'GET', `/api/enroll/systems/${unknownCode}/audit`, undefined, enrollA.ownerToken)).status,
    404,
  )
  assert.equal(
    (await request(app.base, 'GET', `/api/enroll/systems/${enrollA.systemId}/audit?limit=abc`, undefined, enrollA.ownerToken)).status,
    400,
  )

  const ownerA = await request(
    app.base, 'GET', `/api/enroll/systems/${enrollA.systemId}/audit?limit=200`, undefined, enrollA.ownerToken,
  )
  assert.equal(ownerA.status, 200)
  assert.ok(ownerA.body.entries.length >= 4)
  assert.equal(ownerA.body.entries.every((e: any) => e.fields.system === enrollA.systemId), true)
  assert.equal(ownerA.body.entries.some((e: any) => e.fields.system === enrollB.systemId), false)
  for (const entry of ownerA.body.entries) {
    assert.equal(Object.hasOwn(entry.fields, 'ip'), false, '创建者视图应隐藏 ip')
    assert.equal(typeof entry.ts, 'string')
    assert.ok(Number.isInteger(entry.seq))
  }
  const ownerEvents = new Set(ownerA.body.entries.map((e: any) => e.event))
  assert.equal(ownerEvents.has('enroll-system-created'), true)
  assert.equal(ownerEvents.has('enroll-course-added'), true)
  assert.equal(ownerEvents.has('enroll-system-started'), true)
  assert.equal(ownerEvents.has('enroll-exported'), true)
  assert.equal(ownerEvents.has('enroll-identify-failed'), true)
  for (const forbidden of [
    'room-created', 'collect-form-created', 'owner-auth-failed', 'enroll-system-started-other',
  ]) {
    assert.equal(ownerEvents.has(forbidden), false, `创建者不应看到 ${forbidden}`)
  }
  const startedEvent = ownerA.body.entries.find((e: any) => e.event === 'enroll-system-started')
  assert.equal(startedEvent.fields.actor, 'owner')
  const exportedEvent = ownerA.body.entries.find((e: any) => e.event === 'enroll-exported')
  assert.equal(exportedEvent.fields.format, 'csv')
  assert.ok(exportedEvent.fields.bytes > 0)
  const addedEvent = ownerA.body.entries.find((e: any) => e.event === 'enroll-course-added')
  assert.equal(addedEvent.fields.course, 'cs101')

  // 创建者响应不得泄漏其他系统/房间/收集表/凭证/IP 或请求体标记
  for (const secret of [
    TEST_ADMIN_VALUE, roomOwnerToken, formOwnerToken, enrollA.ownerToken, enrollB.ownerToken,
    'ROOM-PASS-SECRET-2026', 'STUDENT-LEAK-2026', 'CREDENTIAL-LEAK-2026',
    enrollB.systemId, roomCode, formId, '127.0.0.1',
  ]) {
    assert.equal(ownerA.text.includes(secret), false, `创建者审计响应不得包含 ${secret}`)
  }

  // 创建者即使传入其他 system/kind 过滤也不能越权
  const ownerOverride = await request(
    app.base, 'GET',
    `/api/enroll/systems/${enrollA.systemId}/audit?system=${enrollB.systemId}&kind=room&limit=200`,
    undefined, enrollA.ownerToken,
  )
  assert.equal(ownerOverride.status, 200)
  assert.ok(ownerOverride.body.entries.length >= 4)
  assert.equal(ownerOverride.body.entries.every((e: any) => e.fields.system === enrollA.systemId), true)

  const ownerWarn = await request(
    app.base, 'GET', `/api/enroll/systems/${enrollA.systemId}/audit?level=warn&limit=200`,
    undefined, enrollA.ownerToken,
  )
  assert.equal(ownerWarn.status, 200)
  assert.ok(ownerWarn.body.entries.length >= 1)
  assert.equal(ownerWarn.body.entries.every((e: any) => e.level === 'warn' && e.fields.system === enrollA.systemId), true)

  const ownerEvent = await request(
    app.base, 'GET', `/api/enroll/systems/${enrollA.systemId}/audit?event=enroll-system-created`,
    undefined, enrollA.ownerToken,
  )
  assert.equal(ownerEvent.status, 200)
  assert.equal(ownerEvent.body.entries.length, 1)
  assert.equal(ownerEvent.body.entries[0].event, 'enroll-system-created')

  const ownerPage1 = await request(
    app.base, 'GET', `/api/enroll/systems/${enrollA.systemId}/audit?limit=1`,
    undefined, enrollA.ownerToken,
  )
  assert.equal(ownerPage1.status, 200)
  assert.equal(ownerPage1.body.entries.length, 1)
  assert.equal(typeof ownerPage1.body.nextBeforeSeq, 'number')
  const ownerPage2 = await request(
    app.base, 'GET',
    `/api/enroll/systems/${enrollA.systemId}/audit?limit=200&beforeSeq=${ownerPage1.body.nextBeforeSeq}`,
    undefined, enrollA.ownerToken,
  )
  assert.equal(ownerPage2.status, 200)
  assert.equal(ownerPage2.body.entries.every((e: any) => e.seq < ownerPage1.body.nextBeforeSeq), true)
})

test('审计持久化：服务重启后恢复已有记录且 seq 继续递增', async (t) => {
  const dir = tempDir(t)
  let app = await startAuditApp(dir)
  t.after(async () => { await app.stop() })
  const admin = adminToken()

  const enroll = await createEnroll(app.base, '重启恢复测试')
  const firstList = await request(app.base, 'GET', '/api/admin/audit', undefined, admin)
  assert.equal(firstList.status, 200)
  const created = firstList.body.entries.find((e: any) =>
    e.event === 'enroll-system-created' && e.fields.system === enroll.systemId)
  assert.ok(created)
  const lastSeq = firstList.body.entries[0].seq as number
  await app.stop()

  app = await startAuditApp(dir)
  const adminAfter = await request(app.base, 'GET', '/api/admin/audit', undefined, admin)
  assert.equal(adminAfter.status, 200)
  const restored = adminAfter.body.entries.find((e: any) =>
    e.event === 'enroll-system-created' && e.fields.system === enroll.systemId)
  assert.ok(restored, '重启后应恢复已有审计记录')
  assert.equal(restored.seq, created.seq)
  const ownerAfter = await request(
    app.base, 'GET', `/api/enroll/systems/${enroll.systemId}/audit`, undefined, enroll.ownerToken,
  )
  assert.equal(ownerAfter.status, 200)
  assert.equal(ownerAfter.body.entries.some((e: any) => e.event === 'enroll-system-created'), true)

  const added = await request(
    app.base, 'POST', `/api/enroll/systems/${enroll.systemId}/courses`,
    { id: 'cs303', title: '操作系统', capacity: 12 }, enroll.ownerToken,
  )
  assert.equal(added.status, 201)
  const newest = await request(app.base, 'GET', `/api/admin/audit?limit=1`, undefined, admin)
  assert.equal(newest.status, 200)
  assert.equal(newest.body.entries[0].event, 'enroll-course-added')
  assert.ok(newest.body.entries[0].seq > lastSeq, '重启后 seq 应继续递增')
})

test('审计写入失败不影响主业务：启动成功、接口正常、内存记录仍可查询', async (t) => {
  const dir = tempDir(t)
  const blocker = join(dir, 'blocked')
  writeFileSync(blocker, 'not a directory', 'utf8')
  const oldLog = console.log
  console.log = () => {}
  let stack: Awaited<ReturnType<typeof startStack>>
  try {
    stack = await startStack({
      port: 0,
      tls: false,
      collab: false,
      signaling: false,
      api: true,
      staticDir: null,
      enrollFile: join(dir, 'enroll.json'),
      formsFile: join(dir, 'forms.json'),
      auditFile: join(blocker, 'audit.jsonl'),
    })
  } finally {
    console.log = oldLog
  }
  t.after(async () => { await stack.close() })
  const address = stack.server.address() as AddressInfo
  const base = `http://127.0.0.1:${address.port}`

  const created = await request(base, 'POST', '/api/enroll/systems', { title: '写入失败降级' })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const systemId = created.body.system.id as string
  const ownerToken = created.body.ownerToken as string

  assert.ok(stack.audit)
  assert.ok(stack.audit!.size() >= 1)
  const admin = await request(base, 'GET', '/api/admin/audit', undefined, adminToken())
  assert.equal(admin.status, 200)
  assert.equal(admin.body.entries.some((e: any) =>
    e.event === 'enroll-system-created' && e.fields.system === systemId), true)
  const owner = await request(base, 'GET', `/api/enroll/systems/${systemId}/audit`, undefined, ownerToken)
  assert.equal(owner.status, 200)
  assert.equal(owner.body.entries.some((e: any) => e.event === 'enroll-system-created'), true)
  assert.equal(owner.body.entries.every((e: any) => !Object.hasOwn(e.fields, 'ip')), true)
})
