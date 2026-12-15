/**
 * 生成或更新本机 HTTPS 证书。
 *
 * - 本地 CA（ca.pem / ca-key.pem）长期保留，只需信任一次；
 * - 服务器证书（cert.pem / key.pem）由本地 CA 签发，SAN 自动覆盖本机所有 IPv4、
 *   localhost、127.0.0.1、主机名与 PUBLIC_HOST；
 * - 校园网等环境每次启动 IP 变化时，服务会自动用同一 CA 重签服务器证书，
 *   通常不需要手动执行本脚本。
 *
 * 使用方式：
 *   npm run cert                 强制重签服务器证书（保留本地 CA）
 *   npm run cert -- --reset-ca   重置本地 CA（所有设备需重新信任 ca.pem）
 */
import { existsSync } from 'node:fs'
import {
  CERT_PATHS,
  certTargets,
  ensureTlsMaterial,
  localIPv4,
} from '../packages/server/src/tls.ts'

const resetCa = process.argv.includes('--reset-ca')
const result = await ensureTlsMaterial({ force: true, resetCa })

if (!result.writable) {
  console.error('\n❌ 证书写入失败:', result.error ?? '未知错误')
  process.exit(1)
}

const targets = certTargets()
console.log('\n✅ 证书已更新')
console.log('  CA  :', CERT_PATHS.CA_CERT_PATH)
console.log('  cert:', CERT_PATHS.CERT_PATH)
console.log('  key :', CERT_PATHS.KEY_PATH)
console.log('  地址:', [...targets.dns, ...targets.ips].join(', '))
if (!result.coverage.ok) {
  console.warn('⚠️ 证书仍缺少以下地址:', result.coverage.missing.join(', '))
}
if (localIPv4().length === 0 && targets.ips.length <= 1) {
  console.log('\n提示：未检测到局域网 IPv4。若部署在云服务器，请显式指定公网地址：')
  console.log('  PUBLIC_HOST=<公网IP或域名> npm run cert')
}

if (result.caCreated) {
  console.log(`\n本地 CA 已${resetCa ? '重置' : '创建'}。${resetCa ? '所有设备都需要重新导入信任' : '首次使用请导入信任'}：`)
} else {
  console.log('\n本地 CA 未变化；已信任过 ca.pem 的设备无需重新导入。')
  console.log('换 IP 后启动服务会自动重签服务器证书，无需再次运行本命令。')
}

console.log('\n把本地 CA 导入系统信任库（只需一次）：')
console.log('  Windows（当前用户，无需管理员）:')
console.log(`    certutil -user -addstore Root "${CERT_PATHS.CA_CERT_PATH}"`)
console.log('  macOS:')
console.log(`    sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${CERT_PATHS.CA_CERT_PATH}"`)
console.log('\n只信任 ca.pem，不要外发 ca-key.pem / key.pem。')
