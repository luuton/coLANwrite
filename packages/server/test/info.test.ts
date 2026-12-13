import test from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { startStack } from '../src/stack.ts'

async function start(opts: Parameters<typeof startStack>[0]) {
  const oldLog = console.log
  console.log = () => {}
  try {
    const stack = await startStack({ port: 0, tls: false, ...opts })
    const address = stack.server.address() as AddressInfo
    return { stack, base: 'http://127.0.0.1:' + address.port }
  } finally {
    console.log = oldLog
  }
}

test('backend 模式声明 collab/rooms 能力', async () => {
  const { stack, base } = await start({ collab: true, signaling: true, api: true, staticDir: null })
  try {
    const info = await (await fetch(base + '/api/info')).json() as any
    assert.equal(info.service, 'colanwrite')
    assert.equal(info.protocol, 1)
    assert.equal(info.mode, 'backend')
    assert.equal(info.capabilities.collab, true)
    assert.equal(info.capabilities.rooms, true)
    assert.equal(info.capabilities.static, false)
    assert.equal(info.endpoints.collab, '/collab')
    assert.equal(info.endpoints.api, '/api')
    assert.equal(typeof info.version, 'string')
  } finally {
    await stack.close()
  }
})

test('仅信令模式保留 info/health，关闭房间 API', async () => {
  const { stack, base } = await start({ collab: false, signaling: true, api: false, staticDir: null })
  try {
    const info = await (await fetch(base + '/api/info')).json() as any
    assert.equal(info.mode, 'signaling')
    assert.equal(info.capabilities.collab, false)
    assert.equal(info.capabilities.rooms, false)
    assert.equal(info.endpoints.api, null)
    assert.equal(info.endpoints.collab, null)
    assert.equal(info.endpoints.signaling, '/signaling')

    assert.equal((await fetch(base + '/api/health')).status, 200)
    assert.equal((await fetch(base + '/api/rooms')).status, 404)
  } finally {
    await stack.close()
  }
})
