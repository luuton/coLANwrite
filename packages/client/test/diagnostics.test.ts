import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyCandidate, summarizeCandidates } from '../src/diagnostics.ts'

const HOST = 'candidate:842163049 1 udp 1677729535 192.168.1.5 54321 typ host generation 0 ufrag A1 network-id 1'
const MDNS = 'candidate:1 1 udp 1677729535 3f9a2b7c-1234.local 50000 typ host generation 0'
const SRFLX = 'candidate:2 1 udp 1677729535 203.0.113.9 62000 typ srflx raddr 192.168.1.5 rport 54321'
const RELAY = 'candidate:3 1 udp 1677729535 198.51.100.2 49152 typ relay raddr 0.0.0.0 rport 0'

test('classifyCandidate 识别 host / srflx / relay', () => {
  assert.equal(classifyCandidate(HOST).kind, 'host')
  assert.equal(classifyCandidate(HOST).address, '192.168.1.5')
  assert.equal(classifyCandidate(HOST).mdns, false)
  assert.equal(classifyCandidate(SRFLX).kind, 'srflx')
  assert.equal(classifyCandidate(RELAY).kind, 'relay')
})

test('classifyCandidate 识别 mDNS 混淆地址', () => {
  const info = classifyCandidate(MDNS)
  assert.equal(info.kind, 'host')
  assert.equal(info.mdns, true)
})

test('classifyCandidate 丢弃 0.0.0.0 与未知类型', () => {
  const zero = classifyCandidate('candidate:1 1 udp 1 0.0.0.0 9000 typ host')
  assert.equal(zero.address, null)
  assert.equal(classifyCandidate('garbage').kind, 'other')
})

test('summarizeCandidates 汇总数量与可用局域网地址', () => {
  const summary = summarizeCandidates([HOST, MDNS, SRFLX, RELAY].map(classifyCandidate))
  assert.equal(summary.total, 4)
  assert.equal(summary.host, 2)
  assert.equal(summary.srflx, 1)
  assert.equal(summary.relay, 1)
  assert.equal(summary.mdns, 1)
  assert.deepEqual(summary.lan, ['192.168.1.5'])
})

test('summarizeCandidates 全部是 mDNS 时没有可用地址', () => {
  const summary = summarizeCandidates([MDNS].map(classifyCandidate))
  assert.deepEqual(summary.lan, [])
  assert.equal(summary.mdns, 1)
})
