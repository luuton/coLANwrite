import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import type { AddressInfo } from 'node:net'

const dataDir = mkdtempSync(join(tmpdir(), 'colanwrite-export-archive-api-data-'))
const previousDataDir = process.env['COLANWRITE_DATA_DIR']
process.env['COLANWRITE_DATA_DIR'] = dataDir
after(() => {
  if (previousDataDir === undefined) delete process.env['COLANWRITE_DATA_DIR']
  else process.env['COLANWRITE_DATA_DIR'] = previousDataDir
  rmSync(dataDir, { recursive: true, force: true })
})
const { startStack } = await import('../src/stack.ts')
const { readZipEntries } = await import('./xlsxZipReader.ts')

async function boot(t: TestContext) {
  t.mock.method(console, 'log', () => {})
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-export-archive-api-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const stack = await startStack({
    port: 0, tls: false, collab: true, signaling: false, api: true, staticDir: null,
    enrollFile: join(dir, 'enroll.json'),
    formsFile: join(dir, 'forms.json'),
    auditFile: join(dir, 'audit.jsonl'),
    exportJobsDir: join(dir, 'export-jobs'),
  })
  t.after(() => stack.close())
  const addr = stack.server.address() as AddressInfo
  return `http://127.0.0.1:${addr.port}`
}

async function jsonReq(
  base: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(base + path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let parsed: unknown = text
  if (text) { try { parsed = JSON.parse(text) } catch { /* 保留文本 */ } }
  return { status: res.status, body: parsed }
}

test('服务端跨资源归档 API：逐个校验创建者凭证并流式打包 xlsx/csv，拒绝无效/重复请求', { timeout: 20_000 }, async (t) => {
  const base = await boot(t)
  const enroll = await jsonReq(base, 'POST', '/api/enroll/systems', {
    title: '归档选课',
    courses: [{ id: 'c1', title: '课程一', capacity: 5 }],
  })
  assert.equal(enroll.status, 201, JSON.stringify(enroll.body))
  const systemId = enroll.body.system.id as string
  const systemToken = enroll.body.ownerToken as string

  const form = await jsonReq(base, 'POST', '/api/forms', {
    title: '归档收集表',
    columns: [{ label: '姓名', type: 'text', required: true }, { label: '人数', type: 'number' }],
  })
  assert.equal(form.status, 201, JSON.stringify(form.body))
  const formId = form.body.form.id as string
  const formToken = form.body.ownerToken as string

  const archive = await fetch(base + '/api/export-archive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      format: 'xlsx',
      resources: [
        { kind: 'enroll', id: systemId, ownerToken: systemToken },
        { kind: 'collect', id: formId, ownerToken: formToken },
      ],
    }),
  })
  assert.equal(archive.status, 200)
  assert.equal(archive.headers.get('content-type'), 'application/zip')
  assert.match(archive.headers.get('content-disposition') ?? '', /attachment; filename="colanwrite-archive-xlsx-\d{8}\.zip"/)
  const xlsxZip = new Uint8Array(await archive.arrayBuffer())
  const xlsxEntries = readZipEntries(xlsxZip)
  assert.equal(xlsxEntries.size, 2)
  const names = [...xlsxEntries.keys()]
  assert.ok(names.every((name) => name.endsWith('.xlsx')), `xlsx 归档条目名异常：${names.join(', ')}`)
  assert.ok(names.includes(`选课结果-${systemId}.xlsx`))
  assert.ok(names.includes(`收集表-${formId}-归档收集表.xlsx`))
  for (const entry of xlsxEntries.values()) {
    assert.equal(entry.flags, 0x0808)
    assert.equal(entry.method, 0, '外层归档条目应保持 STORED')
    assert.equal(entry.data[0], 0x50)
    assert.equal(entry.data[1], 0x4b)
  }

  const csvArchive = await fetch(base + '/api/export-archive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      format: 'csv',
      resources: [
        { kind: 'enroll', id: systemId.toLowerCase(), ownerToken: systemToken },
        { kind: 'collect', id: formId, ownerToken: formToken },
      ],
    }),
  })
  assert.equal(csvArchive.status, 200)
  assert.match(csvArchive.headers.get('content-disposition') ?? '', /archive-csv-\d{8}\.zip/)
  const csvEntries = readZipEntries(new Uint8Array(await csvArchive.arrayBuffer()))
  assert.equal(csvEntries.size, 2)
  for (const entry of csvEntries.values()) assert.equal(entry.flags, 0x0808)
  const texts = [...csvEntries.values()].map((entry) => new TextDecoder().decode(entry.data))
  assert.ok(csvEntries.has(`选课结果-${systemId}.csv`))
  assert.ok(csvEntries.has(`收集表-${formId}-归档收集表.csv`))
  assert.ok(texts.some((text) => text.includes('系统短码,系统标题,课程ID')))
  assert.ok(texts.some((text) => text.includes('记录ID,提交时间,填写者,姓名,人数')))

  // 凭证错误/缺失/重复/超限/不存在/格式非法
  const wrongToken = await fetch(base + '/api/export-archive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      format: 'xlsx',
      resources: [{ kind: 'enroll', id: systemId, ownerToken: formToken }],
    }),
  })
  assert.equal(wrongToken.status, 403)
  assert.equal((await jsonReq(base, 'POST', '/api/export-archive', {
    format: 'xlsx',
    resources: [{ kind: 'enroll', id: systemId }],
  })).status, 400)
  assert.equal((await jsonReq(base, 'POST', '/api/export-archive', {
    format: 'zip',
    resources: [{ kind: 'enroll', id: systemId, ownerToken: systemToken }],
  })).status, 400)
  assert.equal((await jsonReq(base, 'POST', '/api/export-archive', {
    format: 'xlsx',
    resources: [],
  })).status, 400)
  assert.equal((await jsonReq(base, 'POST', '/api/export-archive', {
    format: 'xlsx',
    resources: [
      { kind: 'enroll', id: systemId, ownerToken: systemToken },
      { kind: 'enroll', id: systemId, ownerToken: systemToken },
    ],
  })).status, 400)
  assert.equal((await jsonReq(base, 'POST', '/api/export-archive', {
    format: 'xlsx',
    resources: [{ kind: 'collect', id: 'ZZZZZZ', ownerToken: formToken }],
  })).status, 404)
  assert.equal((await jsonReq(base, 'POST', '/api/export-archive', {
    format: 'xlsx',
    resources: Array.from({ length: 51 }, (_, index) => ({
      kind: 'enroll', id: `A${String(index).padStart(5, '0')}`, ownerToken: systemToken,
    })),
  })).status, 400)
  assert.equal((await fetch(base + '/api/export-archive')).status, 404)
})
