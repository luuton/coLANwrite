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

test('publicHosts 解析单个 IP', async () => {
  const old = process.env['PUBLIC_HOST']
  process.env['PUBLIC_HOST'] = '203.0.113.10'
  try {
    assert.deepEqual(publicHosts(), ['203.0.113.10'])
  } finally {
    if (old === undefined) delete process.env['PUBLIC_HOST']
    else process.env['PUBLIC_HOST'] = old
  }
})

test('publicHosts 支持逗号分隔的多个地址', async () => {
  const old = process.env['PUBLIC_HOST']
  process.env['PUBLIC_HOST'] = '203.0.113.10, example.com ,'
  try {
    assert.deepEqual(publicHosts(), ['203.0.113.10', 'example.com'])
  } finally {
    if (old === undefined) delete process.env['PUBLIC_HOST']
    else process.env['PUBLIC_HOST'] = old
  }
})

test('publicHosts 未设置时返回空数组', async () => {
  const old = process.env['PUBLIC_HOST']
  delete process.env['PUBLIC_HOST']
  try {
    assert.deepEqual(publicHosts(), [])
  } finally {
    if (old !== undefined) process.env['PUBLIC_HOST'] = old
  }
})

test('isIPv4 正确区分 IP 与域名', async () => {
  assert.equal(isIPv4('203.0.113.10'), true)
  assert.equal(isIPv4('192.168.1.1'), true)
  assert.equal(isIPv4('example.com'), false)
  assert.equal(isIPv4('colanwrite.local'), false)
  assert.equal(isIPv4('not-an-ip'), false)
})

test('localIPv4 只返回网卡上的地址，不含 NAT 公网 IP', async () => {
  const ips = localIPv4()
  // 本机测试环境下应至少有一个非回环地址，或为空（容器环境）
  assert.ok(Array.isArray(ips))
  // 不应包含回环
  assert.ok(!ips.includes('127.0.0.1'))
})

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { X509Certificate } from 'node:crypto'
import forge from 'node-forge'
import { certTargets, ensureTlsMaterial, localIPv4Entries } from '../src/tls.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'colanwrite-tls-'))
}

test('certTargets 总是包含 localhost 与 127.0.0.1', async () => {
  const targets = certTargets()
  assert.ok(targets.dns.includes('localhost'))
  assert.ok(targets.ips.includes('127.0.0.1'))
})

