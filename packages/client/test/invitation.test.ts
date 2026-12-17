import { test } from 'node:test'
import assert from 'node:assert/strict'
import { invitationUrl } from '../src/ui/invitation.ts'

test('邀请使用可访问的地址，保留模式和服务端端口，过滤输入网址中的无关信息', () => {
  const page = 'https://localhost:8443/r/XYZ789?room=XYZ789&password=omit&token=omit#fragment'
  const result = new URL(invitationUrl(page, 'https://127.0.0.1:8443', 'ABC234', 'p2p', '192.0.2.7')!)
  assert.equal(result.origin, 'https://192.0.2.7:8443')
  assert.equal(result.pathname, '/')
  assert.equal(result.hash, '')
  assert.deepEqual(Object.fromEntries(result.searchParams), {
    room: 'ABC234', mode: 'p2p', server: 'https://192.0.2.7:8443',
  })
})

test('独立部署的前端使用自己的地址，邀请明确指定后端', () => {
  const page = 'https://app.example.test/?server=old'
  const server = 'https://api.example.test:9443'
  const result = new URL(invitationUrl(page, server, 'ABC234', 'ws', '')!)
  assert.equal(result.origin, new URL(page).origin)
  assert.equal(result.searchParams.get('server'), server)
  assert.equal(result.searchParams.get('mode'), 'ws')
  const local = new URL(invitationUrl(page, 'https://localhost:8443', 'ABC234', 'ws', '192.0.2.8')!)
  assert.equal(local.origin, result.origin)
  assert.equal(local.searchParams.get('server'), 'https://192.0.2.8:8443')
  const p2p = new URL(invitationUrl(page, server, 'ABC234', 'p2p', '', true)!)
  assert.equal(p2p.searchParams.get('protected'), '1')
})

test('观察者邀请保留模式和口令提示，普通邀请不继承当前页的观察者参数', () => {
  const page = 'https://app.example.test/?observe=1&password=omit'
  const backend = 'https://api.example.test'
  for (const mode of ['ws', 'p2p'] as const) {
    const observer = new URL(invitationUrl(page, backend, 'ABC234', mode, '', true, true)!)
    assert.equal(observer.searchParams.get('observe'), '1')
    assert.equal(observer.searchParams.get('protected'), mode === 'p2p' ? '1' : null)
    assert.equal(observer.searchParams.has('password'), false)
    const normal = new URL(invitationUrl(page, backend, 'ABC234', mode, '', true)!)
    assert.equal(normal.searchParams.has('observe'), false)
  }
})

test('电子表格邀请带 type=sheet，文档邀请清除该参数', () => {
  const page = 'https://app.example.test/?type=sheet'
  const backend = 'https://api.example.test'
  const sheet = new URL(invitationUrl(page, backend, 'ABC234', 'ws', '', false, false, 'sheet')!)
  assert.equal(sheet.searchParams.get('type'), 'sheet')
  const doc = new URL(invitationUrl(page, backend, 'ABC234', 'ws', '', false, false, 'doc')!)
  assert.equal(doc.searchParams.has('type'), false)
  const legacy = new URL(invitationUrl(page, backend, 'ABC234', 'p2p', '')!)
  assert.equal(legacy.searchParams.has('type'), false)
})

test('缺少可分享地址时不生成误导性二维码', () => {
  for (const ip of ['', 'localhost', '127.0.0.1', '0.0.0.0', '255.255.255.255', '192.0.2.999', '192.0.2.5/path']) {
    assert.equal(invitationUrl('https://localhost/', 'https://localhost/', 'ABC234', 'ws', ip), null)
  }
})
