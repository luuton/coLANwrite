import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectConnection } from '../src/ui/Collect/collectConnection.ts'

const ready = { phase: 'connected', synced: true } as const
const offline = { phase: 'offline', synced: true } as const
const retrying = { phase: 'reconnecting', synced: true } as const

test('收集表等所有已加载分片连接且同步后才显示实时同步', () => {
  const initial = collectConnection([])
  assert.equal(initial.tone, 'warn')
  assert.equal(initial.label, '连接中…')
  const loading = collectConnection([ready, { phase: 'connecting', synced: true }])
  assert.match(loading.label, /^连接中.*1\/2/)
  const syncing = collectConnection([ready, { phase: 'connected', synced: false }])
  assert.equal(syncing.tone, 'warn')
  assert.match(syncing.label, /同步中.*1\/2/)
  assert.equal(syncing.disconnected, false)
  assert.equal(collectConnection([ready, ready]).tone, 'ok')
})

test('主分片正常时其他分片离线和重连仍能检测，不能沿用之前的同步结果', () => {
  const partial = collectConnection([ready, offline, retrying])
  assert.equal(partial.tone, 'warn')
  assert.equal(partial.disconnected, true)
  assert.match(partial.label, /离线.*1\/3/)
  assert.deepEqual(collectConnection([retrying, offline, ready]), partial)
  const recovery = collectConnection([ready, retrying])
  assert.equal(recovery.disconnected, true)
  assert.match(recovery.label, /重连.*1\/2/)
  assert.equal(collectConnection([ready, ready]).disconnected, false)
})

test('任一分片鉴权失败优先提示管理权限，避免误导创建者重复检测网络', () => {
  const denied = collectConnection([ready, offline, { phase: 'auth-failed', synced: false }])
  assert.equal(denied.tone, 'error')
  assert.equal(denied.disconnected, false)
  assert.match(denied.label, /管理权限.*1\/3/)
})
