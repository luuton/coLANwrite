/**
 * 生成本机自签名证书，SAN 自动覆盖本机所有 IPv4。
 *
 * 使用方式：
 *   npm run cert
 * 然后按打印出的指引把证书导入系统信任库（Windows/macOS 命令见提示）。
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { localIPv4, publicHosts, isIPv4, CERT_DIR } from '../packages/server/src/tls.ts'

interface SelfSigned {
  private: string
  cert: string
}

async function generate(): Promise<SelfSigned> {
  // selfsigned 为可选依赖：未安装时给出清晰提示，而不是让脚本崩溃
  try {
    const mod = await import('selfsigned')
    const selfsigned = (mod as any).default ?? mod
    return selfsigned.generate([{ name: 'commonName', value: 'colanwrite.local' }], {
      days: 365,
      keySize: 2048,
      algorithm: 'sha256',
      extensions: [
        {
          name: 'subjectAltName',
          // type 7 = IP, type 2 = DNS
          altNames: [
            { type: 2, value: 'localhost' },
            // 网卡上的 IPv4
            ...localIPv4().map((ip) => ({ type: 7, ip })),
            // 显式指定的公网地址：云服务器必填，否则 NAT 后的公网 IP 不在 SAN 里
            ...publicHosts().map((h) =>
              isIPv4(h) ? { type: 7, ip: h } : { type: 2, value: h }
            ),
          ],
        },
      ],
    })
  } catch (e) {
    throw new Error(
      '缺少依赖 selfsigned。请先执行: npm install\n原始错误: ' + String(e)
    )
  }
}

const ips = localIPv4()
const hosts = publicHosts()

if (ips.length === 0 && hosts.length === 0) {
  console.error('未检测到任何可用地址。')
  console.error('云服务器请指定公网地址：PUBLIC_HOST=47.96.238.237 npm run cert')
  process.exit(1)
}

if (!existsSync(CERT_DIR)) mkdirSync(CERT_DIR, { recursive: true })

const pems = await generate()
const keyPath = join(CERT_DIR, 'key.pem')
const certPath = join(CERT_DIR, 'cert.pem')
writeFileSync(keyPath, pems.private)
writeFileSync(certPath, pems.cert)

console.log('\n✅ 证书已生成')
console.log('   key :', keyPath)
console.log('   cert:', certPath)
console.log('   SAN 覆盖的地址:', [...ips, ...hosts].join(', '), '(以及 localhost)')
if (hosts.length === 0) {
  console.log('')
  console.log('   提示：若部署在云服务器，公网 IP 不在网卡上，需显式指定：')
  console.log('     PUBLIC_HOST=<公网IP或域名> npm run cert')
}
console.log('\n下一步：把证书导入系统信任库，否则 Service Worker 无法注册。')
console.log('  Windows（当前用户，无需管理员）:')
console.log(`    certutil -user -addstore Root "${certPath}"`)
console.log('  macOS:')
console.log(`    sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${certPath}"`)
console.log('\n注意：换网络（IP 变化）后需重新生成并重新信任。\n')

// 附带做一次覆盖自检，方便立刻发现遗漏
try {
  const { checkCertCoverage } = await import('../packages/server/src/tls.ts')
  const cov = checkCertCoverage()
  if (!cov.ok) console.warn('⚠️ 证书缺少以下地址的 SAN:', cov.missing.join(', '))
} catch { /* 自检失败不影响主流程 */ }
