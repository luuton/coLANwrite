import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AddressInfo } from 'node:net'

const dir = mkdtempSync(join(tmpdir(), 'colanwrite-csv-api-'))
const previousDir = process.env['COLANWRITE_DATA_DIR']
process.env['COLANWRITE_DATA_DIR'] = dir
const { startStack } = await import('../src/stack.ts')

async function startApp(t: { mock: { method: Function }; after: (fn: () => void | Promise<void>) => void }) {
  t.mock.method(console, 'log', () => {})
  const stack = await startStack({
    port: 0, tls: false, collab: true, signaling: false, api: true, staticDir: null,
    enrollFile: join(dir, 'enroll.json'),
    formsFile: join(dir, 'forms.json'),
  })
  const addr = stack.server.address() as AddressInfo
  t.after(async () => {
    await stack.close()
    if (previousDir === undefined) delete process.env['COLANWRITE_DATA_DIR']
    else process.env['COLANWRITE_DATA_DIR'] = previousDir
    rmSync(dir, { recursive: true, force: true })
  })
  return { base: `http://127.0.0.1:${addr.port}` }
}

async function jsonReq(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers['Authorization'] = `Bearer ${token}`
  const res = await fetch(base + path, {
    method,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let parsed: unknown = text
  if (text) { try { parsed = JSON.parse(text) } catch { /* 保留文本 */ } }
  return { status: res.status, body: parsed, headers: res.headers }
}

function decodeCsv(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes)
}

test('收集表 CSV 导出路由：鉴权、响应头、BOM、公式防护与无私有字段', { timeout: 15_000 }, async (t) => {
  const app = await startApp(t)
  const created = await jsonReq(app.base, 'POST', '/api/forms', {
    title: '收集表 CSV 路由',
    columns: [
      { label: '姓名', type: 'text', required: true },
      { label: '人数', type: 'number' },
      { label: '时间', type: 'time' },
    ],
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const form = created.body.form as { id: string }
  const ownerToken = created.body.ownerToken as string
  const submitted = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/responses`, {
    author: '=HYPERLINK("http://example.invalid")',
    answers: { c1: '=1+1', c2: '2', c3: '2026-12-17T09:05' },
  })
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body))

  const csvUrl = `${app.base}/api/forms/${form.id}/export.csv`
  assert.equal((await fetch(csvUrl)).status, 401)
  assert.equal((await fetch(csvUrl, { headers: { Authorization: `Bearer ${'b'.repeat(64)}` } })).status, 403)
  assert.equal((await fetch(app.base + '/api/forms/ZZZZZZ/export.csv', {
    headers: { Authorization: `Bearer ${ownerToken}` },
  })).status, 404)
  assert.equal((await fetch(csvUrl, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } })).status, 404)

  const res = await fetch(csvUrl, { headers: { Authorization: `Bearer ${ownerToken}` } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8')
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((res.headers.get('access-control-expose-headers') ?? '').includes('Content-Disposition'), true)
  const disposition = res.headers.get('content-disposition') ?? ''
  assert.equal(disposition.includes(`filename="collect-${form.id}.csv"`), true, disposition)
  assert.equal(disposition.includes(`filename*=UTF-8''${encodeURIComponent(`收集表-${form.id}-收集表-CSV-路由.csv`)}`), true, disposition)
  const bytes = new Uint8Array(await res.arrayBuffer())
  assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'CSV 默认带 UTF-8 BOM')
  const text = decodeCsv(bytes)
  assert.equal(text.endsWith('\r\n'), true)
  assert.equal(text.includes('记录ID,提交时间,填写者,姓名,人数,时间\r\n'), true)
  assert.equal(text.includes('\'=1+1'), true, '文本公式前缀单引号')
  assert.equal(text.includes('\'=HYPERLINK'), true, '填写者字段同样公式防护')
  assert.equal(text.includes(',2,'), true, '数字列按原数值输出')
  assert.equal(text.includes('2026-12-17 09:05:00'), true, '合法时间列输出可读日期时间')
  assert.equal(text.includes(ownerToken), false)
  assert.equal(text.includes('ownerHash'), false)
})

test('选课 CSV 导出路由：鉴权、扁平名单、空课程行与不泄漏私有字段', { timeout: 15_000 }, async (t) => {
  const app = await startApp(t)
  const created = await jsonReq(app.base, 'POST', '/api/enroll/systems', {
    title: '选课,CSV路由',
    courses: [
      { id: 'c1', title: '=课程一', capacity: 2 },
      { id: 'c2', title: '空课程', capacity: 1 },
    ],
  })
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const system = created.body.system as { id: string }
  const ownerToken = created.body.ownerToken as string
  const started = await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/start`, undefined, ownerToken)
  assert.equal(started.status, 200, JSON.stringify(started.body))
  const identified = await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/identify`, {
    studentId: '2026001', displayName: '张三',
  })
  assert.equal(identified.status, 200, JSON.stringify(identified.body))
  const enrolled = await jsonReq(app.base, 'POST', `/api/enroll/systems/${system.id}/enroll`, {
    courseId: 'c1', identityToken: identified.body.identityToken, nonce: 'csv_route_nonce_1',
  })
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body))
  assert.equal(enrolled.body.ok, true)

  const csvUrl = `${app.base}/api/enroll/systems/${system.id}/export.csv`
  assert.equal((await fetch(csvUrl)).status, 401)
  assert.equal((await fetch(csvUrl, { headers: { Authorization: `Bearer ${'0'.repeat(64)}` } })).status, 403)

  const res = await fetch(csvUrl, { headers: { Authorization: `Bearer ${ownerToken}` } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8')
  const disposition = res.headers.get('content-disposition') ?? ''
  assert.match(disposition, new RegExp(`filename="enroll-${system.id}\\.csv"`))
  assert.equal(disposition.includes(`filename*=UTF-8''${encodeURIComponent(`选课结果-${system.id}.csv`)}`), true, disposition)
  const bytes = new Uint8Array(await res.arrayBuffer())
  assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF])
  const text = decodeCsv(bytes)
  assert.equal(text.includes('系统短码,系统标题,课程ID,课程名称,容量,已选人数,剩余名额,学号\r\n'), true)
  assert.equal(text.includes(`"选课,CSV路由"`), true, '含逗号标题按 RFC4180 加引号')
  assert.equal(text.includes('\'=课程一'), true, '文本公式防护')
  assert.equal(text.includes(',2026001\r\n'), true)
  assert.equal(text.includes(',c2,空课程,1,0,1,\r\n'), true, '无人选课的课程仍输出一行空学号')
  assert.equal(text.includes(ownerToken), false)
  assert.equal(text.includes('ownerHash'), false)
  assert.equal(text.includes('allowlist'), false)
})
