import { test } from 'node:test'
import assert from 'node:assert/strict'
import { publicHosts, isIPv4, localIPv4 } from '../src/tls.ts'

/**
 * 云服务器部署的关键：公网 IP 不在网卡上（NAT 映射），
 * localIPv4() 收集不到，导致证书 SAN 缺失用户实际访问的地址。
 * 浏览器会判定证书不匹配并拒绝连接，且错误信息不直观。
 *
 * 因此必须支持通过 PUBLIC_HOST 显式指定。
 */

test('publicHosts 解析单个 IP', () => {
  const old = process.env['PUBLIC_HOST']
  process.env['PUBLIC_HOST'] = '47.96.238.237'
  try {
    assert.deepEqual(publicHosts(), ['47.96.238.237'])
  } finally {
    if (old === undefined) delete process.env['PUBLIC_HOST']
    else process.env['PUBLIC_HOST'] = old
  }
})

test('publicHosts 支持逗号分隔的多个地址', () => {
  const old = process.env['PUBLIC_HOST']
  process.env['PUBLIC_HOST'] = '47.96.238.237, example.com ,'
  try {
    assert.deepEqual(publicHosts(), ['47.96.238.237', 'example.com'])
  } finally {
    if (old === undefined) delete process.env['PUBLIC_HOST']
    else process.env['PUBLIC_HOST'] = old
  }
})

test('publicHosts 未设置时返回空数组', () => {
  const old = process.env['PUBLIC_HOST']
  delete process.env['PUBLIC_HOST']
  try {
    assert.deepEqual(publicHosts(), [])
  } finally {
    if (old !== undefined) process.env['PUBLIC_HOST'] = old
  }
})

test('isIPv4 正确区分 IP 与域名', () => {
  assert.equal(isIPv4('47.96.238.237'), true)
  assert.equal(isIPv4('192.168.1.1'), true)
  assert.equal(isIPv4('example.com'), false)
  assert.equal(isIPv4('colanwrite.local'), false)
  assert.equal(isIPv4('not-an-ip'), false)
})

test('localIPv4 只返回网卡上的地址，不含 NAT 公网 IP', () => {
  const ips = localIPv4()
  // 本机测试环境下应至少有一个非回环地址，或为空（容器环境）
  assert.ok(Array.isArray(ips))
  // 不应包含回环
  assert.ok(!ips.includes('127.0.0.1'))
})
