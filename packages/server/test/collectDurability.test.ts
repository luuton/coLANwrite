import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { collectShardDocName, type CollectSubmitResult, type CollectSummary } from '@colanwrite/shared/collect'

// DATA_DIR 在模块加载时读取。只对当前测试进程中临时创建的分片注入故障。
const dir = fs.mkdtempSync(join(tmpdir(), 'colanwrite-collect-durability-'))
const previousDir = process.env['COLANWRITE_DATA_DIR']
process.env['COLANWRITE_DATA_DIR'] = dir
after(() => {
  if (previousDir === undefined) delete process.env['COLANWRITE_DATA_DIR']
  else process.env['COLANWRITE_DATA_DIR'] = previousDir
  fs.rmSync(dir, { recursive: true, force: true })
})
const { startStack } = await import('../src/stack.ts')
const { readCollectRows } = await import('../src/collect-rows.ts')

async function setup(t: TestContext) {
  t.mock.method(console, 'log', () => {})
  const start = () => startStack({
    port: 0, tls: false, signaling: false, enrollFile: null, auditFile: null, formsFile: join(dir, 'forms.json'),
  })
  let stack = await start()
  t.after(() => stack.close())
  const base = () => `http://127.0.0.1:${(stack.server.address() as AddressInfo).port}/api/forms`
  const post = (path: string, body: unknown, token?: string) => fetch(base() + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  })
  const created = await post('', { title: '落盘测试', columns: [{ label: '人数', type: 'number', required: true }] })
  assert.equal(created.status, 201)
  const { form: { id }, ownerToken } = await created.json() as { form: { id: string }; ownerToken: string }
  const docName = collectShardDocName(id, 0)
  const seeded = await post(`/${id}/responses`, { answers: { c1: '3' } })
  assert.equal(seeded.status, 201)
  const { responseId } = await seeded.json() as CollectSubmitResult
  return {
    get stack() { return stack },
    docName, responseId, file: join(dir, docName + '.ydoc'),
    submit: () => post(`/${id}/responses`, { answers: { c1: '7' }, clientToken: 'retry-12345' }),
    owner: (path: string, body: unknown = {}) => post(`/${id}/${path}`, body, ownerToken),
    async restart() {
      await stack.close()
      stack = await start()
    },
    async checkSummary(totalRows: number, sum: number) {
      const response = await fetch(`${base()}/${id}/summary`, { headers: { Authorization: `Bearer ${ownerToken}` } })
      assert.equal(response.status, 200)
      const { summary } = await response.json() as { summary: CollectSummary }
      assert.equal(summary.totalRows, totalRows)
      assert.equal(summary.columns[0]!.sum, sum)
    },
  }
}

// 同时拦截旧实现的直接写入和原子替换，其他文件（表单索引、WAL 等）仍正常读写。
async function failIO(file: string, action: () => Promise<Response>, mode: 'save' | 'read' = 'save') {
  const before = fs.readFileSync(file)
  const { readFileSync, writeFileSync, renameSync } = fs
  let failures = 0
  function fail(syscall: string): never {
    failures++
    throw Object.assign(new Error('分片 I/O 故障'), { code: 'EIO', syscall })
  }
  if (mode === 'read') {
    fs.readFileSync = new Proxy(readFileSync, {
      apply: (read, receiver, args) => args[0] === file ? fail('read') : Reflect.apply(read, receiver, args),
    })
  } else {
    fs.writeFileSync = (path, ...args) => path === file ? fail('write') : writeFileSync(path, ...args)
    fs.renameSync = (source, target) => target === file ? fail('rename') : renameSync(source, target)
  }
  syncBuiltinESMExports()
  try {
    const response = await action()
    assert.ok(failures > 0, '应命中指定分片的 I/O 故障')
    assert.equal(response.status, 503)
    assert.ok((await response.json() as { error: string }).error)
  } finally {
    Object.assign(fs, { readFileSync, writeFileSync, renameSync })
    syncBuiltinESMExports()
  }
  assert.deepEqual(fs.readFileSync(file), before)
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
}

test('收集表写盘失败返回 503，保留已有数据，同一 clientToken 可重试且仅写一行', async t => {
  const app = await setup(t)
  await failIO(app.file, app.submit)
  await app.checkSummary(1, 3)
  const saved = await app.submit()
  assert.equal(saved.status, 201)
  const result = await saved.json() as CollectSubmitResult
  assert.ok(result.responseId)
  assert.deepEqual(readCollectRows(app.docName).map(row => row.id), [app.responseId, result.responseId])
  const replay = await app.submit()
  assert.equal(replay.status, 201)
  assert.deepEqual(await replay.json(), result)
  await app.checkSummary(2, 10)
  await app.restart()
  await app.checkSummary(2, 10)
  assert.deepEqual(readCollectRows(app.docName).map(row => row.id), [app.responseId, result.responseId])
})

test('收集表存在活跃连接时，提交、改删和压实失败均不广播未保存的变更', async t => {
  const app = await setup(t)
  const collab = app.stack.collab!
  const connection = await collab.instance.hocuspocus.openDirectConnection(app.docName, {})
  try {
    const doc = collab.activeDocument(app.docName)!
    let updates = 0
    doc.on('update', () => { updates++ })
    const row = `rows/${app.responseId}`
    await failIO(app.file, app.submit)
    await failIO(app.file, () => app.owner(row + '/update', { answers: { c1: '5' } }))
    await failIO(app.file, () => app.owner(row + '/delete'))
    assert.equal(updates, 0)
    await app.checkSummary(1, 3)

    assert.equal((await app.owner(row + '/delete')).status, 200)
    assert.equal(updates, 1)
    await failIO(app.file, () => app.owner('compact'))
    assert.equal(updates, 1)
    assert.equal(doc.getArray('rows').length, 1, '压实失败后应保留墓碑')
    assert.equal((await app.owner('compact')).status, 200)
    assert.equal(doc.getArray('rows').length, 0)
  } finally {
    await connection.disconnect()
  }
})

test('收集表读取失败或快照损坏时保留原文件，修复后可重试', async t => {
  const app = await setup(t)
  await app.restart()
  await failIO(app.file, app.submit, 'read')
  const original = fs.readFileSync(app.file)
  const corrupt = Buffer.from([0xff])
  fs.writeFileSync(app.file, corrupt)
  assert.equal((await app.submit()).status, 503)
  // 压实直接加载协同文档，不经过提交前的分片行数检查。
  assert.equal((await app.owner('compact')).status, 503)
  await app.restart()
  assert.deepEqual(fs.readFileSync(app.file), corrupt)
  fs.writeFileSync(app.file, original)
  assert.equal((await app.submit()).status, 201)
  await app.checkSummary(2, 10)
})
