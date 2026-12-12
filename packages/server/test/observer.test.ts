import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import type { onMessageParameters } from '@hocuspocus/provider'
import { buildToken, hashPassword } from '@colanwrite/shared/roomAuth'
import { createCollaboration } from '../src/collab-factory.ts'

// 与服务端使用同一个 CJS 版 Yjs。仅监听回环随机端口，全程使用内存文档。
const require = createRequire(import.meta.url)
const { HocuspocusProvider, MessageType } = require('@hocuspocus/provider') as typeof import('@hocuspocus/provider')
const Y = require('yjs') as typeof import('yjs')

test('WS 观察者可接收修改，服务端拒绝其写入且不影响正常编辑', { timeout: 8000 }, async t => {
  const password = crypto.randomUUID()
  const hash = await hashPassword(password)
  const server = await createCollaboration({ persist: false, passwordOf: () => hash })
  const name = 'ABC234'
  const connect = (readOnly: boolean) => new HocuspocusProvider({
    url: server.instance.webSocketURL, name, document: new Y.Doc(),
    token: buildToken(password, readOnly),
  })
  const editor = connect(false)
  const observer = connect(true)
  t.after(async () => {
    for (const client of [editor, observer]) {
      client.destroy()
      client.document.destroy()
    }
    await server.destroy()
  })
  await Promise.all([editor, observer].map(client =>
    new Promise<void>(resolve => client.on('synced', () => resolve()))
  ))
  assert.equal(editor.authorizedScope, 'read-write')
  assert.equal(observer.authorizedScope, 'readonly')
  const doc = server.instance.hocuspocus.documents.get(name)
  assert.ok(doc)

  // 等待服务端明确拒绝更新，避免使用固定延时做否定断言。
  const rejected = new Promise<void>(resolve => {
    observer.on('message', ({ message }: onMessageParameters) => {
      message.readVarString() // 跳过文档路由键
      if (message.readVarUint() === MessageType.SyncStatus && message.readVarUint() === 0) resolve()
    })
  })
  observer.document.getText('body').insert(0, '观察者本地修改')
  await rejected
  assert.equal(doc.getText('body').toString(), '')
  assert.equal(editor.document.getText('body').toString(), '')

  const visible = new Promise<void>(resolve => observer.document.once('update', () => resolve()))
  editor.document.getText('body').insert(0, '正常编辑')
  await visible
  assert.equal(doc.getText('body').toString(), '正常编辑')
  assert.ok(observer.document.getText('body').toString().includes('正常编辑'))
})
