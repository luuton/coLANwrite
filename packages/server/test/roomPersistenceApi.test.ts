import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { handleApi } from '../src/http-api.ts'
import { registry } from '../src/room.ts'

test('磁盘写入失败时创建、改名和关闭返回503，已有房间保持可用', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-room-api-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'rooms.json')
  registry.enablePersistence(file)
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname
    void handleApi(req, res, path).catch(() => res.writeHead(500).end())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const port = (server.address() as AddressInfo).port

  const send = (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> =>
    new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method, path, agent: false }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
          } catch (error) { reject(error) }
        })
        res.on('error', reject)
      })
      req.on('error', reject)
      req.setTimeout(3000, () => req.destroy(new Error('测试请求超时')))
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })

  const created = await send('POST', '/api/rooms', { title: '已落盘', password: 'password123' })
  assert.equal(created.status, 201)
  const { code, ownerToken } = created.body
  assert.equal(registry.get(code)!.title, '已落盘')
  const disk = readFileSync(file, 'utf8')
  assert.ok(!disk.includes('password123'), '不应存明文口令')
  assert.ok(!disk.includes(ownerToken), '不应存创建者的明文凭证')
  renameSync(file, join(dir, 'saved.json'))
  mkdirSync(file)

  const rename = await send('POST', `/api/rooms/${code}/title`, { title: '未落盘', ownerToken })
  assert.equal(rename.status, 503)
  assert.equal(registry.get(code)!.title, '已落盘')
  const close = await send('POST', `/api/rooms/${code}/close`, { ownerToken })
  assert.equal(close.status, 503)
  assert.equal(registry.isClosed(code), false)
  const failedCreate = await send('POST', '/api/rooms', { title: '失败的新房间' })
  assert.equal(failedCreate.status, 503)
  assert.equal(registry.list().length, 1)
  const lookup = await send('GET', `/api/rooms/${code}`)
  assert.equal(lookup.status, 200)
  assert.equal(lookup.body.title, '已落盘')
})
