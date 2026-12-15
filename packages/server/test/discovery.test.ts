import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { broadcastAddresses, parseDiscovery, startDiscovery } from '../src/discovery.ts'
import { handleApi } from '../src/http-api.ts'
import { localIPv4, localIPv4Entries } from '../src/tls.ts'

test('局域网通告按实际掩码计算广播，忽略回环地址', () => {
  const device = {
    family: 'IPv4' as const, mac: '', internal: false, address: '192.0.2.66',
    netmask: '255.255.255.192', cidr: '192.0.2.66/26',
  }
  const addresses = broadcastAddresses({
    lan: [device], loopback: [{ ...device, address: '127.0.0.1', internal: true }],
  })
  assert.deepEqual([...addresses], ['255.255.255.255', '192.0.2.127'])
})

test('通告只发送有限的房间摘要，接收器忽略不完整或其他服务的数据', () => {
  const discovery = startDiscovery({
    servicePort: 8443,
    getRooms: () => Array.from({ length: 500 }, () => ({
      code: 'ABC234', title: '会议'.repeat(40), users: 3, extra: 'not-for-broadcast',
    })),
  })
  const message = discovery.payload()
  const bytes = Buffer.from(JSON.stringify(message))
  assert.ok(bytes.length < 1500)
  assert.equal(bytes.includes('not-for-broadcast'), false)
  assert.equal(parseDiscovery(bytes)?.rooms[0]?.users, 3)
  for (const invalid of [{ service: 'other' }, { port: -1 }, { rooms: [null] }, { rooms: [{ code: 'bad' }] }]) {
    assert.equal(parseDiscovery(Buffer.from(JSON.stringify({ ...message, ...invalid }))), null)
  }
  assert.equal(parseDiscovery(Buffer.from('{')), null)
  discovery.stop()
})

test('局域网地址接口限本机访问，不通过开放的 CORS 返回网卡地址', async t => {
  const server = createServer((req, res) => { void handleApi(req, res, '/api/lan-addresses') })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close() })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  const url = `http://127.0.0.1:${addr.port}/api/lan-addresses`
  const response = await fetch(url)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('access-control-allow-origin'), null)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json() as {
    addresses: string[]
    entries: Array<{ address: string; name: string }>
  }
  assert.deepEqual(body.addresses, localIPv4())
  assert.deepEqual(body.entries, localIPv4Entries().map(({ address, name }) => ({ address, name })))
  const attempts: RequestInit[] = [
    { method: 'OPTIONS' }, { headers: { Origin: 'https://another.example.test' } },
    { headers: { 'X-Forwarded-For': '192.0.2.5' } },
  ]
  for (const options of attempts) {
    const denied = await fetch(url, options)
    assert.equal(denied.status, 403)
    assert.equal(denied.headers.get('access-control-allow-origin'), null)
    assert.equal(await denied.text(), '')
  }
})
