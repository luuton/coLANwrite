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
import { ensureTlsMaterial, checkCertCoverage, localIPv4Entries } from '../packages/server/src/tls.ts'
import { startDiscovery } from '../packages/server/src/discovery.ts'
import { registry } from '../packages/server/src/room.ts'
import { DATA_DIR } from '../packages/server/src/data-dir.ts'
import { join } from 'node:path'
import { renderUnicodeCompact } from 'uqr'
import { existsSync } from 'node:fs'
import { DIST, guardOrExit, reportCertPreparation } from './startup-guard.ts'
import { logger } from '../packages/server/src/logger.ts'
import { parseAdminTokenArg } from '../packages/server/src/cli.ts'

const PORT = Number(process.env['PORT'] ?? 8443)

const ARGV = process.argv.slice(2)
// 只提供后端：仍承载 /api + /collab + /signaling，但不提供静态页面
const backendOnly = ARGV.includes('--no-static') || ARGV.includes('--backend')

// 启动参数优先于环境变量；显式给出但不合法时直接退出，避免静默退回随机令牌
const adminArg = parseAdminTokenArg(ARGV)
if (adminArg.error) {
  console.error('[admin-token] ' + adminArg.error)
  process.exit(1)
}
if (adminArg.value !== undefined) process.env['ADMIN_TOKEN'] = adminArg.value

// 校园网等多网卡/DHCP 环境：启动时自动适配当前 IP，必要时用同一本地 CA 重签服务器证书。
const autoCert = process.env['COLANWRITE_AUTO_CERT'] !== '0'
if (autoCert) reportCertPreparation(await ensureTlsMaterial())

// 先做环境自检：端口占用、证书缺失、未构建，都给出可操作提示
await guardOrExit({ port: PORT, needCert: true, needBuild: !backendOnly, label: backendOnly ? 'backend' : 'full' })

const staticDir = backendOnly ? null : (existsSync(DIST) ? DIST : null)

const cov = checkCertCoverage()
if (!cov.ok) {
  console.warn('⚠️ 证书未覆盖本机地址:', cov.missing.join(', '))
  console.warn('   请确认证书目录可写，或手动执行: npm run cert')
}

// 先恢复房间元数据，避免在鉴权信息就绪前接受连接。
const { restored, orphanedDocuments } = registry.enablePersistence(join(DATA_DIR, 'rooms.json'))
if (restored) console.log(`已恢复 ${restored} 个房间的登记信息。`)
if (orphanedDocuments) console.warn(`保留了 ${orphanedDocuments} 份没有房间登记的历史文档，未自动开放访问。`)

const stack = await startStack({
  port: PORT,
  staticDir,
  collab: true,
  signaling: true,   // 方案 B 也保留信令，便于现场切到 P2P 演示
  tls: true,
  autoCert,
})

// 局域网自动通告（区别于"浏览器自动发现"，后者不可行）
const discovery = startDiscovery({
  servicePort: PORT,
  getRooms: () => registry.list().map((r) => ({ code: r.code, title: r.title, users: r.users })),
})
const discoveryOk = process.env['COLANWRITE_DISCOVERY'] !== '0' && await discovery.start()

console.log(backendOnly
  ? '\n=== 方案 B：后端模式（不含静态页） ==='
  : '\n=== 方案 B：单机服务端大规模 ===')
console.log(backendOnly
  ? '只提供 API、协同与信令；页面需由静态站或其他进程提供。\n'
  : '页面、协同、信令、API 共用一个端口。\n')
const lan = localIPv4Entries()
const lanName = new Map(lan.map((entry) => [entry.address, entry.name]))
const nameOfUrl = (url: string): string => `[${lanName.get(new URL(url).hostname) ?? '未知网卡'}]`
for (const url of stack.urls) console.log(backendOnly ? '  后端:' : '  入口:', nameOfUrl(url), url)
for (const { address: ip, name } of lan) {
  console.log(`  协同: [${name}] wss://${ip}:${PORT}/collab`)
  console.log(`  信令: [${name}] wss://${ip}:${PORT}/signaling`)
  console.log(`  接口: [${name}] https://${ip}:${PORT}/api/rooms`)
}
console.log(`\n  局域网通告: ${discoveryOk ? '已开启（UDP 41234）' : '未开启（不影响主流程）'}`)
if (backendOnly) {
  console.log('\n前端入口示例: https://<静态站域名>/?server=https://<主机IP>:' + PORT)
  console.log('也可以在大厅的「服务端」面板中填写后端地址。')
  if (!stack.urls.length) console.log(`本机后端地址: https://localhost:${PORT}/`)
} else if (stack.urls.length) {
  console.log('\n同一局域网内扫码打开大厅。建房后点「邀请」可分享房间二维码。')
  for (const url of stack.urls) {
    console.log(nameOfUrl(url), url, cov.missing.includes(new URL(url).hostname) ? '（证书未覆盖此地址）' : '')
    console.log(renderUnicodeCompact(url, { border: 4, ecc: 'M' }))
  }
} else {
  console.log(`未找到局域网地址，本机可访问 https://localhost:${PORT}/`)
}
console.log('\n提示：')
console.log('  · 首次使用请信任本地 CA（ca.pem）一次；之后 IP 变化会自动续签，无需重复操作')
if (backendOnly) console.log('  · 静态页面不在本进程内，请用 ?server= 指向当前后端')
console.log('  · 重启后可用原短码加入，若未恢复连接，请点「手动重连」')
console.log('')

const shutdown = async (): Promise<void> => {
  console.log('\n正在关闭...')
  discovery.stop()
  await stack.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGQUIT', shutdown)

// 兜底：结构化记录后按 Node 默认语义退出，避免进程带着未知状态继续服务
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
