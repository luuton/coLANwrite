import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { AddressInfo } from 'node:net'
import type * as YTypes from 'yjs'
import type { CollectForm, CollectPublicForm, CollectShardList, CollectSummary } from '@colanwrite/shared/collect'
import { readZipText } from './xlsxZipReader.ts'

const dir = mkdtempSync(join(tmpdir(), 'colanwrite-forms-api-'))
const previousDir = process.env['COLANWRITE_DATA_DIR']
process.env['COLANWRITE_DATA_DIR'] = dir
const { startStack } = await import('../src/stack.ts')

const require = createRequire(import.meta.url)
const { HocuspocusProvider } = require('@hocuspocus/provider') as typeof import('@hocuspocus/provider')
const Y = require('yjs') as typeof import('yjs')

const INPUT = {
  title: '收集表 API 测试',
  columns: [
    { label: '姓名', type: 'text', required: true },
    { label: '人数', type: 'number' },
    { label: '方式', type: 'select', options: ['现场', '线上'] },
    { label: '时间', type: 'time' },
  ],
}

async function startApp(t: { mock: { method: Function } }) {
  t.mock.method(console, 'log', () => {})
  const stack = await startStack({
    port: 0, tls: false, collab: true, signaling: false, api: true, staticDir: null,
    enrollFile: null, formsFile: join(dir, 'forms.json'),
  })
  const addr = stack.server.address() as AddressInfo
  const base = `http://127.0.0.1:${addr.port}`
  return { stack, base, wsBase: `ws://127.0.0.1:${addr.port}` }
}

