import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CollabStatus, PeerInfo } from '@colanwrite/shared'
import { createStatusListener } from '../src/collab/statusListener.ts'

const peer: PeerInfo = { clientId: 4, name: '小林', color: '#123456', readOnly: false }
const ready: CollabStatus = { phase: 'connected', synced: true, access: 'read-write', peers: [peer] }

test('只移动光标时忽略重复的工作区快照，手动重连更换 awareness 时重新通知', () => {
  const source = { awareness: {} }
  const received: CollabStatus[] = []
  const notify = createStatusListener(source, status => received.push(status))
  notify(ready)
  for (let i = 0; i < 100; i++) notify({ ...ready, peers: [{ ...peer }] })
  assert.equal(received.length, 1)
  source.awareness = {}
  notify({ ...ready })
  notify({ ...ready })
  assert.equal(received.length, 2)
})

test('连接、同步、权限或成员任一字段变化时立即通知，恢复旧状态也不会丢失', () => {
  const received: CollabStatus[] = []
  const notify = createStatusListener({ awareness: {} }, status => received.push(status))
  const changes: Partial<CollabStatus>[] = [
    { phase: 'reconnecting' }, { phase: 'auth-failed' }, { synced: false }, { access: 'readonly' },
    { peers: [] }, { peers: [peer, { ...peer, clientId: 5 }] },
    { peers: [{ ...peer, clientId: 7 }] }, { peers: [{ ...peer, name: '阿明' }] },
    { peers: [{ ...peer, color: '#334455' }] }, { peers: [{ ...peer, readOnly: true }] },
  ]
  notify(ready)
  for (const change of changes) {
    const next = { ...ready, ...change }
    notify(next)
    notify(ready)
  }
  assert.deepEqual(received, [ready, ...changes.flatMap(change => [{ ...ready, ...change }, ready])])
})
