/**
 * 方案 A：P2P 小规模。
 * 只启动 信令服务 + 静态页，不启动协同服务。
 * 服务器只做"介绍人"，可随时退场，已建立的连接继续工作。
 *
 *   npm run dev:p2p
 *   npm run dev:signal        # 只提供 /signaling，不提供页面与 API
 *   PORT=8443 npm run dev:p2p
 */
import { startStack } from '../packages/server/src/stack.ts'
import { ensureTlsMaterial, checkCertCoverage, localIPv4Entries } from '../packages/server/src/tls.ts'
import { existsSync } from 'node:fs'
import { DIST, guardOrExit, reportCertPreparation } from './startup-guard.ts'
import { logger } from '../packages/server/src/logger.ts'

const PORT = Number(process.env['PORT'] ?? 8443)
const ARGV = process.argv.slice(2)
// 仅信令：不提供静态页、房间 API 与协同服务，只保留 /signaling
const signalingOnly = ARGV.includes('--signaling-only') || ARGV.includes('--no-static')

// 校园网等多网卡/DHCP 环境：启动时自动适配当前 IP，必要时用同一本地 CA 重签服务器证书。
const autoCert = process.env['COLANWRITE_AUTO_CERT'] !== '0'
if (autoCert) reportCertPreparation(await ensureTlsMaterial())

// 先做环境自检：端口占用、证书缺失、未构建，都给出可操作提示
await guardOrExit({ port: PORT, needCert: true, needBuild: !signalingOnly, label: signalingOnly ? 'signal' : 'p2p' })

const staticDir = signalingOnly ? null : (existsSync(DIST) ? DIST : null)

const cov = checkCertCoverage()
if (!cov.ok) {
  console.warn('⚠️ 证书未覆盖本机地址:', cov.missing.join(', '))
  console.warn('   请确认证书目录可写，或手动执行: npm run cert')
}

const stack = await startStack({
  port: PORT,
  staticDir,
  collab: false,      // 关键：不启动协同服务
  signaling: true,    // P2P 必需
  api: !signalingOnly,
  tls: true,
  autoCert,
})

console.log(signalingOnly
  ? '\n=== 方案 A：仅 P2P 信令 ==='
  : '\n=== 方案 A：P2P 小规模 ===')
console.log(signalingOnly
  ? '只提供 /signaling 握手；没有页面、房间 API 与协同服务。\n'
  : '服务器只做信令介绍，数据在浏览器之间直连。\n')
const lan = localIPv4Entries()
const lanName = new Map(lan.map((entry) => [entry.address, entry.name]))
const nameOfUrl = (url: string): string => `[${lanName.get(new URL(url).hostname) ?? '未知网卡'}]`
if (!signalingOnly) for (const url of stack.urls) console.log('  页面:', nameOfUrl(url), url)
for (const { address: ip, name } of lan) {
  console.log(`  信令: [${name}] wss://${ip}:${PORT}/signaling`)
}
console.log('\n提示：')
console.log('  · 协同发生在浏览器之间，服务器可以随时关闭')
console.log('  · 退场演示必须等到界面显示"已同步"再关服务')
console.log('  · 测试 P2P 请用两个独立浏览器进程，不要用同一浏览器的两个标签页')
console.log('')

const shutdown = async (): Promise<void> => {
  console.log('\n正在关闭...')
  await stack.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

const fatal = logger.child('process')
process.on('uncaughtException', (error) => {
  fatal.error('uncaught-exception', { error })
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  fatal.error('unhandled-rejection', {
    error: reason instanceof Error ? reason : String(reason),
  })
  process.exit(1)
})