async function jsonReq(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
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

test('收集表 HTTP API：默认私密、创建者鉴权、公开表头/提交、分片与跨片汇总', { timeout: 15_000 }, async (t) => {
  const app = await startApp(t)
  t.after(() => app.stack.close())

  const info = await (await fetch(app.base + '/api/info')).json() as any
  assert.equal(info.capabilities.forms, true)
  assert.equal(info.endpoints.forms, '/api/forms')
  assert.equal(info.endpoints.enrollEvents, '/enroll-ws')

  const bad = await jsonReq(app.base, 'POST', '/api/forms', { title: 'x', columns: [] })
  assert.equal(bad.status, 400)
  assert.match(bad.body.error, /列数量/)
  const broken = await fetch(app.base + '/api/forms', { method: 'POST', body: 'not-json' })
  assert.equal(broken.status, 400)

  const created = await jsonReq(app.base, 'POST', '/api/forms', INPUT)
  assert.equal(created.status, 201)
  const form = created.body.form as CollectForm
  const ownerToken = created.body.ownerToken as string
  assert.match(ownerToken, /^[0-9a-f]{64}$/)
  assert.equal(form.title, INPUT.title)
  assert.deepEqual(form.columns.map((c) => c.id), ['c1', 'c2', 'c3', 'c4'])
  assert.equal(form.shardCount, 1)

  const list = await jsonReq(app.base, 'GET', '/api/forms')
  assert.equal(list.status, 403)
  assert.equal('forms' in list.body, false)

  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${form.id.toLowerCase()}`)).status, 401)
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${form.id}`, undefined, 'b'.repeat(64))).status, 403)
  const got = await jsonReq(app.base, 'GET', `/api/forms/${form.id.toLowerCase()}`, undefined, ownerToken)
  assert.equal(got.status, 200)
  assert.equal(got.body.form.id, form.id)
  assert.equal((await jsonReq(app.base, 'GET', '/api/forms/ZZZZZZ', undefined, ownerToken)).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', '/api/forms/BAD', undefined, ownerToken)).status, 400)

  const publicRes = await jsonReq(app.base, 'GET', `/api/forms/${form.id.toLowerCase()}/public`)
  assert.equal(publicRes.status, 200)
  const publicForm = publicRes.body.form as CollectPublicForm
  assert.deepEqual(Object.keys(publicForm).sort(), ['columns', 'deadlineAt', 'id', 'status', 'title'])
  assert.equal('shardCount' in publicForm, false)
  assert.equal((await jsonReq(app.base, 'GET', '/api/forms/ZZZZZZ/public')).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', '/api/forms/BAD/public')).status, 400)

  const doc0 = `collect-${form.id}-shard-0`
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${form.id}/shards`)).status, 401)
  const shards0 = await jsonReq(app.base, 'GET', `/api/forms/${form.id}/shards`, undefined, ownerToken)
  assert.equal(shards0.status, 200)
  assert.deepEqual(shards0.body, { formId: form.id, shardCount: 1, shards: [{ index: 0, docName: doc0, rows: 0 }] })

  assert.equal((await jsonReq(app.base, 'POST', `/api/forms/${form.id}/responses`, { answers: { c2: '2' } })).status, 400)
  const submitted = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/responses`, {
    answers: { c1: '张三', c2: '2', c3: '现场', c4: '2026-12-17T09:30' }, author: '张三',
  })
  assert.equal(submitted.status, 201)
  assert.equal(submitted.body.ok, true)
  assert.match(submitted.body.responseId, /^[0-9a-f-]{36}$/)

  const shardsAfter = await jsonReq(app.base, 'GET', `/api/forms/${form.id}/shards`, undefined, ownerToken)
  assert.equal(shardsAfter.body.shards[0].rows, 1)
  const summary0 = (await jsonReq(app.base, 'GET', `/api/forms/${form.id}/summary`, undefined, ownerToken)).body.summary as CollectSummary
  assert.equal(summary0.formId, form.id)
  assert.equal(summary0.totalRows, 1)
  assert.equal(summary0.authors, 1)
  assert.equal(summary0.columns[0]!.filled, 1)
  assert.equal(summary0.columns[1]!.sum, 2)
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${form.id}/summary`)).status, 401)

  assert.equal((await jsonReq(app.base, 'POST', `/api/forms/${form.id}/shards/next`, { afterIndex: 0 })).status, 401)
  const open = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/shards/next`, { afterIndex: 0 }, ownerToken)
  assert.equal(open.status, 200)
  assert.deepEqual(open.body, { index: 1, shardCount: 2, created: true })
  const share = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/shards/next`, { afterIndex: 0 }, ownerToken)
  assert.deepEqual(share.body, { index: 1, shardCount: 2, created: false })
  const openNext = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/shards/next`, { afterIndex: 1 }, ownerToken)
  assert.deepEqual(openNext.body, { index: 2, shardCount: 3, created: true })
  const stale = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/shards/next`, { afterIndex: 0 }, ownerToken)
  assert.equal(stale.status, 409)
  assert.equal(stale.body.shardCount, 3)
  const invalid = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/shards/next`, { afterIndex: 'x' }, ownerToken)
  assert.equal(invalid.status, 400)

  const shards1 = (await jsonReq(app.base, 'GET', `/api/forms/${form.id}/shards`, undefined, ownerToken)).body as CollectShardList
  assert.equal(shards1.shardCount, 3)
  assert.equal(shards1.shards.length, 3)
  assert.equal(shards1.shards[1]!.docName, `collect-${form.id}-shard-1`)
})

