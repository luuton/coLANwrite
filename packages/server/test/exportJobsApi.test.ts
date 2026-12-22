import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import type { AddressInfo } from 'node:net'
import { collectShardDocName } from '@colanwrite/shared/collect'

const dataDir = mkdtempSync(join(tmpdir(), 'colanwrite-export-jobs-api-data-'))
const previousDataDir = process.env['COLANWRITE_DATA_DIR']
process.env['COLANWRITE_DATA_DIR'] = dataDir
after(() => {
  if (previousDataDir === undefined) delete process.env['COLANWRITE_DATA_DIR']
  else process.env['COLANWRITE_DATA_DIR'] = previousDataDir
  rmSync(dataDir, { recursive: true, force: true })
})
const { startStack } = await import('../src/stack.ts')
const { createFeatureApiContext } = await import('../src/feature-api.ts')
const { adminToken } = await import('../src/adminAuth.ts')

interface Paths {
  dir: string
  enrollFile: string
  formsFile: string
  auditFile: string
  exportJobsDir: string
}

function makePaths(t: TestContext): Paths {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-export-jobs-api-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return {
    dir,
    enrollFile: join(dir, 'enroll.json'),
    formsFile: join(dir, 'forms.json'),
    auditFile: join(dir, 'audit.jsonl'),
    exportJobsDir: join(dir, 'export-jobs'),
  }
}

