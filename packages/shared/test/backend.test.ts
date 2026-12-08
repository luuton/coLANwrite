import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeBackendOrigin,
  isBackendAllowedForPage,
  toWsOrigin,
  resolveBackend,
  rememberBackend,
  forgetBackend,
} from '../src/backend.ts'

test('normalizeBackendOrigin 自动补协议并规范 origin', () => {
  // 裸主机名按当前环境推断协议：Node 测试环境非 HTTPS，故补 http。
  // 浏览器里若页面是 HTTPS，会自动补成 https（见下方混合内容用例）。
  assert.equal(normalizeBackendOrigin('192.168.1.104:8443'), 'http://192.168.1.104:8443')
  // HTTPS 场景下补 https
  assert.equal(normalizeBackendOrigin('192.168.1.104:8443', true), 'https://192.168.1.104:8443')
  assert.equal(normalizeBackendOrigin('https://example.com/'), 'https://example.com')
  assert.equal(normalizeBackendOrigin('http://127.0.0.1:8080/api/'), 'http://127.0.0.1:8080')
  // 去掉查询与 hash
  assert.equal(normalizeBackendOrigin('https://a.com/x?y=1#z'), 'https://a.com')
})

test('normalizeBackendOrigin 拒绝非法输入', () => {
  assert.equal(normalizeBackendOrigin(''), null)
  assert.equal(normalizeBackendOrigin('   '), null)
  assert.equal(normalizeBackendOrigin('ftp://a.com'), null)
  assert.equal(normalizeBackendOrigin('javascript:alert(1)'), null)
})

test('toWsOrigin 正确转换协议', () => {
  assert.equal(toWsOrigin('https://a.com'), 'wss://a.com')
  assert.equal(toWsOrigin('http://a.com'), 'ws://a.com')
  assert.equal(toWsOrigin('https://a.com:8443'), 'wss://a.com:8443')
})

test('HTTPS 页面禁止 http 后端（混合内容）', () => {
  assert.equal(isBackendAllowedForPage('https://a.com', true), true)
  assert.equal(isBackendAllowedForPage('http://a.com', true), false)
  // 非安全上下文不受限
  assert.equal(isBackendAllowedForPage('http://a.com', false), true)
})

test('同源部署：无参数时用页面 origin', () => {
  const r = resolveBackend({
    pageUrl: 'https://192.168.1.104:8443/?mode=ws&room=ABC234',
    readStored: () => null,
  })
  assert.ok(r)
  assert.equal(r.origin, 'https://192.168.1.104:8443')
  assert.equal(r.wsOrigin, 'wss://192.168.1.104:8443')
  assert.equal(r.source, 'same-origin')
})

test('静态站 + 本地服务端：?server= 优先', () => {
  const r = resolveBackend({
    pageUrl: 'https://colanwrite.pages.dev/?server=192.168.1.104:8443&mode=p2p',
    readStored: () => null,
  })
  assert.ok(r)
  assert.equal(r.origin, 'https://192.168.1.104:8443')
  assert.equal(r.wsOrigin, 'wss://192.168.1.104:8443')
  assert.equal(r.source, 'query')
})

test('本地存储作为第二优先级', () => {
  const r = resolveBackend({
    pageUrl: 'https://colanwrite.pages.dev/',
    readStored: () => 'https://10.0.0.5:8443',
  })
  assert.ok(r)
  assert.equal(r.origin, 'https://10.0.0.5:8443')
  assert.equal(r.source, 'stored')
})

test('参数优先于本地存储', () => {
  const r = resolveBackend({
    pageUrl: 'https://x.dev/?server=https://a.com',
    readStored: () => 'https://b.com',
  })
  assert.equal(r?.origin, 'https://a.com')
})

test('HTTPS 页面下，http 后端被跳过并回退到同源', () => {
  const r = resolveBackend({
    pageUrl: 'https://x.dev/?server=http://192.168.1.104:8443',
    readStored: () => null,
  })
  assert.ok(r)
  assert.equal(r.origin, 'https://x.dev', '应回退到同源，而不是用被禁的 http')
  assert.equal(r.source, 'same-origin')
})

test('http 页面允许 http 后端（局域网直连）', () => {
  const r = resolveBackend({
    pageUrl: 'http://192.168.1.104:8443/?server=http://10.0.0.5:8443',
    readStored: () => null,
  })
  assert.equal(r?.origin, 'http://10.0.0.5:8443')
})

test('参数非法时回退', () => {
  const r = resolveBackend({
    pageUrl: 'https://x.dev/?server=not a url',
    readStored: () => null,
  })
  assert.equal(r?.origin, 'https://x.dev')
  assert.equal(r?.source, 'same-origin')
})

test('rememberBackend 写入规范化后的地址', () => {
  let stored: string | null = null
  const ok = rememberBackend('https://192.168.1.104:8443', (v) => { stored = v })
  assert.equal(ok, true)
  assert.equal(stored, 'https://192.168.1.104:8443')

  const bad = rememberBackend('ftp://x', (v) => { stored = v })
  assert.equal(bad, false)
})

test('rememberBackend 与 resolveBackend 配合形成持久化闭环', () => {
  let stored: string | null = null
  rememberBackend('https://10.1.2.3:8443', (v) => { stored = v })
  const r = resolveBackend({
    pageUrl: 'https://pages.dev/',
    readStored: () => stored,
  })
  assert.equal(r?.origin, 'https://10.1.2.3:8443')
  assert.equal(r?.source, 'stored')
})

test('forgetBackend 在无 localStorage 环境下不抛错', () => {
  assert.doesNotThrow(() => forgetBackend())
})

test('拒绝畸形主机名（new URL 会放过）', () => {
  // 回归：曾接受 'bad!!' 并返回 https://bad!!，
  // 用户看到「保存成功」但连不上，很难定位
  assert.equal(normalizeBackendOrigin('bad!!', true), null)
  assert.equal(normalizeBackendOrigin('不是地址!!', true), null)
  assert.equal(normalizeBackendOrigin('-bad.com', true), null)
  assert.equal(normalizeBackendOrigin('a..b', true), null)
})

test('host:port 不被误判为协议', () => {
  // 回归：'localhost:8443' 曾因匹配 xxx: 被当成协议，
  // URL 解析后 host 为空而被拒绝
  assert.equal(normalizeBackendOrigin('localhost:8443', true), 'https://localhost:8443')
  assert.equal(normalizeBackendOrigin('localhost', true), 'https://localhost')
  // 真正的协议仍应被识别并拒绝非 http(s)
  assert.equal(normalizeBackendOrigin('ftp://a.com', true), null)
  assert.equal(normalizeBackendOrigin('mailto:x@y.z', true), null)
})

test('单标签主机名合法', () => {
  assert.equal(normalizeBackendOrigin('myhost', true), 'https://myhost')
  assert.notEqual(normalizeBackendOrigin('a.b', true), null)
})
