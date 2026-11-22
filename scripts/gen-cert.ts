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
import { localIPv4, CERT_DIR } from '../packages/server/src/tls.ts'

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
            ...localIPv4().map((ip) => ({ type: 7, ip })),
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
if (ips.length === 0) {
  console.error('未检测到任何非回环 IPv4 地址，无法生成有意义的证书。')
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
console.log('   SAN 覆盖的地址:', ips.join(', '), '(以及 localhost)')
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