async function boot(
  paths: Paths,
  options: { collab?: boolean; featureContext?: ReturnType<typeof createFeatureApiContext> } = {},
) {
  const stack = await startStack({
    port: 0, tls: false, collab: options.collab ?? true, signaling: false, api: true, staticDir: null,
    enrollFile: paths.enrollFile,
    formsFile: paths.formsFile,
    auditFile: paths.auditFile,
    exportJobsDir: paths.exportJobsDir,
    ...(options.featureContext ? { featureContext: options.featureContext } : {}),
  })
  const addr = stack.server.address() as AddressInfo
  return { stack, base: `http://127.0.0.1:${addr.port}` }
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

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitJob(
  base: string,
  jobsPath: string,
  jobId: string,
  token: string,
  want: 'succeeded' | 'failed' = 'succeeded',
): Promise<any> {
  let last: any = null
  for (let i = 0; i < 150; i += 1) {
    const res = await jsonReq(base, 'GET', `${jobsPath}/${jobId}`, undefined, token)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    last = res.body.job
    if (last.status === want) return last
    await sleep(20)
  }
  assert.fail(`job ${jobId} did not reach ${want}: ${JSON.stringify(last)}`)
}

test('后台导出任务 API（选课）：创建、轮询、下载、鉴权、重启后持久与跨资源隔离', { timeout: 20_000 }, async (t) => {
  t.mock.method(console, 'log', () => {})
  const paths = makePaths(t)
  const first = await boot(paths)
  let systemId = ''
  let ownerToken = ''
  let jobId = ''
  let payloadBytes = 0
  try {
    const info = await (await fetch(first.base + '/api/info')).json() as any
    assert.equal(info.capabilities.exportJobs, true)

    const created = await jsonReq(first.base, 'POST', '/api/enroll/systems', {
      title: '后台导出任务 API',
      courses: [{ id: 'c1', title: '课程一', capacity: 5 }],
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    systemId = created.body.system.id
    ownerToken = created.body.ownerToken
    const jobsPath = `/api/enroll/systems/${systemId}/export-jobs`

    assert.equal((await fetch(first.base + jobsPath)).status, 401)
    assert.equal((await fetch(first.base + jobsPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'xlsx' }),
    })).status, 401)
    assert.equal((await fetch(first.base + jobsPath, {
      headers: { Authorization: `Bearer ${'f'.repeat(64)}` },
    })).status, 403)

    const badFormat = await jsonReq(first.base, 'POST', jobsPath, { format: 'pdf' }, ownerToken)
    assert.equal(badFormat.status, 400)
    const emptyBody = await jsonReq(first.base, 'POST', jobsPath, undefined, ownerToken)
    assert.equal(emptyBody.status, 400)

    const createdJob = await jsonReq(first.base, 'POST', jobsPath, { format: 'xlsx' }, ownerToken)
    assert.equal(createdJob.status, 202, JSON.stringify(createdJob.body))
    const job = createdJob.body.job
    assert.match(job.id, /^[0-9a-f]{32}$/)
    assert.equal(job.kind, 'enroll')
    assert.equal(job.resourceId, systemId)
    assert.equal(job.format, 'xlsx')
    assert.ok(['queued', 'running', 'succeeded'].includes(job.status))
    jobId = job.id

    const done = await waitJob(first.base, jobsPath, jobId, ownerToken)
    assert.equal(done.status, 'succeeded')
    assert.equal(done.kind, 'enroll')
    assert.equal(typeof done.filename, 'string')
    assert.ok(done.bytes > 0)
    payloadBytes = done.bytes
    assert.equal(done.error, null)
    assert.equal(done.expiresAt, done.finishedAt + 24 * 60 * 60 * 1000)

    const list = await jsonReq(first.base, 'GET', jobsPath, undefined, ownerToken)
    assert.equal(list.status, 200)
    assert.equal(list.body.jobs.length, 1)
    assert.equal(list.body.jobs[0].id, jobId)
    assert.equal('asciiFilename' in list.body.jobs[0], false, '内部 ASCII 文件名不返回')
    assert.equal(JSON.stringify(list.body).includes(ownerToken), false)

    assert.equal((await jsonReq(first.base, 'GET', `${jobsPath}/not-a-job-id`, undefined, ownerToken)).status, 404)
    assert.equal((await jsonReq(first.base, 'GET', `${jobsPath}/${'0'.repeat(32)}`, undefined, ownerToken)).status, 404)

    const downloadUrl = `${first.base}${jobsPath}/${jobId}/download`
    assert.equal((await fetch(downloadUrl)).status, 401)
    const downloaded = await fetch(downloadUrl, { headers: { Authorization: `Bearer ${ownerToken}` } })
    assert.equal(downloaded.status, 200)
    assert.equal(downloaded.headers.get('content-type'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    assert.equal(downloaded.headers.get('cache-control'), 'no-store')
    assert.equal(downloaded.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(downloaded.headers.get('content-length'), String(payloadBytes))
    const disposition = downloaded.headers.get('content-disposition') ?? ''
    assert.equal(disposition.includes(`filename="enroll-${systemId}.xlsx"`), true, disposition)
    assert.equal(disposition.includes(`filename*=UTF-8''`), true, disposition)
    const bytes = new Uint8Array(await downloaded.arrayBuffer())
    assert.equal(bytes.length, payloadBytes)
    assert.deepEqual([...bytes.subarray(0, 2)], [0x50, 0x4B], '下载内容为 ZIP/XLSX 魔数')

    // 另一资源不能用本资源路径读取任务
    const other = await jsonReq(first.base, 'POST', '/api/enroll/systems', { title: '另一个系统' })
    assert.equal(other.status, 201)
    const otherPath = `/api/enroll/systems/${other.body.system.id}/export-jobs`
    assert.equal((await jsonReq(first.base, 'GET', `${otherPath}/${jobId}`, undefined, other.body.ownerToken)).status, 404)
    assert.equal((await fetch(`${first.base}${otherPath}/${jobId}/download`, {
      headers: { Authorization: `Bearer ${other.body.ownerToken}` },
    })).status, 404)
  } finally {
    await first.stack.close()
  }

  // 重启同一数据目录：任务状态与生成文件仍可查询下载
  const second = await boot(paths)
  try {
    const jobsPath = `/api/enroll/systems/${systemId}/export-jobs`
    const list = await jsonReq(second.base, 'GET', jobsPath, undefined, ownerToken)
    assert.equal(list.status, 200)
    assert.equal(list.body.jobs[0].id, jobId)
    assert.equal(list.body.jobs[0].status, 'succeeded')
    const res = await fetch(`${second.base}${jobsPath}/${jobId}/download`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })
    assert.equal(res.status, 200)
    const bytes = new Uint8Array(await res.arrayBuffer())
    assert.equal(bytes.length, payloadBytes)
    assert.deepEqual([...bytes.subarray(0, 2)], [0x50, 0x4B])
  } finally {
    await second.stack.close()
  }
})

test('后台导出任务 API（收集表）：默认格式/CSV 下载与跨资源隔离', { timeout: 15_000 }, async (t) => {
  t.mock.method(console, 'log', () => {})
  const paths = makePaths(t)
  const app = await boot(paths)
  try {
    const created = await jsonReq(app.base, 'POST', '/api/forms', {
      title: '后台导出任务收集表',
      columns: [
        { label: '姓名', type: 'text', required: true },
        { label: '人数', type: 'number' },
      ],
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const form = created.body.form as { id: string }
    const ownerToken = created.body.ownerToken as string
    const submitted = await jsonReq(app.base, 'POST', `/api/forms/${form.id}/responses`, {
      author: '张三',
      answers: { c1: '李四', c2: '3' },
    })
    assert.equal(submitted.status, 201, JSON.stringify(submitted.body))

    const jobsPath = `/api/forms/${form.id}/export-jobs`
    assert.equal((await fetch(app.base + jobsPath)).status, 401)
    const badFormat = await jsonReq(app.base, 'POST', jobsPath, { format: 'pdf' }, ownerToken)
    assert.equal(badFormat.status, 400)

    const createdJob = await jsonReq(app.base, 'POST', jobsPath, { format: 'csv' }, ownerToken)
    assert.equal(createdJob.status, 202, JSON.stringify(createdJob.body))
    const jobId = createdJob.body.job.id as string
    assert.equal(createdJob.body.job.kind, 'collect')
    assert.equal(createdJob.body.job.format, 'csv')
    const done = await waitJob(app.base, jobsPath, jobId, ownerToken)
    assert.equal(done.status, 'succeeded')
    assert.ok(done.bytes > 0)

    const downloadUrl = `${app.base}${jobsPath}/${jobId}/download`
    const res = await fetch(downloadUrl, { headers: { Authorization: `Bearer ${ownerToken}` } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8')
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    const disposition = res.headers.get('content-disposition') ?? ''
    assert.equal(disposition.includes(`filename="collect-${form.id}.csv"`), true, disposition)
    const bytes = new Uint8Array(await res.arrayBuffer())
    assert.equal(bytes.length, done.bytes)
    assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'CSV 带 UTF-8 BOM')
    const text = new TextDecoder('utf-8').decode(bytes)
    assert.equal(text.includes('记录ID,提交时间,填写者,姓名,人数\r\n'), true)
    assert.equal(text.includes(',张三,李四,3\r\n'), true)
    assert.equal(text.includes(ownerToken), false)
    assert.equal(text.includes('ownerHash'), false)

    const other = await jsonReq(app.base, 'POST', '/api/forms', {
      title: '另一个收集表',
      columns: [{ label: '名称', type: 'text' }],
    })
    assert.equal(other.status, 201, JSON.stringify(other.body))
    const otherPath = `/api/forms/${other.body.form.id}/export-jobs`
    assert.equal((await jsonReq(app.base, 'GET', `${otherPath}/${jobId}`, undefined, other.body.ownerToken)).status, 404)
    assert.equal((await fetch(`${app.base}${otherPath}/${jobId}/download`, {
      headers: { Authorization: `Bearer ${other.body.ownerToken}` },
    })).status, 404)
  } finally {
    await app.stack.close()
  }
})

test('后台导出任务审计记录实际委派角色，选课删除与导出互斥并清理结果', { timeout: 25_000 }, async (t) => {
  t.mock.method(console, 'log', () => {})
  const paths = makePaths(t)
  const context = createFeatureApiContext()
  const app = await boot(paths, { featureContext: context })
  try {
    const created = await jsonReq(app.base, 'POST', '/api/enroll/systems', {
      title: '委派导出审计',
      courses: [{ id: 'c1', title: '课程一', capacity: 5 }],
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const systemId = created.body.system.id as string
    const ownerToken = created.body.ownerToken as string
    const basePath = `/api/enroll/systems/${systemId}`
    const viewAdmin = await jsonReq(app.base, 'POST', `${basePath}/admins`, {
      label: '查看管理员', role: 'view',
    }, ownerToken)
    assert.equal(viewAdmin.status, 201, JSON.stringify(viewAdmin.body))
    const viewToken = viewAdmin.body.token as string
    const jobsPath = `${basePath}/export-jobs`

    const createdJob = await jsonReq(app.base, 'POST', jobsPath, { format: 'csv' }, viewToken)
    assert.equal(createdJob.status, 202, JSON.stringify(createdJob.body))
    const jobId = createdJob.body.job.id as string
    const done = await waitJob(app.base, jobsPath, jobId, viewToken)
    assert.equal(done.status, 'succeeded')
    const download = await fetch(`${app.base}${jobsPath}/${jobId}/download`, {
      headers: { Authorization: `Bearer ${viewToken}` },
    })
    assert.equal(download.status, 200)
    await download.arrayBuffer()
    await sleep(50)

    const audit = await jsonReq(app.base, 'GET', `${basePath}/audit?limit=200`, undefined, ownerToken)
    assert.equal(audit.status, 200)
    for (const event of ['enroll-export-job-created', 'enroll-export-job-finished', 'enroll-export-job-downloaded']) {
      const entry = audit.body.entries.find((item: any) => item.event === event && item.fields.job === jobId)
      assert.ok(entry, `缺少审计事件 ${event}`)
      assert.equal(entry.fields.actor, 'view', `${event} 应记录实际委派角色`)
    }

    const release = context.guards.exportGate.tryAcquire(`enroll|${systemId}`)
    assert.ok(release)
    const busyDelete = await jsonReq(app.base, 'POST', `${basePath}/delete`, undefined, ownerToken)
    assert.equal(busyDelete.status, 409)
    assert.equal((await fetch(`${app.base}${basePath}/public`)).status, 200, '删除被拒绝后资源仍存在')
    release!()

    const deleteAdmin = await jsonReq(app.base, 'POST', `${basePath}/admins`, {
      label: '删除管理员', role: 'delete',
    }, ownerToken)
    assert.equal(deleteAdmin.status, 201)
    const deleted = await jsonReq(app.base, 'POST', `${basePath}/delete`, undefined, deleteAdmin.body.token)
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body))
    assert.equal(existsSync(join(paths.exportJobsDir, `${jobId}.bin`)), false)
    const disk = JSON.parse(readFileSync(join(paths.exportJobsDir, 'jobs.json'), 'utf8')) as {
      jobs: Array<{ id: string }>
    }
    assert.equal(disk.jobs.some((item) => item.id === jobId), false)
    assert.deepEqual(app.stack.exportJobs?.list('enroll', systemId), [])
  } finally {
    await app.stack.close()
  }
})

test('收集表删除与导出互斥并清理任务结果文件与元数据', { timeout: 15_000 }, async (t) => {
  t.mock.method(console, 'log', () => {})
  const paths = makePaths(t)
  const context = createFeatureApiContext()
  const app = await boot(paths, { featureContext: context })
  try {
    const created = await jsonReq(app.base, 'POST', '/api/forms', {
      title: '删除清理导出任务',
      columns: [{ label: '姓名', type: 'text', required: true }],
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const formId = created.body.form.id as string
    const ownerToken = created.body.ownerToken as string
    const jobsPath = `/api/forms/${formId}/export-jobs`
    const createdJob = await jsonReq(app.base, 'POST', jobsPath, { format: 'xlsx' }, ownerToken)
    assert.equal(createdJob.status, 202, JSON.stringify(createdJob.body))
    const jobId = createdJob.body.job.id as string
    const done = await waitJob(app.base, jobsPath, jobId, ownerToken)
    assert.equal(done.status, 'succeeded')
    const payloadPath = join(paths.exportJobsDir, `${jobId}.bin`)
    assert.equal(existsSync(payloadPath), true)

    const release = context.guards.exportGate.tryAcquire(`collect|${formId}`)
    assert.ok(release)
    const busyDelete = await jsonReq(app.base, 'DELETE', `/api/forms/${formId}`, undefined, ownerToken)
    assert.equal(busyDelete.status, 409)
    const adminPath = `/api/admin/collect-forms/${formId}`
    const busyAdmin = await jsonReq(app.base, 'DELETE', adminPath, undefined, adminToken())
    assert.equal(busyAdmin.status, 409)
    assert.equal((await fetch(`${app.base}/api/forms/${formId}`)).status, 401, '无凭证读取仍拒绝')
    assert.equal((await jsonReq(app.base, 'GET', `/api/forms/${formId}`, undefined, ownerToken)).status, 200)
    release!()

    const removed = await jsonReq(app.base, 'DELETE', adminPath, undefined, adminToken())
    assert.equal(removed.status, 200, JSON.stringify(removed.body))
    assert.equal(existsSync(payloadPath), false)
    const disk = JSON.parse(readFileSync(join(paths.exportJobsDir, 'jobs.json'), 'utf8')) as {
      jobs: Array<{ id: string }>
    }
    assert.equal(disk.jobs.some((item) => item.id === jobId), false)
    assert.deepEqual(app.stack.exportJobs?.list('collect', formId), [])
  } finally {
    await app.stack.close()
  }
})

test('收集表分片不可读时直接导出、归档与后台导出均明确失败而非少行', { timeout: 20_000 }, async (t) => {
  t.mock.method(console, 'log', () => {})
  const paths = makePaths(t)
  const app = await boot(paths, { collab: false })
  try {
    const created = await jsonReq(app.base, 'POST', '/api/forms', {
      title: '分片读取失败',
      columns: [{ label: '姓名', type: 'text', required: true }],
    })
    assert.equal(created.status, 201, JSON.stringify(created.body))
    const formId = created.body.form.id as string
    const ownerToken = created.body.ownerToken as string
    const docName = collectShardDocName(formId, 0)
    const shardFile = join(dataDir, `${encodeURIComponent(docName)}.ydoc`)
    writeFileSync(shardFile, Buffer.from([0xff, 0x00, 0xff]))

    const direct = await fetch(`${app.base}/api/forms/${formId}/export.xlsx`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })
    assert.equal(direct.status, 503)
    const directBody = await direct.json() as { error?: string }
    assert.match(directBody.error ?? '', /无法读取收集表分片/)

    const archive = await fetch(`${app.base}/api/export-archive`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        format: 'csv',
        resources: [{ kind: 'collect', id: formId, ownerToken }],
      }),
    })
    assert.equal(archive.status, 503)
    const archiveBody = await archive.json() as { error?: string }
    assert.match(archiveBody.error ?? '', /无法读取收集表分片/)

    const jobsPath = `/api/forms/${formId}/export-jobs`
    const createdJob = await jsonReq(app.base, 'POST', jobsPath, { format: 'csv' }, ownerToken)
    assert.equal(createdJob.status, 202, JSON.stringify(createdJob.body))
    const jobId = createdJob.body.job.id as string
    const failed = await waitJob(app.base, jobsPath, jobId, ownerToken, 'failed')
    assert.match(failed.error ?? '', /无法读取收集表分片/)
    assert.equal(existsSync(join(paths.exportJobsDir, `${jobId}.bin`)), false)
  } finally {
    await app.stack.close()
  }
})
