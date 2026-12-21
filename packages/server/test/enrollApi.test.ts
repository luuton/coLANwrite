import { inflateRawSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import WebSocket from 'ws'
import type {
  EnrollAdminState, EnrollIdentifyResponse, EnrollPublicState, EnrollResponse, EnrollStatePush,
} from '@colanwrite/shared/enroll'
import type { EnrollIdentityVerifier } from '../src/enroll.ts'
import { startStack } from '../src/stack.ts'

let seq = 0
function nonce(): string {
  seq += 1
  return `api_nonce_${seq}_${Math.random().toString(36).slice(2, 10)}`
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(condition: () => boolean, label = 'condition', timeout = 3000): Promise<void> {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeout) throw new Error(`timeout waiting for ${label}`)
    await sleep(10)
  }
}

type StackExtra = Omit<Partial<Parameters<typeof startStack>[0]>, 'port' | 'tls'> & Record<string, unknown>

async function startApi(extra: StackExtra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-enroll-api-'))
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
      ...extra,
    })
  } finally {
    console.log = oldLog
  }
  const address = stack.server.address() as AddressInfo
  const base = `http://127.0.0.1:${address.port}`
  const wsBase = `ws://127.0.0.1:${address.port}`
  let closed = false
  return {
    stack, base, wsBase, dir,
    async close() {
      if (closed) return
      closed = true
      await stack.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

interface ApiResult { status: number; body: any; headers: Headers }

/** 读取 ZIP 条目名与文本内容（兼容 STORED 与 DEFLATE + data descriptor 的流式导出） */
function readZipContents(bytes: Uint8Array): { names: string[]; text: string } {
  const buf = Buffer.from(bytes)
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  assert.ok(eocd >= 0, '应包含 ZIP 目录结束记录')
  const count = buf.readUInt16LE(eocd + 10)
  let offset = buf.readUInt32LE(eocd + 16)
  const names: string[] = []
  const texts: string[] = []
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(offset), 0x02014b50, '中央目录条目签名')
    const method = buf.readUInt16LE(offset + 10)
    const compSize = buf.readUInt32LE(offset + 20)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localOffset = buf.readUInt32LE(offset + 42)
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    names.push(name)
    assert.equal(buf.readUInt32LE(localOffset), 0x04034b50, '本地文件头签名')
    const localNameLen = buf.readUInt16LE(localOffset + 26)
    const localExtraLen = buf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const data = buf.subarray(dataStart, dataStart + compSize)
    if (method === 8) texts.push(inflateRawSync(data).toString('utf8'))
    else if (method === 0) texts.push(data.toString('utf8'))
    offset += 46 + nameLen + extraLen + commentLen
  }
  return { names, text: names.join('\n') + '\n' + texts.join('\n') }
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
  if (text) { try { parsed = JSON.parse(text) } catch { parsed = text } }
  return { status: res.status, body: parsed, headers: res.headers }
}

async function createSystem(
  base: string,
  title: string,
  courses: Array<{ id: string; title: string; capacity: number }> = [],
  opts: { autoStart?: boolean } = {},
): Promise<{ id: string; title: string; ownerToken: string; raw: any }> {
  const res = await request(base, 'POST', '/api/enroll/systems', { title, courses })
  assert.equal(res.status, 201, `create system failed: ${JSON.stringify(res.body)}`)
  const id = res.body.system.id as string
  const ownerToken = res.body.ownerToken as string
  if (opts.autoStart !== false) {
    const started = await request(base, 'POST', `/api/enroll/systems/${id}/start`, undefined, ownerToken)
    assert.equal(started.status, 200, `start system failed: ${JSON.stringify(started.body)}`)
    assert.equal(started.body.system.phase, 'open')
  }
  return {
    id,
    title: res.body.system.title as string,
    ownerToken,
    raw: res.body,
  }
}

async function identify(base: string, systemId: string, body: Record<string, unknown>): Promise<ApiResult> {
  return request(base, 'POST', `/api/enroll/systems/${systemId}/identify`, body)
}

async function enrollRequest(
  base: string,
  systemId: string,
  action: 'enroll' | 'drop',
  body: Record<string, unknown>,
  token?: string,
): Promise<ApiResult> {
  return request(base, 'POST', `/api/enroll/systems/${systemId}/${action}`, body, token)
}

