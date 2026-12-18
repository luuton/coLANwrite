import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { EnrollPublicState } from '@colanwrite/shared/enroll'
import { startStack } from '../src/stack.ts'
import { createFeatureGuards } from '../src/rateLimit.ts'
import { OwnerTransferStore } from '../src/ownerTransfer.ts'
import type { FeatureApiContext } from '../src/feature-api.ts'

interface ApiResult {
  status: number
  body: any
  headers: Headers
}

async function request(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
  headers?: Record<string, string>,
): Promise<ApiResult> {
  const initHeaders: Record<string, string> = { ...(headers ?? {}) }
  if (body !== undefined) initHeaders['Content-Type'] = 'application/json'
  if (token) initHeaders['Authorization'] = `Bearer ${token}`
  const res = await fetch(base + path, {
    method,
    headers: Object.keys(initHeaders).length > 0 ? initHeaders : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let parsed: any = null
  if (text) { try { parsed = JSON.parse(text) } catch { parsed = text } }
  return { status: res.status, body: parsed, headers: res.headers }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check: () => Promise<boolean>, label = 'condition', timeoutMs = 4000): Promise<void> {
  const started = Date.now()
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`)
    await sleep(25)
  }
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

async function startApi(options: {
  collab?: boolean
  prefix: string
  featureContext?: FeatureApiContext
  enrollFile?: string | null
  formsFile?: string | null
}) {
  const dir = makeTempDir(options.prefix)
  const oldLog = console.log
  console.log = () => {}
  let stack: Awaited<ReturnType<typeof startStack>>
  try {
    stack = await startStack({
      port: 0,
      tls: false,
      collab: options.collab ?? false,
      signaling: false,
      api: true,
      staticDir: null,
      enrollFile: options.enrollFile === undefined ? join(dir, 'enroll.json') : options.enrollFile,
      formsFile: options.formsFile === undefined ? join(dir, 'forms.json') : options.formsFile,
      ...(options.featureContext ? { featureContext: options.featureContext } : {}),
    })
  } finally {
    console.log = oldLog
  }
  const address = stack.server.address() as AddressInfo
  return {
    stack,
    dir,
    base: `http://127.0.0.1:${address.port}`,
    async close(): Promise<void> {
      await stack.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('选课 API 加固：允许名单、识别失败冷却/审计、ETag 与一次性转移码', { timeout: 20_000 }, async (t) => {
  const app = await startApi({ prefix: 'colanwrite-feature-enroll-' })
  t.after(() => app.close())
  const { base } = app

  const created = await request(base, 'POST', '/api/enroll/systems', { title: '接口加固测试' })
  assert.equal(created.status, 201)
  const systemId = created.body.system.id as string
  const ownerToken = created.body.ownerToken as string
  assert.equal(created.body.system.allowlistEnabled, false)

  // 配置正则与允许名单；公开快照只暴露布尔值，不泄露名单
  const ruleRes = await request(base, 'POST', `/api/enroll/systems/${systemId}/identity-config`, {
    pattern: '^[0-9]{7}$',
    allowedStudentIds: ['2026001', '2026002'],
  }, ownerToken)
  assert.equal(ruleRes.status, 200)
  assert.equal(ruleRes.body.system.allowlistEnabled, true)

  const admin = await request(base, 'GET', `/api/enroll/systems/${systemId}/admin`, undefined, ownerToken)
  assert.equal(admin.status, 200)
  assert.deepEqual(admin.body.state.allowedStudentIds, ['2026001', '2026002'])

  const pub1 = await request(base, 'GET', `/api/enroll/systems/${systemId}/public`)
  assert.equal(pub1.status, 200)
  const state = pub1.body.state as EnrollPublicState
  assert.equal(state.system.allowlistEnabled, true)
  assert.equal('allowedStudentIds' in state.system, false)
  const etag1 = pub1.headers.get('etag')
  assert.ok(etag1, '公开快照应带 ETag')
  assert.equal((await request(base, 'GET', `/api/enroll/systems/${systemId}/public`, undefined, undefined, {
    'If-None-Match': etag1!,
  })).status, 304)

  // 名单外学号被拒绝
  const rejected = await request(base, 'POST', `/api/enroll/systems/${systemId}/identify`, { studentId: '2026003' })
  assert.equal(rejected.status, 401)
  assert.equal(rejected.body.reason, 'REJECTED')
  assert.match(rejected.body.error, /允许名单/)

  // 名单内学号识别成功并重置失败计数；再累计失败触发冷却
  const ok = await request(base, 'POST', `/api/enroll/systems/${systemId}/identify`, {
    studentId: '2026001', displayName: '张三',
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)
  for (let i = 0; i < 5; i++) {
    const attempt = await request(base, 'POST', `/api/enroll/systems/${systemId}/identify`, {
      studentId: '2026999',
    })
    assert.equal(attempt.status, 401)
    assert.equal(attempt.body.reason, 'REJECTED')
  }
  const throttled = await request(base, 'POST', `/api/enroll/systems/${systemId}/identify`, {
    studentId: '2026001',
  })
  assert.equal(throttled.status, 429)
  assert.ok(Number(throttled.headers.get('retry-after')) >= 1)

  // 凭证过长被拒绝（不计入 verifier 调用）
  const tooLong = await request(base, 'POST', `/api/enroll/systems/${systemId}/identify`, {
    studentId: '2026001', credential: 'x'.repeat(600),
  })
  assert.equal(tooLong.status, 429, '冷却期内仍返回 429')
  assert.ok(tooLong.body.error)

  // 公开快照内容变化后 ETag 失效
  const changed = await request(base, 'POST', `/api/enroll/systems/${systemId}/identity-config`, {
    pattern: '^[0-9]{6,8}$',
  }, ownerToken)
  assert.equal(changed.status, 200)
  const pub2 = await request(base, 'GET', `/api/enroll/systems/${systemId}/public`, undefined, undefined, {
    'If-None-Match': etag1!,
  })
  assert.equal(pub2.status, 200)
  assert.notEqual(pub2.headers.get('etag'), etag1)

  // 转移码：当前持有者生成 -> 新设备兑换 -> 旧凭证轮换失效 -> 码不可重放
  const transfer = await request(base, 'POST', `/api/enroll/systems/${systemId}/owner-transfer`, {}, ownerToken)
  assert.equal(transfer.status, 200)
  assert.match(transfer.body.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/)
  assert.ok(transfer.body.expiresAt > Date.now())

  const badRedeem = await request(base, 'POST', '/api/owner-transfer/redeem', { code: 'bad' })
  assert.equal(badRedeem.status, 400)
  const unknownRedeem = await request(base, 'POST', '/api/owner-transfer/redeem', { code: '0000-0000-0000' })
  assert.equal(unknownRedeem.status, 404)

  const redeemed = await request(base, 'POST', '/api/owner-transfer/redeem', { code: transfer.body.code })
  assert.equal(redeemed.status, 200)
  assert.equal(redeemed.body.kind, 'enroll')
  assert.equal(redeemed.body.id, systemId)
  assert.equal(redeemed.body.title, '接口加固测试')
  assert.match(redeemed.body.ownerToken, /^[0-9a-f]{64}$/)
  assert.notEqual(redeemed.body.ownerToken, ownerToken)

  assert.equal((await request(base, 'GET', `/api/enroll/systems/${systemId}/admin`, undefined, ownerToken)).status, 403)
  assert.equal((await request(base, 'GET', `/api/enroll/systems/${systemId}/admin`, undefined, redeemed.body.ownerToken)).status, 200)
  assert.equal((await request(base, 'POST', '/api/owner-transfer/redeem', { code: transfer.body.code })).status, 404)
})

test('收集表 API 加固：生命周期/幂等、列与行受控修改、压实、ETag 与转移码', { timeout: 30_000 }, async (t) => {
  const app = await startApi({ collab: true, prefix: 'colanwrite-feature-forms-' })
  t.after(() => app.close())
  const { base } = app

  const created = await request(base, 'POST', '/api/forms', {
    title: '收集表接口加固',
    columns: [
      { label: '姓名', type: 'text', required: true },
      { label: '人数', type: 'number' },
    ],
  })
  assert.equal(created.status, 201)
  const formId = created.body.form.id as string
  const ownerToken = created.body.ownerToken as string
  assert.equal(created.body.form.status, 'open')
  assert.equal(created.body.form.deadlineAt, null)

  const public1 = await request(base, 'GET', `/api/forms/${formId}/public`)
  assert.equal(public1.status, 200)
  assert.equal(public1.body.form.status, 'open')
  assert.equal(public1.body.form.deadlineAt, null)
  const etag1 = public1.headers.get('etag')
  assert.ok(etag1)
  assert.equal((await request(base, 'GET', `/api/forms/${formId}/public`, undefined, undefined, {
    'If-None-Match': etag1!,
  })).status, 304)

  // 关闭后拒绝提交；公开 ETag 随之变化
  const closed = await request(base, 'POST', `/api/forms/${formId}/settings`, { status: 'closed' }, ownerToken)
  assert.equal(closed.status, 200)
  assert.equal(closed.body.form.status, 'closed')
  assert.equal((await request(base, 'GET', `/api/forms/${formId}/public`, undefined, undefined, {
    'If-None-Match': etag1!,
  })).status, 200)
  assert.equal((await request(base, 'POST', `/api/forms/${formId}/responses`, {
    answers: { c1: '张三', c2: '2' },
  })).status, 409)

  // 截止时间已过同样拒绝
  const expired = await request(base, 'POST', `/api/forms/${formId}/settings`, {
    status: 'open', deadlineAt: Date.now() - 60_000,
  }, ownerToken)
  assert.equal(expired.status, 200)
  const deadlineRes = await request(base, 'POST', `/api/forms/${formId}/responses`, {
    answers: { c1: '张三', c2: '2' },
  })
  assert.equal(deadlineRes.status, 409)
  assert.equal(deadlineRes.body.reason, 'deadline')
  assert.equal((await request(base, 'POST', `/api/forms/${formId}/settings`, {
    status: 'open', deadlineAt: null,
  }, ownerToken)).status, 200)

  // 命中幂等令牌：重复提交返回同一响应（即使之后关闭表单）
  const token = 'client_token_12345'
  const first = await request(base, 'POST', `/api/forms/${formId}/responses`, {
    answers: { c1: '张三', c2: '2' }, author: '', clientToken: token,
  })
  assert.equal(first.status, 201)
  const rowId = first.body.responseId as string
  assert.ok(rowId)
  const replay = await request(base, 'POST', `/api/forms/${formId}/responses`, {
    answers: { c1: '张三', c2: '2' }, author: '', clientToken: token,
  })
  assert.equal(replay.status, 201)
  assert.equal(replay.body.responseId, rowId)

  const sum1 = await request(base, 'GET', `/api/forms/${formId}/summary`, undefined, ownerToken)
  assert.equal(sum1.status, 200)
  assert.equal(sum1.body.summary.totalRows, 1)
  assert.equal(sum1.body.summary.columns[1].sum, 2)

  assert.equal((await request(base, 'POST', `/api/forms/${formId}/settings`, { status: 'closed' }, ownerToken)).status, 200)
  const replayClosed = await request(base, 'POST', `/api/forms/${formId}/responses`, {
    answers: { c1: '张三', c2: '2' }, author: '', clientToken: token,
  })
  assert.equal(replayClosed.status, 201)
  assert.equal(replayClosed.body.responseId, rowId)
  assert.equal((await request(base, 'POST', `/api/forms/${formId}/settings`, { status: 'open' }, ownerToken)).status, 200)

  // 受控列修改：保留稳定 ID 可改标签/追加新列；不能删列或改类型
  const columns = created.body.form.columns as Array<{ id: string; label: string; type: string; required?: boolean }>
  const columnsRes = await request(base, 'POST', `/api/forms/${formId}/columns`, {
    columns: [
      { id: columns[0]!.id, label: '学生姓名', type: 'text', required: true },
      { id: columns[1]!.id, label: '人数', type: 'number' },
      { label: '备注', type: 'text' },
    ],
  }, ownerToken)
  assert.equal(columnsRes.status, 200)
  assert.deepEqual(columnsRes.body.form.columns.map((c: { id: string }) => c.id), ['c1', 'c2', 'c3'])
  assert.equal(columnsRes.body.form.columns[0].label, '学生姓名')
  assert.equal((await request(base, 'POST', `/api/forms/${formId}/columns`, {
    columns: columnsRes.body.form.columns.slice(0, 2),
  }, ownerToken)).status, 400)
  assert.equal((await request(base, 'POST', `/api/forms/${formId}/columns`, {
    columns: [
      { id: 'c1', label: '学生姓名', type: 'number' },
      { id: 'c2', label: '人数', type: 'number' },
      { id: 'c3', label: '备注', type: 'text' },
    ],
  }, ownerToken)).status, 400)

  // 单条记录修改：部分列更新且按列 ID 保留其余列；必填列清空被拒绝
  const updatedRow = await request(base, 'POST', `/api/forms/${formId}/rows/${rowId}/update`, {
    answers: { c1: '李四', c2: '3' },
  }, ownerToken)
  assert.equal(updatedRow.status, 200)
  assert.equal(updatedRow.body.row.cells.c1, '李四')
  await waitFor(async () => {
    const cur = await request(base, 'GET', `/api/forms/${formId}/summary`, undefined, ownerToken)
    return cur.body.summary?.columns?.[1]?.sum === 3
  }, '行更新反映到汇总')
  assert.equal((await request(base, 'POST', `/api/forms/${formId}/rows/${rowId}/update`, {
    answers: { c1: '' },
  }, ownerToken)).status, 400)

  // 单条删除（墓碑）与物理压实
  const deleted = await request(base, 'POST', `/api/forms/${formId}/rows/${rowId}/delete`, {}, ownerToken)
  assert.equal(deleted.status, 200)
  await waitFor(async () => {
    const cur = await request(base, 'GET', `/api/forms/${formId}/summary`, undefined, ownerToken)
    return cur.body.summary?.totalRows === 0
  }, '行删除反映到汇总')

  const compact1 = await request(base, 'POST', `/api/forms/${formId}/compact`, {}, ownerToken)
  assert.equal(compact1.status, 200)
  assert.ok(compact1.body.removed >= 1)
  assert.equal(compact1.body.shards, 1)
  const compact2 = await request(base, 'POST', `/api/forms/${formId}/compact`, {}, ownerToken)
  assert.equal(compact2.status, 200)
  assert.equal(compact2.body.removed, 0)
  const sumAfter = await request(base, 'GET', `/api/forms/${formId}/summary`, undefined, ownerToken)
  assert.equal(sumAfter.body.summary.totalRows, 0)

  // 收集表创建者转移码
  const transfer = await request(base, 'POST', `/api/forms/${formId}/owner-transfer`, {}, ownerToken)
  assert.equal(transfer.status, 200)
  const redeemed = await request(base, 'POST', '/api/owner-transfer/redeem', { code: transfer.body.code })
  assert.equal(redeemed.status, 200)
  assert.equal(redeemed.body.kind, 'collect')
  assert.equal(redeemed.body.id, formId)
  assert.equal(redeemed.body.title, '收集表接口加固')
  assert.equal((await request(base, 'GET', `/api/forms/${formId}`, undefined, ownerToken)).status, 403)
  assert.equal((await request(base, 'GET', `/api/forms/${formId}`, undefined, redeemed.body.ownerToken)).status, 200)
  assert.equal((await request(base, 'POST', '/api/owner-transfer/redeem', { code: transfer.body.code })).status, 404)
})

test('应用层限流：创建动作超过每分钟阈值返回 429 与 Retry-After', { timeout: 15_000 }, async (t) => {
  const featureContext: FeatureApiContext = {
    guards: createFeatureGuards({ env: {}, limitsPerMinute: { create: 2 } }),
    ownerTransfers: new OwnerTransferStore(),
  }
  const app = await startApi({ prefix: 'colanwrite-feature-limit-', collab: false, featureContext })
  t.after(() => app.close())
  const { base } = app
  const body = { title: '限流测试', columns: [{ label: '姓名', type: 'text' }] }
  assert.equal((await request(base, 'POST', '/api/forms', body)).status, 201)
  assert.equal((await request(base, 'POST', '/api/forms', body)).status, 201)
  const limited = await request(base, 'POST', '/api/forms', body)
  assert.equal(limited.status, 429)
  assert.ok(Number(limited.headers.get('retry-after')) >= 1)
  assert.ok(limited.body.error)
})
