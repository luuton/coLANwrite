import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import WebSocket from 'ws'
import { createSignalingServer } from '../src/signaling.ts'

test('两端先订阅再同时发加密公告时，仅一方收到公告，普通订阅仍能被动接收', { timeout: 5000 }, async t => {
  const relay = createSignalingServer()
  const http = createServer()
  http.on('upgrade', relay.handleUpgrade)
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  const address = http.address()
  assert.ok(address && typeof address !== 'string')
  const url = `ws://127.0.0.1:${address.port}/signaling`
  const clients = [new WebSocket(url + '?announceFirst=1'), new WebSocket(url + '?announceFirst=1'), new WebSocket(url)]
  t.after(() => {
    for (const client of clients) client.terminate()
    relay.close()
    http.close()
  })
  const received = clients.map(() => [] as string[])
  await Promise.all(clients.map(async (client, i) => {
    client.on('message', data => {
      const msg = JSON.parse(data.toString())
      if (msg.type === 'publish') received[i]!.push(msg.data)
    })
    await once(client, 'open')
    const ready = once(client, 'message')
    client.send(JSON.stringify({ type: 'subscribe', topics: ['ABC234'] }))
    client.send(JSON.stringify({ type: 'ping' }))
    assert.equal(JSON.parse((await ready)[0].toString()).type, 'pong')
  }))
  const publish = (sender: number, data: string) =>
    clients[sender]!.send(JSON.stringify({ type: 'publish', topic: 'ABC234', data }))
  // 用普通订阅者观察转发完成，确保先订阅的两端都已就绪，不靠定时等待。
  const first = once(clients[2]!, 'message')
  publish(0, 'announce-a')
  await first
  const second = once(clients[0]!, 'message')
  publish(1, 'announce-b')
  await second
  const offer = once(clients[1]!, 'message')
  const forwarded = new Promise<void>(resolve => clients[2]!.on('message', data => {
    if (JSON.parse(data.toString()).data === 'offer-a') resolve()
  }))
  publish(0, 'offer-a')
  await Promise.all([offer, forwarded])
  assert.deepEqual(received, [['announce-b'], ['offer-a'], ['announce-a', 'announce-b', 'offer-a']])
})