test('选课 HTTP API：创建系统、公开脱敏、身份识别、凭 token 选课/退课与幂等', { timeout: 15_000 }, async (t) => {
  const app = await startApi()
  t.after(() => app.close())

  const info = await request(app.base, 'GET', '/api/info')
  assert.equal(info.status, 200)
  assert.equal(info.body.capabilities.enroll, true)
  assert.equal(info.body.capabilities.forms, true)
  assert.equal(info.body.endpoints.enroll, '/api/enroll')
  assert.equal(info.body.endpoints.enrollEvents, '/enroll-ws')

  const noBody = await fetch(app.base + '/api/enroll/systems', { method: 'POST' })
  assert.equal(noBody.status, 400)
  const brokenBody = await fetch(app.base + '/api/enroll/systems', { method: 'POST', body: '{broken' })
  assert.equal(brokenBody.status, 400)
  const invalidCreate = await request(app.base, 'POST', '/api/enroll/systems', {
    title: 'x', courses: [{ id: 'c1', title: 'x', capacity: 0 }],
  })
  assert.equal(invalidCreate.status, 400)

  const created = await createSystem(app.base, '2026 选课', [
    { id: 'cs101', title: '并发抢课', capacity: 10 },
    { id: 'cs102', title: '第二门', capacity: 3 },
  ], { autoStart: false })
  assert.match(created.id, /^[A-Z0-9]{6}$/)
  assert.equal(created.title, '2026 选课')
  assert.match(created.ownerToken, /^[0-9a-f]{64}$/)
  assert.equal('ownerHash' in created.raw.system, false)
  assert.equal(JSON.stringify(created.raw.system).includes(created.ownerToken), false)
  const sid = created.id
  const owner = created.ownerToken

  assert.equal((await request(app.base, 'GET', '/api/enroll')).status, 404)

  const anonPublic = await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`)
  assert.equal(anonPublic.status, 200)
  const state = anonPublic.body.state as EnrollPublicState
  assert.equal(state.system.id, sid)
  assert.equal(state.system.phase, 'pending')
  assert.equal(state.system.startAt, null)
  assert.equal(state.courses.length, 2)
  assert.deepEqual(state.courses.map((c) => c.id), ['cs101', 'cs102'])
  const cs101 = state.courses[0]!
  assert.equal(cs101.capacity, 10)
  assert.equal(cs101.used, 0)
  assert.equal(cs101.remaining, 10)
  assert.equal(cs101.version, 0)
  assert.equal('roster' in cs101, false)
  assert.equal(state.viewer, null)
  assert.deepEqual(state.identity, { provider: 'local-placeholder', provisional: true })
  assert.equal(JSON.stringify(state).includes('ownerHash'), false)
  assert.equal((await request(app.base, 'GET', '/api/enroll/systems/ZZZZZZ/public')).status, 404)
  assert.equal((await request(app.base, 'GET', '/api/enroll/systems/bad/public')).status, 400)

  assert.equal((await request(app.base, 'GET', `/api/enroll/systems/${sid}/admin`)).status, 401)
  assert.equal((await request(app.base, 'GET', `/api/enroll/systems/${sid}/admin`, undefined, 'f'.repeat(64))).status, 403)
  const admin = await request(app.base, 'GET', `/api/enroll/systems/${sid}/admin`, undefined, owner)
  assert.equal(admin.status, 200)
  assert.deepEqual((admin.body.state as EnrollAdminState).courses[0]!.roster, [])
  const overCapOwner = await request(
    app.base, 'GET', `/api/enroll/systems/${sid}/admin`, undefined, owner + '0'.repeat(65),
  )
  assert.equal(overCapOwner.status, 401, '创建者 Bearer token 仍受 128 长度上限约束')

  // 预留身份识别接口：默认占位实现
  const badIdentify = await identify(app.base, sid, { studentId: 'bad id' })
  assert.equal(badIdentify.status, 400)
  assert.equal(badIdentify.body.reason, 'INVALID')
  assert.equal((await identify(app.base, 'ZZZZZZ', { studentId: 'S001' })).status, 404)
  const noIdentifyBody = await fetch(app.base + `/api/enroll/systems/${sid}/identify`, { method: 'POST' })
  assert.equal(noIdentifyBody.status, 400)
  const idA = await identify(app.base, sid, { studentId: ' S001 ', displayName: ' 张三 ' })
  assert.equal(idA.status, 200)
  const identifyBody = idA.body as EnrollIdentifyResponse
  assert.equal(identifyBody.ok, true)
  if (!identifyBody.ok) throw new Error('identify failed')
  const tokenA = identifyBody.identityToken
  assert.ok(tokenA.length >= 16)
  assert.ok(tokenA.length > 128, '签名身份 token 不应受创建者 128 字节上限限制')
  assert.ok(tokenA.length <= 2048)
  assert.equal(identifyBody.identity.studentId, 'S001')
  assert.equal(identifyBody.identity.displayName, '张三')
  assert.equal(identifyBody.identity.provider, 'local-placeholder')
  assert.equal(identifyBody.identity.provisional, true)
  assert.equal(JSON.stringify(identifyBody.identity).includes('owner'), false)

  // 公开快照带身份 token 时只返回本人状态；无效/超长 token 明确 401
  const badTokenPublic = await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`, undefined, 'not-a-real-token-value')
  assert.equal(badTokenPublic.status, 401)
  assert.equal(badTokenPublic.body.reason, 'IDENTITY_REQUIRED')
  const oversizedPublic = await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`, undefined, 'x'.repeat(2049))
  assert.equal(oversizedPublic.status, 401, '超过身份 token 上限的 Bearer 不能降级为匿名')
  assert.equal(oversizedPublic.body.reason, 'IDENTITY_REQUIRED')
  const emptyBearerPublic = await fetch(app.base + `/api/enroll/systems/${sid}/public`, {
    headers: { Authorization: 'Bearer' },
  })
  assert.equal(emptyBearerPublic.status, 401, '存在但格式错误的 Authorization 不能降级为匿名')
  const malformedBearerPublic = await fetch(app.base + `/api/enroll/systems/${sid}/public`, {
    headers: { Authorization: 'Basic abc' },
  })
  assert.equal(malformedBearerPublic.status, 401, '非 Bearer Authorization 不能降级为匿名')
  const mine = await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`, undefined, tokenA)
  assert.equal(mine.status, 200)
  const mineState = mine.body.state as EnrollPublicState
  assert.equal(mineState.viewer?.studentId, 'S001')
  assert.equal(mineState.viewer?.displayName, '张三')
  assert.deepEqual(mineState.viewer?.enrolled, [])

  // 选课/退课必须带有效 identityToken；请求体里的 studentId 不被信任
  const noTokenEnroll = await enrollRequest(app.base, sid, 'enroll', {
    courseId: 'cs101', studentId: 'EVIL', nonce: nonce(),
  })
  assert.equal(noTokenEnroll.status, 401)
  assert.equal(noTokenEnroll.body.reason, 'IDENTITY_REQUIRED')
  assert.equal(noTokenEnroll.body.studentId, '')
  const wrongTokenEnroll = await enrollRequest(app.base, sid, 'enroll', {
    courseId: 'cs101', identityToken: 'wrong-token-value-123456', nonce: nonce(),
  })
  assert.equal(wrongTokenEnroll.status, 401)

  // 未开始阶段可查看课程，但选课/退课必须被拒绝
  const tooEarly = await enrollRequest(app.base, sid, 'enroll', {
    courseId: 'cs101', identityToken: tokenA, nonce: nonce(),
  })
  assert.equal(tooEarly.status, 200)
  assert.equal(tooEarly.body.ok, false)
  assert.equal(tooEarly.body.reason, 'NOT_STARTED')
  const tooEarlyDrop = await enrollRequest(app.base, sid, 'drop', {
    courseId: 'cs101', identityToken: tokenA, nonce: nonce(),
  })
  assert.equal(tooEarlyDrop.body.reason, 'NOT_STARTED')
  const startNoAuth = await request(app.base, 'POST', `/api/enroll/systems/${sid}/start`)
  assert.equal(startNoAuth.status, 401)
  const startWrongAuth = await request(app.base, 'POST', `/api/enroll/systems/${sid}/start`, undefined, 'f'.repeat(64))
  assert.equal(startWrongAuth.status, 403)
  const started = await request(app.base, 'POST', `/api/enroll/systems/${sid}/start`, undefined, owner)
  assert.equal(started.status, 200)
  assert.equal(started.body.system.phase, 'open')
  assert.equal(started.body.system.startAt, null)
  assert.equal(typeof started.body.system.startedAt, 'number')
  const startAgain = await request(app.base, 'POST', `/api/enroll/systems/${sid}/start`, undefined, owner)
  assert.equal(startAgain.status, 200, '重复手动开始幂等')
  assert.equal(startAgain.body.system.startedAt, started.body.system.startedAt)

  const nA = nonce()
  const first = await enrollRequest(app.base, sid, 'enroll', {
    courseId: 'cs101', identityToken: tokenA, nonce: nA, studentId: 'EVIL', displayName: '伪造',
  })
  assert.equal(first.status, 200)
  const firstBody = first.body as EnrollResponse
  assert.equal(firstBody.ok, true)
  assert.equal(firstBody.studentId, 'S001', '服务端以 identityToken 解析出的学号为准')
  assert.equal(firstBody.seat, 1)
  assert.equal(firstBody.version, 1)
  assert.equal(firstBody.used, 1)
  const replay = await enrollRequest(app.base, sid, 'enroll', { courseId: 'cs101', identityToken: tokenA, nonce: nA })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.ok, true)
  assert.equal(replay.body.idempotent, true)
  assert.equal(replay.body.version, 1)
  const reuse = await enrollRequest(app.base, sid, 'enroll', { courseId: 'cs102', identityToken: tokenA, nonce: nA })
  assert.equal(reuse.status, 400)
  assert.equal(reuse.body.reason, 'NONCE_REUSED')

  const idB = await identify(app.base, sid, { studentId: 'S002' })
  assert.equal(idB.status, 200)
  const tokenB = idB.body.identityToken as string
  const second = await enrollRequest(app.base, sid, 'enroll', { courseId: 'cs101', identityToken: tokenB, nonce: nonce() })
  assert.equal(second.status, 200)
  assert.equal(second.body.ok, true)
  assert.equal(second.body.seat, 2)

  const anonAfter = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`)).body.state as EnrollPublicState
  assert.equal(anonAfter.courses[0]!.used, 2)
  assert.equal(anonAfter.courses[0]!.remaining, 8)
  assert.equal(JSON.stringify(anonAfter).includes('S001'), false)
  assert.equal(JSON.stringify(anonAfter).includes('S002'), false)
  const mineAfter = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`, undefined, tokenA)).body.state as EnrollPublicState
  assert.deepEqual(mineAfter.viewer?.enrolled, [{ courseId: 'cs101', seat: 1 }])
  assert.equal(JSON.stringify(mineAfter).includes('S002'), false, '带身份快照也不能出现他人学号')
  const bView = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`, undefined, tokenB)).body.state as EnrollPublicState
  assert.deepEqual(bView.viewer?.enrolled, [{ courseId: 'cs101', seat: 2 }])
  assert.equal(JSON.stringify(bView).includes('S001'), false)

  const noTokenDrop = await enrollRequest(app.base, sid, 'drop', { courseId: 'cs101', nonce: nonce() })
  assert.equal(noTokenDrop.status, 401)
  assert.equal(noTokenDrop.body.reason, 'IDENTITY_REQUIRED')
  const drop = await enrollRequest(app.base, sid, 'drop', { courseId: 'cs101', identityToken: tokenB, nonce: nonce() })
  assert.equal(drop.status, 200)
  assert.equal(drop.body.ok, true)
  assert.equal(drop.body.seat, null)
  assert.equal(drop.body.used, 1)
  const notEnrolled = await enrollRequest(app.base, sid, 'drop', { courseId: 'cs101', identityToken: tokenB, nonce: nonce() })
  assert.equal(notEnrolled.status, 200)
  assert.equal(notEnrolled.body.ok, false)
  assert.equal(notEnrolled.body.reason, 'NOT_ENROLLED')
  const missingCourse = await enrollRequest(app.base, sid, 'enroll', { courseId: 'nope', identityToken: tokenA, nonce: nonce() })
  assert.equal(missingCourse.status, 404)
  assert.equal(missingCourse.body.reason, 'COURSE_NOT_FOUND')
  const missingDrop = await enrollRequest(app.base, sid, 'drop', { courseId: 'nope', identityToken: tokenA, nonce: nonce() })
  assert.equal(missingDrop.status, 404)
  assert.equal(missingDrop.body.reason, 'COURSE_NOT_FOUND')
  const invalidNonce = await enrollRequest(app.base, sid, 'enroll', { courseId: 'cs101', identityToken: tokenA, nonce: 'bad nonce' })
  assert.equal(invalidNonce.status, 400)
  assert.equal(invalidNonce.body.reason, 'INVALID')
  const malformed = await fetch(app.base + `/api/enroll/systems/${sid}/enroll`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{broken',
  })
  assert.equal(malformed.status, 400)
  assert.equal((await malformed.json() as any).reason, 'INVALID')
  assert.equal((await enrollRequest(app.base, 'ZZZZZZ', 'enroll', { courseId: 'cs101', nonce: nonce() })).status, 404)
  assert.equal((await enrollRequest(app.base, 'bad', 'enroll', { courseId: 'cs101', nonce: nonce() })).status, 400)
  // 退课后剩余名额和公开状态同步
  const finalPublic = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`)).body.state as EnrollPublicState
  assert.equal(finalPublic.courses[0]!.used, 1)
  assert.equal(finalPublic.courses[0]!.remaining, 9)
  assert.equal(finalPublic.courses[0]!.version, 3)

  // 关闭选课：学生端仍能查看课程与个人选课结果，但不能再选课/退课
  const closeNoAuth = await request(app.base, 'POST', `/api/enroll/systems/${sid}/close`)
  assert.equal(closeNoAuth.status, 401)
  const closed = await request(app.base, 'POST', `/api/enroll/systems/${sid}/close`, undefined, owner)
  assert.equal(closed.status, 200)
  assert.equal(closed.body.system.phase, 'closed')
  assert.equal(typeof closed.body.system.closedAt, 'number')
  const afterCloseEnroll = await enrollRequest(app.base, sid, 'enroll', { courseId: 'cs102', identityToken: tokenA, nonce: nonce() })
  assert.equal(afterCloseEnroll.status, 200)
  assert.equal(afterCloseEnroll.body.ok, false)
  assert.equal(afterCloseEnroll.body.reason, 'CLOSED')
  const afterCloseDrop = await enrollRequest(app.base, sid, 'drop', { courseId: 'cs101', identityToken: tokenA, nonce: nonce() })
  assert.equal(afterCloseDrop.body.reason, 'CLOSED')
  const resultMine = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`, undefined, tokenA)).body.state as EnrollPublicState
  assert.equal(resultMine.system.phase, 'closed')
  assert.deepEqual(resultMine.viewer?.enrolled, [{ courseId: 'cs101', seat: 1 }])
  const restartClosed = await request(app.base, 'POST', `/api/enroll/systems/${sid}/start`, undefined, owner)
  assert.equal(restartClosed.status, 409)
})

test('身份识别预留接口：可通过 StackOptions 注入真实 verifier，失败原因和 HTTP 状态正确映射', { timeout: 10_000 }, async (t) => {
  const calls: Array<{ systemId: string; studentId: string; credential?: string }> = []
  const verifier: EnrollIdentityVerifier = {
    name: 'campus-sso',
    provisional: false,
    async verify(context) {
      calls.push({
        systemId: context.systemId,
        studentId: context.studentId,
        ...(context.credential !== undefined ? { credential: context.credential } : {}),
      })
      if (!context.credential) return { ok: false, reason: 'REJECTED', error: '缺少认证票据' }
      if (context.credential === 'down') return { ok: false, reason: 'UNAVAILABLE', error: '认证中心不可用' }
      if (context.credential === 'boom') throw new Error('upstream exploded')
      return {
        ok: true,
        studentId: 'S999999',
        displayName: '认证姓名',
        provider: 'campus-sso',
        provisional: false,
      }
    },
  }
  const app = await startApi({ enrollIdentityVerifier: verifier })
  t.after(() => app.close())
  const sys = await createSystem(app.base, '统一认证系统', [{ id: 'c1', title: '课程', capacity: 2 }])
  const pub = (await request(app.base, 'GET', `/api/enroll/systems/${sys.id}/public`)).body.state as EnrollPublicState
  assert.deepEqual(pub.identity, { provider: 'campus-sso', provisional: false })

  const rejected = await identify(app.base, sys.id, { studentId: 'FAKE' })
  assert.equal(rejected.status, 401)
  assert.equal(rejected.body.ok, false)
  assert.equal(rejected.body.reason, 'REJECTED')
  assert.equal(rejected.body.error, '缺少认证票据')
  const down = await identify(app.base, sys.id, { studentId: 'FAKE', credential: 'down' })
  assert.equal(down.status, 503)
  assert.equal(down.body.reason, 'UNAVAILABLE')
  const boom = await identify(app.base, sys.id, { studentId: 'FAKE', credential: 'boom' })
  assert.equal(boom.status, 503)
  assert.equal(boom.body.reason, 'UNAVAILABLE')

  const ok = await identify(app.base, sys.id, { studentId: 'FAKE', credential: 'ticket-123', displayName: '被忽略' })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.identity.studentId, 'S999999', '身份以 verifier 结果为准')
  assert.equal(ok.body.identity.displayName, '认证姓名')
  assert.equal(ok.body.identity.provider, 'campus-sso')
  assert.equal(ok.body.identity.provisional, false)
  assert.equal(calls.at(-1)!.credential, 'ticket-123')
  assert.equal(calls.at(-1)!.studentId, 'FAKE')
  assert.equal(calls.at(-1)!.systemId, sys.id)

  const token = ok.body.identityToken as string
  const enrolled = await enrollRequest(app.base, sys.id, 'enroll', { courseId: 'c1', identityToken: token, nonce: nonce() })
  assert.equal(enrolled.status, 200)
  assert.equal(enrolled.body.ok, true)
  assert.equal(enrolled.body.studentId, 'S999999')
  const view = (await request(app.base, 'GET', `/api/enroll/systems/${sys.id}/public`, undefined, token)).body.state as EnrollPublicState
  assert.equal(view.viewer?.studentId, 'S999999')
  assert.equal(view.viewer?.displayName, '认证姓名')
  assert.deepEqual(view.viewer?.enrolled, [{ courseId: 'c1', seat: 1 }])
  assert.equal(JSON.stringify(view).includes('FAKE'), false)
})

test('选课管理后台 API：仅创建者能管理课程，完整名单只在 admin 接口可见', { timeout: 15_000 }, async (t) => {
  const app = await startApi()
  t.after(() => app.close())
  const sys = await createSystem(app.base, '课程管理', [{ id: 'c1', title: '已有课程', capacity: 2 }])
  const other = await createSystem(app.base, '另一个系统', [{ id: 'x1', title: '别家课程', capacity: 1 }])
  const sid = sys.id
  const owner = sys.ownerToken

  assert.equal((await request(app.base, 'GET', '/api/enroll/systems/ZZZZZZ/admin')).status, 404)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses`, { id: 'c2', title: 'x', capacity: 1 })).status, 401)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses`, { id: 'c2', title: 'x', capacity: 1 }, 'f'.repeat(64))).status, 403)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses`, { id: 'c2', title: 'x', capacity: 1 }, other.ownerToken)).status, 403, '别家系统的凭证不能管理本系统')
  assert.equal((await request(app.base, 'POST', '/api/enroll/systems/ZZZZZZ/courses', { id: 'c2', title: 'x', capacity: 1 }, owner)).status, 404)

  const added = await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses`, {
    id: 'c2', title: ' 数据结构 ', capacity: 2,
  }, owner)
  assert.equal(added.status, 201)
  assert.equal(added.body.course.id, 'c2')
  assert.equal(added.body.course.title, '数据结构')
  assert.equal(added.body.course.used, 0)
  assert.equal(added.body.course.remaining, 2)
  assert.deepEqual(added.body.course.roster, [])
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses`, { id: 'c2', title: '重复', capacity: 1 }, owner)).status, 409)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses`, { id: 'c3', title: 'x', capacity: 0 }, owner)).status, 400)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses`, { id: 'Bad Id', title: 'x', capacity: 1 }, owner)).status, 400)
  const badCourseBody = await fetch(app.base + `/api/enroll/systems/${sid}/courses`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner}` }, body: '{oops',
  })
  assert.equal(badCourseBody.status, 400)

  const idA = await identify(app.base, sid, { studentId: 'S001' })
  const idB = await identify(app.base, sid, { studentId: 'S002' })
  const idC = await identify(app.base, sid, { studentId: 'S003' })
  const tokenA = idA.body.identityToken as string
  const tokenB = idB.body.identityToken as string
  const tokenC = idC.body.identityToken as string
  assert.equal((await enrollRequest(app.base, sid, 'enroll', { courseId: 'c1', identityToken: tokenA, nonce: nonce() })).body.seat, 1)
  assert.equal((await enrollRequest(app.base, sid, 'enroll', { courseId: 'c1', identityToken: tokenB, nonce: nonce() })).body.seat, 2)
  const full = await enrollRequest(app.base, sid, 'enroll', { courseId: 'c1', identityToken: tokenC, nonce: nonce() })
  assert.equal(full.status, 200)
  assert.equal(full.body.ok, false)
  assert.equal(full.body.reason, 'FULL')

  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/c1/update`, { capacity: 3 })).status, 401)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/c1/update`, { capacity: 3 }, other.ownerToken)).status, 403)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/c1/update`, {}, owner)).status, 400)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/c1/update`, { capacity: 1 }, owner)).status, 409)
  const updated = await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/c1/update`, {
    title: '新标题', capacity: 3,
  }, owner)
  assert.equal(updated.status, 200)
  assert.equal(updated.body.course.title, '新标题')
  assert.equal(updated.body.course.capacity, 3)
  assert.equal(updated.body.course.used, 2)
  assert.equal(updated.body.course.remaining, 1)
  assert.equal(updated.body.course.version, 3)
  assert.deepEqual(updated.body.course.roster, ['S001', 'S002'])
  const noop = await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/c1/update`, {
    title: '新标题', capacity: 3,
  }, owner)
  assert.equal(noop.status, 200)
  assert.equal(noop.body.course.version, 3)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/zzz/update`, { capacity: 3 }, owner)).status, 404)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/zzz/remove`, undefined, owner)).status, 404)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/c1/remove`, undefined, owner)).status, 409)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/c2/remove`)).status, 401)
  const removed = await request(app.base, 'POST', `/api/enroll/systems/${sid}/courses/c2/remove`, undefined, owner)
  assert.equal(removed.status, 200)
  assert.equal(removed.body.ok, true)

  assert.equal((await request(app.base, 'GET', `/api/enroll/systems/${sid}/admin`, undefined, other.ownerToken)).status, 403)
  const admin = await request(app.base, 'GET', `/api/enroll/systems/${sid}/admin`, undefined, owner)
  assert.equal(admin.status, 200)
  const adminState = admin.body.state as EnrollAdminState
  assert.equal(adminState.courses.length, 1)
  assert.equal(adminState.courses[0]!.id, 'c1')
  assert.deepEqual(adminState.courses[0]!.roster, ['S001', 'S002'])
  assert.equal(adminState.courses[0]!.used, 2)
  assert.equal(adminState.courses[0]!.capacity, 3)
  assert.equal(JSON.stringify(adminState).includes(owner), false)
  assert.equal(JSON.stringify(adminState).includes('ownerHash'), false)

  const pub = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`)).body.state as EnrollPublicState
  assert.equal(pub.courses.length, 1)
  assert.equal(pub.courses[0]!.title, '新标题')
  assert.equal(pub.courses[0]!.used, 2)
  assert.equal(pub.courses[0]!.remaining, 1)
  assert.equal(JSON.stringify(pub).includes('S001'), false)
  assert.equal(JSON.stringify(pub).includes('S002'), false)
  const mine = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`, undefined, tokenA)).body.state as EnrollPublicState
  assert.equal(JSON.stringify(mine).includes('S002'), false)
  assert.deepEqual(mine.viewer?.enrolled, [{ courseId: 'c1', seat: 1 }])
})

function watchEnrollWs(wsBase: string, systemId: string) {
  const ws = new WebSocket(`${wsBase}/enroll-ws?system=${encodeURIComponent(systemId)}`)
  const messages: EnrollStatePush[] = []
  ws.on('message', (data) => { messages.push(JSON.parse(data.toString()) as EnrollStatePush) })
  ws.on('error', () => { /* 测试中断开连接时由 close 触发，不视为未捕获异常 */ })
  return { ws, messages, opened: once(ws, 'open') }
}

test('候补 HTTP/WS：只公开人数，个人排名由身份令牌确定，管理权限隔离，递补后刷新结果', async t => {
  const app = await startApi({ auditFile: null })
  const { id, ownerToken } = await createSystem(app.base, '候补', [{ id: 'c1', title: '课程', capacity: 1 }])
  const base = app.base + '/api/enroll/systems/' + id
  const live = watchEnrollWs(app.wsBase, id)
  t.after(async () => { live.ws.terminate(); await app.close() })
  await live.opened
  await waitFor(() => live.messages.length === 1)
  assert.equal(live.messages[0]!.state.courses[0]!.waitingCount, 0)
  const token = async (studentId: string): Promise<string> => (await identify(app.base, id, { studentId })).body.identityToken
  const a = await token('studentA')
  const b = await token('studentB')
  const c = await token('studentC')
  const post = (path: string, identityToken: string) => request(base, 'POST', '/' + path, {
    courseId: 'c1', studentId: 'other', identityToken, nonce: nonce(),
  })
  const mine = async (identityToken: string): Promise<EnrollPublicState> => (
    await request(base, 'GET', '/public', undefined, identityToken)
  ).body.state
  assert.equal((await post('waitlist', '')).status, 401)
  assert.equal((await post('enroll', a)).body.ok, true)
  assert.equal((await post('waitlist', b)).body.position, 1)
  assert.equal((await post('waitlist', c)).body.position, 2)
  await waitFor(() => live.messages.at(-1)?.state.courses[0]?.waitingCount === 2)
  const state = await mine(c)
  assert.deepEqual(state.viewer?.waiting, [{ courseId: 'c1', position: 2 }])
  assert.doesNotMatch(JSON.stringify(state), /studentA|studentB|roster|waitlist/)
  assert.equal((await post('waitlist/cancel', c)).body.ok, true)
  assert.equal((await post('waitlist', c)).body.position, 2)
  const remove = (token?: string) => request(base, 'POST', '/waitlist/remove', {
    courseId: 'c1', studentId: 'studentB',
  }, token)
  assert.equal((await remove()).status, 401)
  assert.equal((await remove('f'.repeat(64))).status, 403)
  const removed = await remove(ownerToken)
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.body.state.courses[0].waitlist, ['studentC'])
  assert.deepEqual((await mine(c)).viewer?.waiting, [{ courseId: 'c1', position: 1 }])
  const drop = await post('drop', a)
  assert.equal(drop.body.used, 1)
  await waitFor(() => live.messages.at(-1)?.state.courses[0]?.version === drop.body.version)
  assert.equal(live.messages.at(-1)!.state.courses[0]!.waitingCount, 0)
  assert.doesNotMatch(JSON.stringify(live.messages), /student[ABC]|roster|waitlist|identityToken/)
  assert.deepEqual((await mine(c)).viewer?.enrolled, [{ courseId: 'c1', seat: 1 }])
  assert.deepEqual((await mine(c)).viewer?.waiting, [])
  const config = await request(base, 'POST', '/identity-config', { allowedStudentIds: ['studentC'] }, ownerToken)
  assert.equal(config.status, 200)
  assert.equal((await post('waitlist', b)).body.reason, 'NOT_ELIGIBLE')
  assert.equal((await post('drop', c)).body.ok, true)
  assert.equal((await post('enroll', a)).body.reason, 'NOT_ELIGIBLE')
})

function expectUpgradeRejected(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { ws.terminate() } catch { /* ignore */ }
      reject(new Error('升级拒绝等待超时'))
    }, 3000)
    const finish = (status: number | null, error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { ws.terminate() } catch { /* ignore */ }
      if (error) reject(error)
      else resolve(status ?? 0)
    }
    ws.on('unexpected-response', (_req, res) => {
      const status = res.statusCode ?? 0
      res.resume()
      finish(status)
    })
    ws.on('open', () => finish(null, new Error('不应成功建立连接')))
    ws.on('error', () => finish(0))
    ws.on('close', () => finish(0))
  })
}

test('选课生命周期 API：定时开始、到点自动广播、个人选课结果与手动关闭', { timeout: 15_000 }, async (t) => {
  const app = await startApi()
  const sockets: WebSocket[] = []
  t.after(async () => {
    for (const socket of sockets) { try { socket.terminate() } catch { /* 已断开 */ } }
    await app.close()
  })
  const sys = await createSystem(app.base, '定时 API', [{ id: 'c1', title: '课程', capacity: 2 }], { autoStart: false })
  const sid = sys.id
  const owner = sys.ownerToken
  const live = watchEnrollWs(app.wsBase, sid)
  sockets.push(live.ws)
  await live.opened
  await waitFor(() => live.messages.length >= 1, '首帧')
  assert.equal(live.messages[0]!.state.system.phase, 'pending')

  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/schedule`, { startAt: Date.now() + 60_000 })).status, 401)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/schedule`, { startAt: Date.now() + 60_000 }, 'f'.repeat(64))).status, 403)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/schedule`, {}, owner)).status, 400)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/schedule`, { startAt: 'bad' }, owner)).status, 400)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/schedule`, { startAt: Date.now() - 1000 }, owner)).status, 400)
  const far = await request(app.base, 'POST', `/api/enroll/systems/${sid}/schedule`, { startAt: Date.now() + 600_000 }, owner)
  assert.equal(far.status, 200)
  assert.equal(far.body.system.phase, 'pending')
  assert.equal(typeof far.body.system.startAt, 'number')
  const cancelled = await request(app.base, 'POST', `/api/enroll/systems/${sid}/schedule`, { startAt: null }, owner)
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.body.system.startAt, null)

  const target = Date.now() + 700
  const scheduled = await request(app.base, 'POST', `/api/enroll/systems/${sid}/schedule`, { startAt: target }, owner)
  assert.equal(scheduled.status, 200)
  assert.equal(scheduled.body.system.startAt, target)
  await waitFor(() => live.messages.some((msg) => msg.state.system.startAt === target), '定时广播', 2000)
  await waitFor(() => live.messages.some((msg) => msg.state.system.phase === 'open'), '到点自动开始', 4000)
  const opened = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`)).body.state as EnrollPublicState
  assert.equal(opened.system.phase, 'open')
  assert.equal(opened.system.startAt, null)
  assert.equal(opened.system.startedAt, target)
  assert.equal(opened.courses[0]!.title, '课程', '开始前/开始后均可查看课程')

  const identified = await identify(app.base, sid, { studentId: 'S001' })
  const token = identified.body.identityToken as string
  const enrolled = await enrollRequest(app.base, sid, 'enroll', { courseId: 'c1', identityToken: token, nonce: nonce() })
  assert.equal(enrolled.body.ok, true)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/schedule`, { startAt: Date.now() + 60_000 }, owner)).status, 409, '进行中不能再改定时开始')

  const closed = await request(app.base, 'POST', `/api/enroll/systems/${sid}/close`, undefined, owner)
  assert.equal(closed.status, 200)
  assert.equal(closed.body.system.phase, 'closed')
  assert.equal(typeof closed.body.system.closedAt, 'number')
  await waitFor(() => live.messages.some((msg) => msg.state.system.phase === 'closed'), '关闭广播', 2000)
  const result = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`, undefined, token)).body.state as EnrollPublicState
  assert.equal(result.system.phase, 'closed')
  assert.deepEqual(result.viewer?.enrolled, [{ courseId: 'c1', seat: 1 }], '结束后可查看个人结果')
  assert.equal((await enrollRequest(app.base, sid, 'drop', { courseId: 'c1', identityToken: token, nonce: nonce() })).body.reason, 'CLOSED')
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/start`, undefined, owner)).status, 409)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sid}/close`, undefined, owner)).status, 200, '重复关闭幂等')
})

test('选课生命周期 API：定时结束设置/更新/取消、顺序校验、到点自动关闭广播与关闭后拒绝', { timeout: 15_000 }, async (t) => {
  const app = await startApi()
  const sockets: WebSocket[] = []
  t.after(async () => {
    for (const socket of sockets) { try { socket.terminate() } catch { /* 已断开 */ } }
    await app.close()
  })
  const sys = await createSystem(app.base, '定时结束 API', [{ id: 'c1', title: '课程', capacity: 2 }], { autoStart: false })
  const sid = sys.id
  const owner = sys.ownerToken
  const live = watchEnrollWs(app.wsBase, sid)
  sockets.push(live.ws)
  await live.opened
  await waitFor(() => live.messages.length >= 1, '首帧')
  assert.equal(live.messages[0]!.state.system.phase, 'pending')
  assert.equal(live.messages[0]!.state.system.closeAt, null)

  const closeUrl = `/api/enroll/systems/${sid}/schedule-close`
  const startUrl = `/api/enroll/systems/${sid}/schedule`
  const future = Date.now() + 600_000
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: future })).status, 401)
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: future }, 'f'.repeat(64))).status, 403)
  assert.equal((await request(app.base, 'POST', closeUrl, {}, owner)).status, 400)
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: 'bad' }, owner)).status, 400)
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: Date.now() - 1000 }, owner)).status, 400)
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: Date.now() }, owner)).status, 400)

  // 未开始阶段：设置、幂等、取消
  const first = await request(app.base, 'POST', closeUrl, { closeAt: future }, owner)
  assert.equal(first.status, 200)
  assert.equal(first.body.system.phase, 'pending')
  assert.equal(first.body.system.closeAt, future)
  const admin1 = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/admin`, undefined, owner)).body.state as EnrollAdminState
  assert.equal(admin1.system.closeAt, future)
  await waitFor(() => live.messages.some((msg) => msg.state.system.closeAt === future), '定时结束广播', 2000)
  const same = await request(app.base, 'POST', closeUrl, { closeAt: future }, owner)
  assert.equal(same.status, 200)
  assert.equal(same.body.system.closeAt, future)
  const adminSame = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/admin`, undefined, owner)).body.state as EnrollAdminState
  assert.equal(adminSame.version, admin1.version, '相同值幂等不推进版本')

  const beforeCancel = live.messages.length
  const cancelled = await request(app.base, 'POST', closeUrl, { closeAt: null }, owner)
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.body.system.closeAt, null)
  await waitFor(
    () => live.messages.length > beforeCancel && live.messages[live.messages.length - 1]!.state.system.closeAt === null,
    '取消定时结束广播',
    2000,
  )

  // 未开始阶段：定时开始与定时结束必须满足先后关系（双向）
  const startAt = future - 120_000
  const startScheduled = await request(app.base, 'POST', startUrl, { startAt }, owner)
  assert.equal(startScheduled.status, 200)
  assert.equal(startScheduled.body.system.startAt, startAt)
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: startAt }, owner)).status, 400, '定时结束不能等于定时开始')
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: startAt - 1000 }, owner)).status, 400, '定时结束必须晚于定时开始')
  const withBoth = await request(app.base, 'POST', closeUrl, { closeAt: future }, owner)
  assert.equal(withBoth.status, 200)
  assert.equal(withBoth.body.system.closeAt, future)
  assert.equal(withBoth.body.system.startAt, startAt)
  assert.equal((await request(app.base, 'POST', startUrl, { startAt: future }, owner)).status, 400, '定时开始不能等于定时结束')
  assert.equal((await request(app.base, 'POST', startUrl, { startAt: future + 1000 }, owner)).status, 400, '定时开始必须早于定时结束')
  const earlierStart = await request(app.base, 'POST', startUrl, { startAt: future - 180_000 }, owner)
  assert.equal(earlierStart.status, 200)
  assert.equal(earlierStart.body.system.startAt, future - 180_000)
  assert.equal(earlierStart.body.system.closeAt, future)
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: future - 180_000 }, owner)).status, 400)

  // 手动开始保留定时结束，进行中可更新为最近时间并到点自动关闭
  const manualStart = await request(app.base, 'POST', `/api/enroll/systems/${sid}/start`, undefined, owner)
  assert.equal(manualStart.status, 200)
  assert.equal(manualStart.body.system.phase, 'open')
  assert.equal(manualStart.body.system.closeAt, future, '手动开始保留已设置的定时结束')
  assert.equal(typeof manualStart.body.system.startedAt, 'number')
  const startedAt = manualStart.body.system.startedAt as number
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: Date.now() }, owner)).status, 400)

  const target = Date.now() + 700
  const near = await request(app.base, 'POST', closeUrl, { closeAt: target }, owner)
  assert.equal(near.status, 200)
  assert.equal(near.body.system.phase, 'open')
  assert.equal(near.body.system.closeAt, target)
  await waitFor(() => live.messages.some((msg) => msg.state.system.phase === 'open' && msg.state.system.closeAt === target), '进行中定时结束广播', 2000)
  await waitFor(() => live.messages.some((msg) => msg.state.system.phase === 'closed'), '定时结束自动关闭广播', 4000)
  const autoClosed = (await request(app.base, 'GET', `/api/enroll/systems/${sid}/public`)).body.state as EnrollPublicState
  assert.equal(autoClosed.system.phase, 'closed')
  assert.equal(autoClosed.system.closeAt, null)
  assert.equal(autoClosed.system.closedAt, target, 'closedAt 使用定时结束计划时间')
  assert.equal(autoClosed.system.startedAt, startedAt)
  assert.equal(autoClosed.system.startAt, null)

  // 关闭后不能设置或取消定时结束
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: Date.now() + 60_000 }, owner)).status, 409)
  assert.equal((await request(app.base, 'POST', closeUrl, { closeAt: null }, owner)).status, 409)

  // 手动关闭同样清空定时结束
  const manual = await createSystem(app.base, '手动关闭清空定时结束', [], { autoStart: false })
  const manualCloseAt = Date.now() + 600_000
  assert.equal(
    (await request(app.base, 'POST', `/api/enroll/systems/${manual.id}/schedule-close`, { closeAt: manualCloseAt }, manual.ownerToken)).status,
    200,
  )
  const manualClosed = await request(app.base, 'POST', `/api/enroll/systems/${manual.id}/close`, undefined, manual.ownerToken)
  assert.equal(manualClosed.status, 200)
  assert.equal(manualClosed.body.system.phase, 'closed')
  assert.equal(manualClosed.body.system.closeAt, null)
  assert.equal(typeof manualClosed.body.system.closedAt, 'number')
})

test('选课 WebSocket：必须指定系统、首帧公开快照、按系统隔离广播且不含名单', { timeout: 15_000 }, async (t) => {
  const app = await startApi()
  const sockets: WebSocket[] = []
  t.after(async () => {
    for (const ws of sockets) { try { ws.terminate() } catch { /* 已断开 */ } }
    await app.close()
  })
  assert.equal(await expectUpgradeRejected(app.wsBase + '/enroll-ws'), 404)
  assert.equal(await expectUpgradeRejected(app.wsBase + '/enroll-ws?system=bad'), 404)
  assert.equal(await expectUpgradeRejected(app.wsBase + '/enroll-ws?system=ZZZZZZ'), 404)

  const sysA = await createSystem(app.base, '系统 A', [{ id: 'a1', title: 'A 课程', capacity: 2 }])
  const sysB = await createSystem(app.base, '系统 B', [{ id: 'b1', title: 'B 课程', capacity: 2 }])

  const a1 = watchEnrollWs(app.wsBase, sysA.id)
  const a2 = watchEnrollWs(app.wsBase, sysA.id)
  const b1 = watchEnrollWs(app.wsBase, sysB.id)
  sockets.push(a1.ws, a2.ws, b1.ws)
  await Promise.all([a1.opened, a2.opened, b1.opened])
  await waitFor(() => a1.messages.length >= 1 && a2.messages.length >= 1 && b1.messages.length >= 1, '首帧')
  for (const watcher of [a1, a2]) {
    const first = watcher.messages[0]!
    assert.equal(first.type, 'enroll-state')
    assert.equal(first.state.system.id, sysA.id)
    assert.equal(first.state.courses[0]!.id, 'a1')
    assert.equal(first.state.courses[0]!.used, 0)
    assert.equal(first.state.viewer, null)
    assert.equal('roster' in first.state.courses[0]!, false)
    assert.equal(JSON.stringify(first.state).includes('roster'), false)
  }
  const bFirst = b1.messages[0]!
  assert.equal(bFirst.state.system.id, sysB.id)
  assert.equal(bFirst.state.courses[0]!.id, 'b1')
  assert.equal(JSON.stringify(bFirst.state).includes('a1'), false)

  const ident = await identify(app.base, sysA.id, { studentId: 'S001', displayName: '张三' })
  assert.equal(ident.status, 200)
  const token = ident.body.identityToken as string
  const enrolled = await enrollRequest(app.base, sysA.id, 'enroll', { courseId: 'a1', identityToken: token, nonce: nonce() })
  assert.equal(enrolled.status, 200)
  assert.equal(enrolled.body.ok, true)
  await waitFor(() => a1.messages.length >= 2 && a2.messages.length >= 2, 'A 广播')
  await sleep(100)
  assert.equal(b1.messages.length, 1, 'B 系统不接收 A 的广播')
  const pushed = a1.messages[1]!
  assert.equal(pushed.type, 'enroll-state')
  assert.equal(pushed.state.system.id, sysA.id)
  assert.equal(pushed.state.courses[0]!.used, 1)
  assert.equal(pushed.state.courses[0]!.remaining, 1)
  assert.equal(pushed.state.courses[0]!.version, 1)
  assert.equal(pushed.state.viewer, null, 'WS 广播帧不绑定任何身份')
  assert.equal('roster' in pushed.state.courses[0]!, false)
  assert.equal(JSON.stringify(pushed.state).includes('S001'), false, '广播帧不泄漏学号或名单')
  assert.equal(JSON.stringify(pushed.state).includes('张三'), false)
  assert.equal(a2.messages[1]!.state.courses[0]!.used, 1)

  const duplicate = await enrollRequest(app.base, sysA.id, 'enroll', { courseId: 'a1', identityToken: token, nonce: nonce() })
  assert.equal(duplicate.status, 200)
  assert.equal(duplicate.body.reason, 'DUPLICATE')
  const dropped = await enrollRequest(app.base, sysA.id, 'drop', { courseId: 'a1', identityToken: token, nonce: nonce() })
  assert.equal(dropped.status, 200)
  assert.equal(dropped.body.ok, true)
  await waitFor(() => a1.messages.length >= 3 && a2.messages.length >= 3, 'A 退课广播')
  await sleep(100)
  assert.equal(a1.messages.length, 3, '失败裁决不广播')
  assert.equal(b1.messages.length, 1)
  const droppedPush = a1.messages[2]!
  assert.equal(droppedPush.state.courses[0]!.used, 0)
  assert.equal(droppedPush.state.courses[0]!.version, 2)
  assert.equal(JSON.stringify(droppedPush.state).includes('S001'), false)

  const addOnB = await request(app.base, 'POST', `/api/enroll/systems/${sysB.id}/courses`, {
    id: 'b2', title: 'B 新课程', capacity: 1,
  }, sysB.ownerToken)
  assert.equal(addOnB.status, 201)
  await waitFor(() => b1.messages.length >= 2, 'B 课程新增广播')
  await sleep(100)
  assert.equal(b1.messages[1]!.state.courses.length, 2)
  assert.equal(b1.messages[1]!.state.courses[1]!.id, 'b2')
  assert.equal(a1.messages.length, 3, 'A 系统不接收 B 的广播')
  assert.equal(a2.messages.length, 3)
})

test('选课 HTTP API：学生标识规则可视化配置接口、公开传播与 Excel 导出', { timeout: 15_000 }, async (t) => {
  const app = await startApi()
  t.after(() => app.close())
  const sys = await createSystem(app.base, '导出 & 规则测试', [
    { id: 'c1', title: '课程一', capacity: 3 },
    { id: 'c2', title: '课程二', capacity: 2 },
  ])

  // 鉴权：无凭证 401、错误凭证 403
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sys.id}/identity-config`, { pattern: '^\\d{6,10}$' })).status, 401)
  assert.equal((await request(app.base, 'POST', `/api/enroll/systems/${sys.id}/identity-config`, { pattern: '^\\d{6,10}$' }, '0'.repeat(64))).status, 403)
  // 参数校验：空、语法错误、嵌套量词均 400 且不改变规则
  for (const bad of [{}, { pattern: '' }, { pattern: '(' }, { pattern: '(a+)+' }, { pattern: '^\\d+$', hint: '长'.repeat(81) }]) {
    const res = await request(app.base, 'POST', `/api/enroll/systems/${sys.id}/identity-config`, bad, sys.ownerToken)
    assert.equal(res.status, 400, JSON.stringify(bad))
    assert.equal(typeof res.body.error, 'string')
  }
  const beforePublic = await request(app.base, 'GET', `/api/enroll/systems/${sys.id}/public`)
  assert.equal(beforePublic.body.state.system.studentIdHint, '')
  assert.equal(beforePublic.body.state.system.studentIdPattern.length > 0, true)

  // 保存规则 + 提示
  const updated = await request(app.base, 'POST', `/api/enroll/systems/${sys.id}/identity-config`, {
    pattern: '^\\d{6,10}$', hint: '请输入 6-10 位数字学号',
  }, sys.ownerToken)
  assert.equal(updated.status, 200, JSON.stringify(updated.body))
  assert.equal(updated.body.system.studentIdPattern, '^\\d{6,10}$')
  assert.equal(updated.body.system.studentIdHint, '请输入 6-10 位数字学号')
  // 只改提示时保留已有 pattern；不传 hint 时保留已有 hint
  const hintOnly = await request(app.base, 'POST', `/api/enroll/systems/${sys.id}/identity-config`, {
    pattern: '^\\d{6,10}$', hint: '8 位左右数字',
  }, sys.ownerToken)
  assert.equal(hintOnly.status, 200)
  assert.equal(hintOnly.body.system.studentIdHint, '8 位左右数字')
  const patternOnly = await request(app.base, 'POST', `/api/enroll/systems/${sys.id}/identity-config`, {
    pattern: '^\\d{6,12}$',
  }, sys.ownerToken)
  assert.equal(patternOnly.status, 200)
  assert.equal(patternOnly.body.system.studentIdPattern, '^\\d{6,12}$')
  assert.equal(patternOnly.body.system.studentIdHint, '8 位左右数字')

  // 公开快照同步新规则和提示；旧格式被拒绝并带自定义提示
  const pub = await request(app.base, 'GET', `/api/enroll/systems/${sys.id}/public`)
  assert.equal(pub.body.state.system.studentIdPattern, '^\\d{6,12}$')
  assert.equal(pub.body.state.system.studentIdHint, '8 位左右数字')
  const rejected = await identify(app.base, sys.id, { studentId: 'S001' })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.body.reason, 'INVALID')
  assert.match(rejected.body.error, /8 位左右数字/)

  const ident = await identify(app.base, sys.id, { studentId: '2026001', displayName: '李四' })
  assert.equal(ident.status, 200, JSON.stringify(ident.body))
  const identityToken = ident.body.identityToken as string
  const enrolled = await enrollRequest(app.base, sys.id, 'enroll', { courseId: 'c1', identityToken, nonce: nonce() })
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body))
  assert.equal(enrolled.body.ok, true)

  // 导出鉴权与响应
  assert.equal((await fetch(app.base + `/api/enroll/systems/${sys.id}/export.xlsx`)).status, 401)
  assert.equal((await fetch(app.base + `/api/enroll/systems/${sys.id}/export.xlsx`, {
    headers: { Authorization: `Bearer ${'0'.repeat(64)}` },
  })).status, 403)

  const res = await fetch(app.base + `/api/enroll/systems/${sys.id}/export.xlsx`, {
    headers: { Authorization: `Bearer ${sys.ownerToken}` },
  })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  const disposition = res.headers.get('content-disposition') ?? ''
  assert.match(disposition, new RegExp(`filename="enroll-${sys.id}\\.xlsx"`))
  assert.equal(disposition.includes(`filename*=UTF-8''${encodeURIComponent(`选课结果-${sys.id}.xlsx`)}`), true, disposition)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  const bytes = new Uint8Array(await res.arrayBuffer())
  assert.equal(bytes[0], 0x50, 'PK 本地文件头')
  assert.equal(bytes[1], 0x4b)
  assert.equal(bytes[2], 0x03)
  assert.equal(bytes[3], 0x04)
  const zip = readZipContents(bytes)
  assert.ok(zip.names.includes('xl/worksheets/sheet1.xml'))
  const archive = zip.text
  assert.equal(archive.includes('选课名单'), true)
  assert.equal(archive.includes('课程汇总'), true)
  assert.equal(archive.includes('系统信息'), true)
  assert.equal(archive.includes('2026001'), true)
  assert.equal(archive.includes('课程一'), true)
  assert.equal(archive.includes('&lt;c1&gt;') || archive.includes('c1'), true)
})
