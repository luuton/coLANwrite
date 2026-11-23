/**
 * 方案 B：单机服务端大规模。
 * 单端口同时承载：静态页 + /collab 协同 + /signaling 信令 + /api 房间接口
 *
 *   npm run dev:full
 *   PORT=8443 npm run dev:full
 *
 * 实测容量（2000 行文档）：500 并发连接全部同步，服务端 RSS 约 437MB。
 */
import { startStack } from '../packages/server/src/stack.ts'
import { checkCertCoverage, localIPv4 } from '../packages/server/src/tls.ts'
import { startDiscovery } from '../packages/server/src/discovery.ts'
import { registry } from '../packages/server/src/room.ts'
import { existsSync } from 'node:fs'
import { DIST, guardOrExit } from './startup-guard.ts'

const PORT = Number(process.env['PORT'] ?? 8443)

// 先做环境自检：端口占用、证书缺失、未构建，都给出可操作提示
await guardOrExit({ port: PORT, needCert: true, needBuild: true, label: 'full' })

const staticDir = existsSync(DIST) ? DIST : null

const cov = checkCertCoverage()
if (!cov.ok) {
  console.warn('⚠️ 证书 SAN 未覆盖本机地址:', cov.missing.join(', '))
  console.warn('   换过网络后请重新执行: npm run cert')
}

const stack = await startStack({
  port: PORT,
  staticDir,
  collab: true,
  signaling: true,   // 方案 B 也保留信令，便于现场切到 P2P 演示
  tls: true,
})

// 局域网自动通告（区别于"浏览器自动发现"，后者不可行）
const discovery = startDiscovery({
  servicePort: PORT,
  getRooms: () => registry.list().map((r) => ({ code: r.code, title: r.title, users: r.users })),
})
const discoveryOk = await discovery.start()

console.log('\n=== 方案 B：单机服务端大规模 ===')
console.log('页面、协同、信令、API 共用一个端口。\n')
for (const url of stack.urls) console.log('  入口:', url)
for (const ip of localIPv4()) {
  console.log(`  协同: wss://${ip}:${PORT}/collab`)
  console.log(`  信令: wss://${ip}:${PORT}/signaling`)
  console.log(`  接口: https://${ip}:${PORT}/api/rooms`)
}
console.log(`\n  局域网通告: ${discoveryOk ? '已开启（UDP 41234）' : '未开启（不影响主流程）'}`)
console.log('\n提示：')
console.log('  · 演示前把证书导入系统信任库，否则 PWA 与光标功能不完整')
console.log('  · 服务端重启后客户端不会自动重连，需调用 provider.reconnect()')
console.log('')

const shutdown = async (): Promise<void> => {
  console.log('\n正在关闭...')
  discovery.stop()
  await stack.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
