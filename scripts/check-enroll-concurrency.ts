/** 单机课堂验收。仅通过 HTTP 操作选课系统，以服务端回执确定并发请求的裁决顺序。 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  EnrollAdminState, EnrollIdentifyResponse, EnrollPublicState, EnrollResponse, EnrollSystem,
} from '@colanwrite/shared/enroll'
import type { startStack } from '../packages/server/src/stack.ts'

const classSize = 48
const seats = 16
const dropped = 6
const extra = 5
const courseId = 'lab'
const students = Array.from({ length: classSize }, (_, i) => 'demo-' + (100 + i))

// 在加载服务端模块前隔离数据目录和身份密钥环。所有学生共用一个来源，仍启用服务端默认限流。
const dir = mkdtempSync(join(tmpdir(), 'colanwrite-class-'))
process.env['COLANWRITE_DATA_DIR'] = dir
process.env['COLANWRITE_ENROLL_ALLOW_PLACEHOLDER'] = '1'
process.env['ADMIN_TOKEN'] = randomUUID()
process.env['LOG_LEVEL'] = 'error'
delete process.env['LOG_FILE']
delete process.env['COLANWRITE_ENROLL_IDENTITY_SECRET']
delete process.env['COLANWRITE_ENROLL_IDENTITY_TTL_MS']
for (const key of Object.keys(process.env)) {
  if (key.startsWith('RATE_LIMIT_')) delete process.env[key]
}

let stack: Awaited<ReturnType<typeof startStack>> | undefined
let base: string

async function start() {
  const { startStack } = await import('../packages/server/src/stack.ts')
  const log = console.log
  try {
    console.log = () => {} // 不输出临时服务的管理凭证
    stack = await startStack({
      host: '127.0.0.1', port: 0, tls: false, collab: false, signaling: false, api: true, staticDir: null, exportJobsDir: null,
    })
  } finally { console.log = log }
  const address = stack.server.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/api/enroll/systems`
}

async function request<T>(path: string, body?: object, token?: string): Promise<T> {
  const headers: Record<string, string> = {}
  if (body) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = 'Bearer ' + token
  const res = await fetch(base + path, {
    method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })
  const result = await res.json()
  assert.equal(res.status, path === '' ? 201 : 200, `选课请求 ${path.split('/').at(-1)} 返回 HTTP ${res.status}`)
  return result as T
}

async function run() {
  await start()
  const { system, ownerToken } = await request<{ system: EnrollSystem; ownerToken: string }>('', {
    title: '课堂并发验收', courses: [{ id: courseId, title: '实验课', capacity: seats }],
  })
  const path = '/' + system.id
  await request(path + '/start', {}, ownerToken)
  const tokens = new Map<string, string>()
  await Promise.all(students.map(async studentId => {
    const result = await request<EnrollIdentifyResponse>(path + '/identify', { studentId })
    assert.ok(result.ok)
    assert.equal(result.identity.studentId, studentId)
    tokens.set(studentId, result.identityToken)
  }))

  // 重放时保留原始 nonce，模拟回执丢失或客户端重试。
  function submission(action: 'enroll' | 'waitlist' | 'drop', studentId: string) {
    const body = { courseId, identityToken: tokens.get(studentId), nonce: randomUUID() }
    return async () => {
      const result = await request<EnrollResponse>(path + '/' + action, body)
      assert.equal(result.studentId, studentId)
      assert.equal(result.courseId, courseId)
      assert.ok(result.used! <= result.capacity!, '回执人数不能超出容量')
      return result
    }
  }
  async function snapshot(roster: string[], waiting: string[]) {
    const { state } = await request<{ state: EnrollAdminState }>(path + '/admin', undefined, ownerToken)
    const course = state.courses[0]!
    assert.equal(course.used, roster.length)
    assert.equal(course.capacity, roster.length)
    assert.equal(course.remaining, 0)
    assert.deepEqual(course.roster, roster)
    assert.deepEqual(course.waitlist, waiting)
    assert.equal(new Set([...course.roster, ...course.waitlist!]).size, roster.length + waiting.length)
    return state
  }
  async function verifyStudents(roster: string[], waiting: string[]) {
    await Promise.all(students.map(async studentId => {
      const { state } = await request<{ state: EnrollPublicState }>(path + '/public', undefined, tokens.get(studentId))
      const seat = roster.indexOf(studentId) + 1
      const position = waiting.indexOf(studentId) + 1
      assert.equal(state.viewer?.studentId, studentId)
      assert.deepEqual(state.viewer.enrolled, seat ? [{ courseId, seat }] : [])
      assert.deepEqual(state.viewer.waiting, position ? [{ courseId, position }] : [])
      assert.equal(state.courses[0]!.waitingCount, waiting.length)
      const text = JSON.stringify(state)
      assert.ok(!students.some(id => id !== studentId && text.includes(id)), '个人查询不能暴露其他学生的学号')
    }))
  }

  const enroll = students.map(id => submission('enroll', id))
  const results = await Promise.all(enroll.map(send => send()))
  const assigned = results.filter(r => r.ok).sort((a, b) => a.seat! - b.seat!)
  const full = results.filter(r => !r.ok)
  assert.deepEqual(assigned.map(r => r.seat), Array.from({ length: seats }, (_, i) => i + 1))
  assert.ok(full.every(r => r.reason === 'FULL'))
  const roster = assigned.map(r => r.studentId)
  await snapshot(roster, [])
  console.log(`通过  ${classSize} 人并发选课，${seats} 个座位全部分配，${full.length} 人收到满员回执。`)

  const join = full.map(r => submission('waitlist', r.studentId))
  const queued = await Promise.all(join.map(send => send()))
  assert.ok(queued.every(r => r.ok))
  // 按服务端裁决版本排序，再独立核对名次、管理名单与学生本人看到的排名。
  const ordered = [...queued].sort((a, b) => a.version! - b.version!)
  assert.deepEqual(ordered.map(r => r.position), full.map((_, i) => i + 1))
  const waiting = ordered.map(r => r.studentId)
  await snapshot(roster, waiting)
  await verifyStudents(roster, waiting)
  console.log(`通过  ${waiting.length} 人并发加入候补，名次连续，顺序与裁决版本一致。`)

  // 同时提交退课、同一退课的重试和扩容，任意执行顺序都应选中队首的同一批学生。
  const drops = roster.slice(0, dropped).map(id => submission('drop', id))
  await Promise.all([
    request(path + '/courses/' + courseId + '/update', { capacity: seats + extra }, ownerToken),
    ...drops.map(async send => {
      const pair = await Promise.all([send(), send()])
      const original = pair.find(r => !r.idempotent)
      assert.ok(original?.ok)
      assert.deepEqual(pair.find(r => r.idempotent), { ...original, idempotent: true })
    }),
  ])
  const promoted = dropped + extra
  const finalRoster = [...roster.slice(dropped), ...waiting.slice(0, promoted)]
  const finalWaiting = waiting.slice(promoted)
  const before = await snapshot(finalRoster, finalWaiting)
  console.log(`通过  ${dropped} 人退课并重复提交，同时扩容 ${extra} 人，按序递补 ${promoted} 人。`)

  await stack!.close()
  stack = undefined
  await start()
  assert.deepEqual(await snapshot(finalRoster, finalWaiting), before)
  // 旧请求保留原裁决，当前名次以个人查询为准。
  await Promise.all([...enroll, ...join].map(async (send, index) => {
    const original = index < results.length ? results[index] : queued[index - results.length]
    assert.deepEqual(await send(), { ...original, idempotent: true })
  }))
  assert.deepEqual(await snapshot(finalRoster, finalWaiting), before)
  await verifyStudents(finalRoster, finalWaiting)
  console.log(`通过  服务重启后重放 ${enroll.length + join.length} 份回执，名单和版本不变。逐人核对座位、排名和隐私。`)
}

try {
  await run()
} finally {
  try {
    await stack?.close()
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
