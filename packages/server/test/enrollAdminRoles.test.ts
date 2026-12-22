import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'

async function boot(dir: string): Promise<{ base: string; close: () => Promise<void> }> {
  const oldLog = console.log
  console.log = () => {}
  try {
    const { startStack } = await import('../src/stack.ts')
    const stack = await startStack({
      port: 0, tls: false, collab: true, signaling: false, api: true, staticDir: null,
      enrollFile: join(dir, 'enroll.json'),
      formsFile: join(dir, 'forms.json'),
      auditFile: join(dir, 'audit.jsonl'),
      exportJobsDir: join(dir, 'export-jobs'),
    })
    const addr = stack.server.address() as AddressInfo
    return { base: `http://127.0.0.1:${addr.port}`, close: () => stack.close() }
  } finally {
    console.log = oldLog
  }
}

function setupDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-roles-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function jsonReq(
  base: string,
  method: string,
  path: string,
  token?: string | null,
  body?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers['Authorization'] = `Bearer ${token}`
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let parsed: unknown = text
  if (text) { try { parsed = JSON.parse(text) } catch { /* 保留文本 */ } }
  return { status: res.status, body: parsed, text }
}

test('选课多管理员：按角色鉴权、凭证签发只回显一次、撤销与确认策略广播', { timeout: 30_000 }, async (t) => {
  const dir = setupDir(t)
  const live = await boot(dir)
  const { base } = live
  const createdTokens: string[] = []
  let systemId = ''
  let ownerToken = ''
  const issued: Record<'view' | 'manage' | 'delete', { id: string; token: string }> = {} as never
  try {
    const created = await jsonReq(base, 'POST', '/api/enroll/systems', null, {
      title: '角色测试',
      courses: [{ id: 'c1', title: '课程一', capacity: 2 }],
    })
    assert.equal(created.status, 201, created.text)
    systemId = created.body.system.id as string
    ownerToken = created.body.ownerToken as string
    createdTokens.push(ownerToken)
    const basePath = `/api/enroll/systems/${systemId}`

    const publicInitial = await jsonReq(base, 'GET', `${basePath}/public`)
    assert.equal(publicInitial.status, 200)
    assert.equal(publicInitial.body.state.system.confirmDrop, true)
    assert.equal(publicInitial.body.state.system.confirmCancelWaitlist, true)

    const ownerState = await jsonReq(base, 'GET', `${basePath}/admin`, ownerToken)
    assert.equal(ownerState.status, 200)
    assert.equal(ownerState.body.state.role, 'owner')
    assert.deepEqual(ownerState.body.state.admins, [])

    for (const role of ['view', 'manage', 'delete'] as const) {
      const label = `管理员-${role}`
      const res = await jsonReq(base, 'POST', `${basePath}/admins`, ownerToken, { label, role })
      assert.equal(res.status, 201, res.text)
      assert.equal(res.body.admin.label, label)
      assert.equal(res.body.admin.role, role)
      assert.equal(typeof res.body.admin.id, 'string')
      assert.equal(typeof res.body.token, 'string')
      assert.ok(res.body.token.length >= 32)
      assert.equal(res.text.includes('tokenHash'), false)
      issued[role] = { id: res.body.admin.id, token: res.body.token }
      createdTokens.push(res.body.token)
    }
    assert.notEqual(issued.view.token, issued.manage.token)
    assert.notEqual(issued.manage.token, issued.delete.token)
    assert.notEqual(issued.view.token, ownerToken)

    const admins = await jsonReq(base, 'GET', `${basePath}/admins`, ownerToken)
    assert.equal(admins.status, 200)
    assert.equal(admins.body.admins.length, 3)
    for (const token of Object.values(issued).map((entry) => entry.token)) {
      assert.equal(admins.text.includes(token), false)
    }
    assert.equal(admins.text.includes('tokenHash'), false)
    // 非创建者不能查看或管理管理员
    assert.equal((await jsonReq(base, 'GET', `${basePath}/admins`, issued.manage.token)).status, 403)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/admins`, issued.manage.token, {
      label: '越权', role: 'view',
    })).status, 403)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/admins`, issued.delete.token, {
      label: '越权', role: 'view',
    })).status, 403)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/admins/${issued.view.id}/revoke`,
      issued.manage.token)).status, 403)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/owner-transfer`, issued.manage.token)).status, 403)

    // 仅查看：可读后台与导出，不能修改课程、规则、策略或时间
    const viewState = await jsonReq(base, 'GET', `${basePath}/admin`, issued.view.token)
    assert.equal(viewState.status, 200)
    assert.equal(viewState.body.state.role, 'view')
    assert.deepEqual(viewState.body.state.admins, [])
    assert.equal((await jsonReq(base, 'POST', `${basePath}/courses`, issued.view.token, {
      id: 'c2', title: '课程二', capacity: 3,
    })).status, 403)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/identity-config`, issued.view.token, {
      pattern: '^[0-9]{1,32}$',
    })).status, 403)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/confirm-policy`, issued.view.token, {
      confirmDrop: false,
    })).status, 403)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/start`, issued.view.token)).status, 403)
    assert.equal((await jsonReq(base, 'GET', `${basePath}/export.csv`, issued.view.token)).status, 200)

    // 可管理：可改课程与确认策略，不能删除系统
    assert.equal((await jsonReq(base, 'POST', `${basePath}/courses`, issued.manage.token, {
      id: 'c2', title: '课程二', capacity: 3,
    })).status, 201)
    const beforeVersion = publicInitial.body.state.version as number
    const updatedPolicy = await jsonReq(base, 'POST', `${basePath}/confirm-policy`, issued.manage.token, {
      confirmDrop: false,
    })
    assert.equal(updatedPolicy.status, 200, updatedPolicy.text)
    assert.equal(updatedPolicy.body.system.confirmDrop, false)
    assert.equal(updatedPolicy.body.system.confirmCancelWaitlist, true)
    const publicAfter = await jsonReq(base, 'GET', `${basePath}/public`)
    assert.equal(publicAfter.body.state.system.confirmDrop, false)
    assert.equal(publicAfter.body.state.system.confirmCancelWaitlist, true)
    assert.ok(publicAfter.body.state.version > beforeVersion)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/delete`, issued.manage.token)).status, 403)

    // 策略校验
    assert.equal((await jsonReq(base, 'POST', `${basePath}/confirm-policy`, ownerToken, {})).status, 400)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/confirm-policy`, ownerToken, {
      confirmDrop: 'no',
    })).status, 400)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/admins`, ownerToken, {
      label: '', role: 'view',
    })).status, 400)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/admins`, ownerToken, {
      label: '非法角色', role: 'owner',
    })).status, 400)
    assert.equal((await jsonReq(base, 'GET', `${basePath}/admins`)).status, 401)
    assert.equal((await jsonReq(base, 'GET', `${basePath}/admin`, 'f'.repeat(64))).status, 403)
    assert.equal((await jsonReq(base, 'POST', `${basePath}/admins/not-a-real-admin/revoke`, ownerToken)).status, 404)

    // 撤销 view 管理员后立即失效
    const revoked = await jsonReq(base, 'POST', `${basePath}/admins/${issued.view.id}/revoke`, ownerToken)
    assert.equal(revoked.status, 200)
    assert.equal((await jsonReq(base, 'GET', `${basePath}/admin`, issued.view.token)).status, 403)
    const adminsAfterRevoke = await jsonReq(base, 'GET', `${basePath}/admins`, ownerToken)
    assert.equal(adminsAfterRevoke.body.admins.length, 2)
    assert.equal(adminsAfterRevoke.body.admins.some((admin: any) => admin.id === issued.view.id), false)

    // 可删除角色可以删除系统
    const second = await jsonReq(base, 'POST', '/api/enroll/systems', null, { title: '待删除系统' })
    assert.equal(second.status, 201)
    const secondId = second.body.system.id as string
    const secondToken = second.body.ownerToken as string
    createdTokens.push(secondToken)
    const secondDeleteAdmin = await jsonReq(base, 'POST', `/api/enroll/systems/${secondId}/admins`, secondToken, {
      label: '删除管理员', role: 'delete',
    })
    assert.equal(secondDeleteAdmin.status, 201)
    createdTokens.push(secondDeleteAdmin.body.token)
    assert.equal((await jsonReq(base, 'POST', `/api/enroll/systems/${secondId}/confirm-policy`,
      secondDeleteAdmin.body.token, { confirmCancelWaitlist: false })).status, 200)
    assert.equal((await jsonReq(base, 'POST', `/api/enroll/systems/${secondId}/delete`,
      secondDeleteAdmin.body.token)).status, 200)
    assert.equal((await jsonReq(base, 'GET', `/api/enroll/systems/${secondId}/public`)).status, 404)
    assert.equal((await jsonReq(base, 'POST', `/api/enroll/systems/${secondId}/confirm-policy`,
      secondDeleteAdmin.body.token, { confirmDrop: false })).status, 404)
  } finally {
    await live.close()
  }

  // 重启后管理员凭证摘要、角色与确认策略仍然生效，且持久化文件不含明文 token
  const persisted = readFileSync(join(dir, 'enroll.json'), 'utf8')
  for (const token of createdTokens) {
    assert.equal(persisted.includes(token), false, '持久化文件不得包含明文管理凭证')
  }
  const restarted = await boot(dir)
  try {
    const basePath = `/api/enroll/systems/${systemId}`
    const publicState = await jsonReq(restarted.base, 'GET', `${basePath}/public`)
    assert.equal(publicState.status, 200)
    assert.equal(publicState.body.state.system.confirmDrop, false)
    assert.equal(publicState.body.state.system.confirmCancelWaitlist, true)

    const manageState = await jsonReq(restarted.base, 'GET', `${basePath}/admin`, issued.manage.token)
    assert.equal(manageState.status, 200)
    assert.equal(manageState.body.state.role, 'manage')
    assert.deepEqual(manageState.body.state.admins, [])
    assert.equal((await jsonReq(restarted.base, 'GET', `${basePath}/admin`, issued.view.token)).status, 403)

    const admins = await jsonReq(restarted.base, 'GET', `${basePath}/admins`, ownerToken)
    assert.equal(admins.status, 200)
    assert.equal(admins.body.admins.length, 2)
    const roles = admins.body.admins.map((admin: any) => admin.role).sort()
    assert.deepEqual(roles, ['delete', 'manage'])
    assert.equal(admins.text.includes(issued.manage.token), false)
    assert.equal((await jsonReq(restarted.base, 'GET', `${basePath}/admin`, ownerToken)).body.state.role, 'owner')
  } finally {
    await restarted.close()
  }
})