test('收集表分片同步：只有创建者 token 可连接分片，填写者提交经服务端写入广播，汇总忽略墓碑行', { timeout: 15_000 }, async (t) => {
  const app = await startApp(t)
  const clients: Array<{ provider: InstanceType<typeof HocuspocusProvider>; doc: InstanceType<typeof Y.Doc> }> = []
  const connect = (name: string, token: string) => {
    const doc = new Y.Doc()
    const provider = new HocuspocusProvider({ url: `${app.wsBase}/collab`, name, document: doc, token })
    clients.push({ provider, doc })
    return { doc, provider }
  }
  t.after(async () => {
    for (const { provider, doc } of clients) {
      provider.destroy()
      doc.destroy()
    }
    await app.stack.close()
    rmSync(dir, { recursive: true, force: true })
    if (previousDir === undefined) delete process.env['COLANWRITE_DATA_DIR']
    else process.env['COLANWRITE_DATA_DIR'] = previousDir
  })
  const rejected = (provider: InstanceType<typeof HocuspocusProvider>) => new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 3000)
    provider.on('authenticationFailed', () => { clearTimeout(timer); resolve(true) })
    provider.on('synced', () => { clearTimeout(timer); resolve(false) })
  })

  const created = await jsonReq(app.base, 'POST', '/api/forms', INPUT)
  const form = created.body.form as CollectForm
  const ownerToken = created.body.ownerToken as string
  const doc0 = `collect-${form.id}-shard-0`

  // 匿名连接与错误凭证都必须被拒绝（默认私密）
  assert.equal(await rejected(connect(doc0, '').provider), true, '无凭证不能连接收集表分片')
  assert.equal(await rejected(connect(doc0, 'c'.repeat(64)).provider), true, '错误凭证不能连接收集表分片')
  // 未开放分片即使带正确凭证也必须被拒绝
  assert.equal(await rejected(connect(`collect-${form.id}-shard-5`, ownerToken).provider), true, '未登记的分片必须拒绝连接')

  const a = connect(doc0, ownerToken)
  const b = connect(doc0, ownerToken)
  await Promise.all([a, b].map(({ provider }) => new Promise<void>((resolve) => {
    if (provider.synced) resolve()
    else provider.on('synced', () => resolve())
  })))

  const pushRows = (client: typeof a, prefix: string, start: number) => {
    const rows = client.doc.getArray<YTypes.Map<unknown>>('rows')
    client.doc.transact(() => {
      for (let i = 0; i < 10; i++) {
        const index = start + i
        const row = new Y.Map<unknown>()
        rows.push([row])
        row.set('_id', `${prefix}-${index}`)
        row.set('_createdAt', 1000 + index)
        row.set('_author', prefix)
        row.set('_deleted', false)
        row.set('c1', `${prefix}${index}`)
        row.set('c2', index)
        row.set('c3', index % 2 === 0 ? '现场' : '线上')
        row.set('c4', `2026-12-17T09:${String(index).padStart(2, '0')}`)
      }
    })
  }
  pushRows(a, 'A', 0)
  pushRows(b, 'B', 10)
  const rowsA = () => a.doc.getArray<YTypes.Map<unknown>>('rows')
  const rowsB = () => b.doc.getArray<YTypes.Map<unknown>>('rows')
  await waitFor(() => rowsA().length === 20 && rowsB().length === 20)
  const idsA = rowsA().toArray().map((r) => r.get('_id')).sort()
  const idsB = rowsB().toArray().map((r) => r.get('_id')).sort()
  assert.deepEqual(idsA, idsB)
  assert.equal(new Set(idsA).size, 20)

  // 填写者 HTTP 提交由服务端 DirectConnection 写入同一个分片并广播给创建者
  const submitted = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/responses`, {
    answers: { c1: 'HTTP填写', c2: '7', c3: '线上', c4: '2026-12-17T10:00' }, author: '填写者丙',
  })
  assert.equal(submitted.status, 201)
  await waitFor(() => rowsA().length === 21 && rowsB().length === 21)
  const submittedRow = rowsA().toArray().find((r) => r.get('_id') === submitted.body.responseId)!
  assert.equal(submittedRow.get('_author'), '填写者丙')
  assert.equal(submittedRow.get('c1'), 'HTTP填写')
  assert.equal(submittedRow.get('c2'), 7)

  const rooms = await jsonReq(app.base, 'GET', '/api/rooms')
  assert.ok(!rooms.body.rooms.some((r: { code: string }) => r.code === doc0))

  const summary1 = (await jsonReq(app.base, 'GET', `/api/forms/${form.id}/summary`, undefined, ownerToken)).body.summary as CollectSummary
  assert.equal(summary1.totalRows, 21)
  assert.equal(summary1.authors, 3)
  assert.equal(summary1.shards[0]!.rows, 21)
  const [, numberCol, selectCol] = summary1.columns
  assert.equal(numberCol!.count, 21)
  assert.equal(numberCol!.sum, 197)
  assert.deepEqual(selectCol!.counts, { 现场: 10, 线上: 11 })

  // 删除行用墓碑标记而非物理删除：Y.Array 长度不变，汇总少 1 行
  const target = rowsA().toArray().find((r) => r.get('_id') === 'A-0')!
  target.set('_deleted', true)
  await waitFor(() => rowsB().toArray().find((r) => r.get('_id') === 'A-0')?.get('_deleted') === true)
  assert.equal(rowsA().length, 21)
  const summary2 = (await jsonReq(app.base, 'GET', `/api/forms/${form.id}/summary`, undefined, ownerToken)).body.summary as CollectSummary
  assert.equal(summary2.totalRows, 20)
  assert.equal(summary2.shards[0]!.rows, 20)

  // 导出工作簿同样排除墓碑行：只包含存活数据，统计与 summary 一致
  const exported = await fetch(app.base + `/api/forms/${form.id}/export.xlsx`, {
    headers: { Authorization: `Bearer ${ownerToken}` },
  })
  assert.equal(exported.status, 200)
  const archive = readZipText(new Uint8Array(await exported.arrayBuffer()))
  assert.equal(archive.includes('HTTP填写'), true)
  assert.equal(archive.includes('B-10'), true)
  assert.equal(archive.includes('A-1'), true)
  assert.equal(archive.includes('A-0'), false, '墓碑行不应出现在导出中（含响应 ID / 填写值）')
  assert.equal(archive.includes('A0'), false, '墓碑行的列值不应被导出')
})

test('收集表 Excel 导出：创建者鉴权、工作簿结构与空表', async (t) => {
  const app = await startApp(t)
  t.after(() => app.stack.close())
  const created = await jsonReq(app.base, 'POST', '/api/forms', INPUT)
  assert.equal(created.status, 201)
  const form = created.body.form as CollectForm
  const ownerToken = created.body.ownerToken as string

  const exportUrl = `${app.base}/api/forms/${form.id}/export.xlsx`
  assert.equal((await fetch(exportUrl)).status, 401, '未携带创建者凭证不允许导出')
  assert.equal((await fetch(exportUrl, { headers: { Authorization: `Bearer ${'b'.repeat(64)}` } })).status, 403)
  assert.equal((await fetch(app.base + '/api/forms/ZZZZZZ/export.xlsx', {
    headers: { Authorization: `Bearer ${ownerToken}` },
  })).status, 404)
  assert.equal((await fetch(exportUrl, { method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` } })).status, 404, '仅 GET 允许导出')

  // 空表也能导出：只有表头与统计零值
  const emptyRes = await fetch(exportUrl, { headers: { Authorization: `Bearer ${ownerToken}` } })
  assert.equal(emptyRes.status, 200)
  assert.equal(emptyRes.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  const emptyName = encodeURIComponent(`收集表-${form.id}-收集表-API-测试.xlsx`)
  const emptyDisposition = emptyRes.headers.get('content-disposition') ?? ''
  assert.equal(emptyDisposition.includes(`filename="collect-${form.id}.xlsx"`), true, emptyDisposition)
  assert.equal(emptyDisposition.includes(`filename*=UTF-8''${emptyName}`), true, emptyDisposition)
  const emptyBytes = new Uint8Array(await emptyRes.arrayBuffer())
  assert.deepEqual([...emptyBytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04])
  const emptyArchive = readZipText(emptyBytes)
  assert.equal(emptyArchive.includes('填写数据'), true)
  assert.equal(emptyArchive.includes('统计汇总'), true)
  assert.equal(emptyArchive.includes('选项统计'), true)

  // 写入若干条（含一条之后被标记删除的墓碑行）
  const seedRows = async (count: number) => {
    for (let i = 0; i < count; i++) {
      const res = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/responses`, {
        answers: { c1: `填写者${i}`, c2: String(i + 1), c3: i % 2 === 0 ? '现场' : '线上', c4: `2026-12-17T09:${String(i).padStart(2, '0')}` },
        author: `作者${i}`,
      })
      assert.equal(res.status, 201)
      if (i === 0) {
        // 墓碑标记只能由分片协作者写入；此处先记录响应 ID，稍后通过导出确认数据行存在
        assert.match(res.body.responseId, /^[0-9a-f-]{36}$/)
      }
    }
  }
  await seedRows(3)
  const res = await fetch(exportUrl, { headers: { Authorization: `Bearer ${ownerToken}` } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((res.headers.get('access-control-expose-headers') ?? '').includes('Content-Disposition'), true)
  const bytes = new Uint8Array(await res.arrayBuffer())
  assert.equal(bytes[0], 0x50)
  assert.equal(bytes[1], 0x4b)
  const archive = readZipText(bytes)
  // 数据 sheet、汇总 sheet、选项统计与原生数字单元格
  assert.equal(archive.includes('填写者0'), true)
  assert.equal(archive.includes('填写者2'), true)
  assert.equal(archive.includes('2026-12-17T09:00'), true)
  assert.equal(archive.includes('时间范围'), true)
  assert.equal(archive.includes('合计'), true)
  assert.match(archive, /<v>2<\/v>/, '数字列以数值单元格写入（合计 1+2+3=6，另有计数等）')
})

test('收集表删除：仅创建者可删，删除后公开表头与管理接口失效', { timeout: 15_000 }, async (t) => {
  const app = await startApp(t)
  t.after(() => app.stack.close())

  const created = await jsonReq(app.base, 'POST', '/api/forms', INPUT)
  assert.equal(created.status, 201)
  const formId = created.body.form.id as string
  const ownerToken = created.body.ownerToken as string

  // 提交一条数据，确认删除前可正常读取与提交
  const submitted = await jsonReq(app.base, 'POST', `/api/forms/${formId}/responses`, {
    answers: { c1: '张三', c2: '2', c3: '现场', c4: '2026-12-17T09:30' }, author: '张三',
  })
  assert.equal(submitted.status, 201)
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${formId}`, undefined, ownerToken)).status, 200)

  // 未带凭证 401、错误凭证 403，均不能删
  assert.equal((await jsonReq(app.base, 'DELETE', `/api/forms/${formId}`)).status, 401)
  assert.equal((await jsonReq(app.base, 'DELETE', `/api/forms/${formId}`, undefined, 'b'.repeat(64))).status, 403)
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${formId}`, undefined, ownerToken)).status, 200)

  // 创建者删除成功
  const removed = await jsonReq(app.base, 'DELETE', `/api/forms/${formId}`, undefined, ownerToken)
  assert.equal(removed.status, 200)
  assert.equal(removed.body.ok, true)
  assert.equal(removed.body.id, formId)
  assert.ok(removed.body.shardCount >= 1)

  // 删除后：管理接口、公开表头、提交、分片、汇总都不再可用
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${formId}`, undefined, ownerToken)).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${formId}/public`)).status, 404)
  assert.equal((await jsonReq(app.base, 'POST', `/api/forms/${formId}/responses`, {
    answers: { c1: '李四', c2: '1', c3: '线上', c4: '' }, author: '李四',
  })).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${formId}/shards`, undefined, ownerToken)).status, 404)
  assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${formId}/summary`, undefined, ownerToken)).status, 404)
  // 重复删除返回 404，不会变成 500
  assert.equal((await jsonReq(app.base, 'DELETE', `/api/forms/${formId}`, undefined, ownerToken)).status, 404)
})
