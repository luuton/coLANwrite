import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import https from 'node:https'
import type { AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'
import { startStack } from '../src/stack.ts'
import { certTargets, ensureTlsMaterial } from '../src/tls.ts'

interface PeerInfo {
  serial: string
  san: string
}

function fetchPeer(port: number, ca: Buffer): Promise<PeerInfo> {
  return new Promise((resolve, reject) => {
    const req = https.get({
      host: '127.0.0.1',
      port,
      path: '/api/health',
      ca,
      agent: new https.Agent({ keepAlive: false, maxCachedSessions: 0 }),
    }, (res) => {
      const peer = (res.socket as TLSSocket).getPeerCertificate()
      const info = {
        serial: String(peer.serialNumber ?? ''),
        san: String(peer.subjectaltname ?? ''),
      }
      res.resume()
      res.on('end', () => resolve(info))
    })
    req.on('error', reject)
  })
}

test('运行期间证书缺失地址时自动重签并热替换 TLS 上下文', { timeout: 15_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'colanwrite-hot-'))
  const subsetDir = mkdtempSync(join(tmpdir(), 'colanwrite-subset-'))
  let stack: Awaited<ReturnType<typeof startStack>> | undefined
  try {
    // 先用完整目标生成 CA + 服务器证书
    await ensureTlsMaterial({ dir })

    // 用同一 CA 生成一张只覆盖 127.0.0.1/localhost 的旧证书，之后写入运行中的目录模拟换 IP
    copyFileSync(join(dir, 'ca.pem'), join(subsetDir, 'ca.pem'))
    copyFileSync(join(dir, 'ca-key.pem'), join(subsetDir, 'ca-key.pem'))
    await ensureTlsMaterial({
      dir: subsetDir,
      force: true,
      targets: { ips: ['127.0.0.1'], dns: ['localhost'] },
    })

    stack = await startStack({
      port: 0,
      staticDir: null,
      collab: false,
      signaling: false,
      tls: true,
      autoCert: true,
      certDir: dir,
      certCheckIntervalMs: 50,
    })
    const address = stack.server.address() as AddressInfo
    const ca = readFileSync(join(dir, 'ca.pem'))
    const before = await fetchPeer(address.port, ca)

    // 写入缺地址的证书与密钥（模拟 DHCP 换 IP 后的旧证书）
    writeFileSync(join(dir, 'key.pem'), readFileSync(join(subsetDir, 'key.pem')))
    writeFileSync(join(dir, 'cert.pem'), readFileSync(join(subsetDir, 'cert.pem')))

    const targets = certTargets()
    const extra = [
      ...targets.dns.filter((dns) => dns !== 'localhost'),
      ...targets.ips.filter((ip) => ip !== '127.0.0.1'),
    ]
    assert.ok(extra.length > 0, '测试环境应至少有一个非 loopback 的证书目标')

    const deadline = Date.now() + 8_000
    let after: PeerInfo | null = null
    while (Date.now() < deadline) {
      const peer = await fetchPeer(address.port, ca).catch(() => null)
      if (peer && peer.serial !== before.serial && extra.every((name) => peer.san.includes(name))) {
        after = peer
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    assert.ok(after, '应当自动重签并让新连接拿到完整 SAN 的证书')
    assert.notEqual(after.serial, before.serial)
  } finally {
    await stack?.close()
    // 等待可能仍在执行的异步检查结束，避免清理目录时竞争
    await new Promise((resolve) => setTimeout(resolve, 100))
    rmSync(dir, { recursive: true, force: true })
    rmSync(subsetDir, { recursive: true, force: true })
  }
})
