/**
 * 方案 A：P2P 小规模。
 * 只启动 信令服务 + 静态页，不启动协同服务。
 * 服务器只做"介绍人"，可随时退场，已建立的连接继续工作。
 *
 *   npm run dev:p2p
 *   PORT=8443 npm run dev:p2p
 */
import { startStack } from '../packages/server/src/stack.ts'
import { checkCertCoverage, localIPv4 } from '../packages/server/src/tls.ts'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const PORT = Number(process.env['PORT'] ?? 8443)
const DIST = join(ROOT, 'packages', 'client', 'dist')

const staticDir = existsSync(DIST) ? DIST : null
if (!staticDir) {
  console.warn('[p2p] 未找到前端构建产物，将只提供 API 与信令。')
  console.warn('      先执行: npm run build')
}

const cov = checkCertCoverage()
if (!cov.ok) {
  console.warn('⚠️ [p2p] 证书 SAN 未覆盖本机地址:', cov.missing.join(', '))
  console.warn('        证书缺失或 IP 变化时请重新执行: npm run cert')
}

const stack = await startStack({
  port: PORT,
  staticDir,
  collab: false,      // 关键：不启动协同服务
  signaling: true,    // P2P 必需
  tls: true,
})

console.log('\n=== 方案 A：P2P 小规模 ===')
console.log('服务器只做信令介绍，数据在浏览器之间直连。\n')
for (const url of stack.urls) console.log('  页面:', url)
for (const ip of localIPv4()) {
  console.log(`  信令: wss://${ip}:${PORT}/signaling`)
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