test('ensureTlsMaterial 首次运行创建本地 CA 并签发服务器证书', async () => {
  const dir = tempDir()
  try {
    const targets = {
      ips: ['127.0.0.1', '192.0.2.10', '198.51.100.7'],
      dns: ['localhost', 'test-host.local'],
    }
    const first = await ensureTlsMaterial({ dir, targets })
    assert.equal(first.writable, true)
    assert.equal(first.caCreated, true)
    assert.equal(first.leafCreated, true)
    assert.equal(first.reason, 'missing')
    assert.equal(first.coverage.ok, true)

    const ca = new X509Certificate(readFileSync(join(dir, 'ca.pem')))
    const leaf = new X509Certificate(readFileSync(join(dir, 'cert.pem')))
    assert.equal(ca.ca, true)
    assert.equal(leaf.checkIssued(ca), true)
    assert.equal(leaf.verify(ca.publicKey), true)
    assert.ok(leaf.checkIP('192.0.2.10'))
    assert.ok(leaf.checkIP('127.0.0.1'))
    assert.ok(leaf.checkHost('test-host.local'))

    // 网络没变时再次检查不应重写证书，避免无意义刷新
    const second = await ensureTlsMaterial({ dir, targets })
    assert.equal(second.changed, false)
    assert.equal(second.caCreated, false)
    assert.equal(second.leafCreated, false)
    assert.equal(second.reason, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureTlsMaterial 在 IP 变化后用同一本地 CA 自动重签', async () => {
  const dir = tempDir()
  try {
    const targetsA = { ips: ['127.0.0.1', '192.0.2.10'], dns: ['localhost'] }
    const targetsB = { ips: ['127.0.0.1', '192.0.2.11'], dns: ['localhost'] }
    const first = await ensureTlsMaterial({ dir, targets: targetsA })
    const caBefore = readFileSync(join(dir, 'ca.pem'), 'utf8')
    const leafBefore = readFileSync(join(dir, 'cert.pem'), 'utf8')

    const second = await ensureTlsMaterial({ dir, targets: targetsB })
    const caAfter = readFileSync(join(dir, 'ca.pem'), 'utf8')
    const leafAfter = readFileSync(join(dir, 'cert.pem'), 'utf8')

    assert.equal(first.caCreated, true)
    assert.equal(second.caCreated, false)
    assert.equal(second.leafCreated, true)
    assert.equal(second.reason, 'san')
    assert.equal(second.coverage.ok, true)
    // CA 保持不变，客户端不需要重新信任
    assert.equal(caAfter, caBefore)
    assert.notEqual(leafAfter, leafBefore)

    const ca = new X509Certificate(caAfter)
    const leaf = new X509Certificate(leafAfter)
    assert.equal(leaf.checkIssued(ca), true)
    assert.equal(leaf.verify(ca.publicKey), true)
    assert.ok(leaf.checkIP('192.0.2.11'))
    assert.equal(leaf.checkIP('192.0.2.10'), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureTlsMaterial 在证书临近过期时用同一 CA 续签', async () => {
  const dir = tempDir()
  try {
    const targets = { ips: ['127.0.0.1', '192.0.2.10'], dns: ['localhost'] }
    await ensureTlsMaterial({ dir, targets })
    const caBefore = readFileSync(join(dir, 'ca.pem'), 'utf8')
    const later = new Date(Date.now() + 340 * 24 * 60 * 60 * 1000)
    const renewed = await ensureTlsMaterial({ dir, targets, now: later })
    assert.equal(renewed.caCreated, false)
    assert.equal(renewed.leafCreated, true)
    assert.equal(renewed.reason, 'expiry')
    assert.equal(readFileSync(join(dir, 'ca.pem'), 'utf8'), caBefore)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureTlsMaterial 把旧版自签名证书迁移到本地 CA', async () => {
  const dir = tempDir()
  try {
    // 模拟旧版本 npm run cert 生成的自签名 cert.pem（issuer == subject）
    const keys = forge.pki.rsa.generateKeyPair(2048)
    const old = forge.pki.createCertificate()
    old.publicKey = keys.publicKey
    old.serialNumber = '01'
    old.validity.notBefore = new Date(Date.now() - 60_000)
    old.validity.notAfter = new Date(Date.now() + 86_400_000)
    const attrs = [{ name: 'commonName', value: 'colanwrite.local' }]
    old.setSubject(attrs)
    old.setIssuer(attrs)
    old.setExtensions([{
      name: 'subjectAltName',
      altNames: [
        { type: 2, value: 'localhost' },
        { type: 7, ip: '127.0.0.1' },
        { type: 7, ip: '192.0.2.10' },
      ],
    }])
    old.sign(keys.privateKey, forge.md.sha256.create())
    writeFileSync(join(dir, 'cert.pem'), forge.pki.certificateToPem(old))
    writeFileSync(join(dir, 'key.pem'), forge.pki.privateKeyToPem(keys.privateKey))

    const targets = { ips: ['127.0.0.1', '192.0.2.10'], dns: ['localhost'] }
    const result = await ensureTlsMaterial({ dir, targets })
    assert.equal(result.caCreated, true)
    assert.equal(result.leafCreated, true)
    assert.equal(result.reason, 'migrated')
    assert.ok(forge.pki.certificateFromPem(readFileSync(join(dir, 'ca.pem'), 'utf8')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('localIPv4Entries 为每个地址附带网卡名称且与 localIPv4 顺序一致', async () => {
  const entries = localIPv4Entries()
  assert.deepEqual(entries.map((entry) => entry.address), localIPv4())
  assert.equal(new Set(entries.map((entry) => entry.address)).size, entries.length)
  for (const entry of entries) {
    assert.equal(typeof entry.name, 'string')
    assert.ok(entry.name.length > 0)
    assert.equal(entry.address.startsWith('127.'), false)
  }
})

function makeExternalCert(dir: string): void {
  const caKeys = forge.pki.rsa.generateKeyPair(2048)
  const ca = forge.pki.createCertificate()
  ca.publicKey = caKeys.publicKey
  ca.serialNumber = '02'
  ca.validity.notBefore = new Date(Date.now() - 60_000)
  ca.validity.notAfter = new Date(Date.now() + 86_400_000)
  const caAttrs = [{ name: 'commonName', value: 'Test External CA' }]
  ca.setSubject(caAttrs)
  ca.setIssuer(caAttrs)
  ca.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, critical: true },
  ])
  ca.sign(caKeys.privateKey, forge.md.sha256.create())

  const leafKeys = forge.pki.rsa.generateKeyPair(2048)
  const leaf = forge.pki.createCertificate()
  leaf.publicKey = leafKeys.publicKey
  leaf.serialNumber = '03'
  leaf.validity.notBefore = new Date(Date.now() - 60_000)
  leaf.validity.notAfter = new Date(Date.now() + 86_400_000)
  leaf.setSubject([{ name: 'commonName', value: 'external.example.test' }])
  leaf.setIssuer(ca.subject.attributes)
  leaf.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    {
      name: 'subjectAltName',
      altNames: [
        { type: 2, value: 'localhost' },
        { type: 7, ip: '127.0.0.1' },
      ],
    },
  ])
  leaf.sign(caKeys.privateKey, forge.md.sha256.create())
  writeFileSync(join(dir, 'cert.pem'), forge.pki.certificateToPem(leaf))
  writeFileSync(join(dir, 'key.pem'), forge.pki.privateKeyToPem(leafKeys.privateKey))
}

test('ensureTlsMaterial 不覆盖外部证书（如挂载的 Let\'s Encrypt）', async () => {
  const dir = tempDir()
  try {
    makeExternalCert(dir)
    const beforeCert = readFileSync(join(dir, 'cert.pem'), 'utf8')
    const beforeKey = readFileSync(join(dir, 'key.pem'), 'utf8')
    const targets = { ips: ['127.0.0.1', '192.0.2.99'], dns: ['localhost'] }
    const result = await ensureTlsMaterial({ dir, targets })
    assert.equal(result.writable, true)
    assert.equal(result.changed, false)
    assert.equal(result.caCreated, false)
    assert.equal(result.leafCreated, false)
    assert.equal(existsSync(join(dir, 'ca.pem')), false)
    assert.equal(readFileSync(join(dir, 'cert.pem'), 'utf8'), beforeCert)
    assert.equal(readFileSync(join(dir, 'key.pem'), 'utf8'), beforeKey)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureTlsMaterial 在证书目录不可写时返回 writable=false', async () => {
  const base = tempDir()
  try {
    const fileAsDir = join(base, 'not-a-dir')
    writeFileSync(fileAsDir, 'x')
    const result = await ensureTlsMaterial({
      dir: fileAsDir,
      targets: { ips: ['127.0.0.1'], dns: ['localhost'] },
    })
    assert.equal(result.writable, false)
    assert.equal(result.changed, false)
    assert.ok(result.error)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('localIPv4Entries 按网卡类型排序、去重并附带网卡名', () => {
  const info = (address: string, internal = false) => ({
    address,
    netmask: '255.255.255.0',
    family: 'IPv4' as const,
    mac: '00:00:00:00:00:00',
    internal,
    cidr: `${address}/24`,
  })
  const entries = localIPv4Entries({
    'Tailscale': [info('169.254.83.107')],
    '以太网': [info('192.168.1.104'), info('127.0.0.1', true)],
    'Radmin VPN': [info('26.206.10.160')],
    'WLAN': [info('192.168.1.104'), info('10.0.0.8')],
  })
  assert.deepEqual(
    entries.map((entry) => [entry.name, entry.address]),
    [
      ['以太网', '192.168.1.104'],
      ['WLAN', '10.0.0.8'],
      ['Radmin VPN', '26.206.10.160'],
      ['Tailscale', '169.254.83.107'],
    ]
  )
})

test('isLocalCaTrusted 对不存在的 CA 返回 null（未知状态不误报）', async () => {
  const { isLocalCaTrusted } = await import('../../../scripts/startup-guard.ts')
  const dir = tempDir()
  try {
    assert.equal(isLocalCaTrusted(join(dir, 'missing-ca.pem')), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
