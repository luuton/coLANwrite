/**
 * 用正确的启动参数打开浏览器，规避 WebRTC 的 mDNS 候选混淆。
 *
 * 背景：Chrome/Edge 默认把 WebRTC 的本地 IP 替换成随机 .local 主机名
 * （mDNS 混淆），以保护隐私。这导致跨设备 P2P 时：
 *   · 同机测试正常（同机 mDNS 能解析）
 *   · 跨设备常失败（对方设备解析不了你的 .local 名）
 *
 * --disable-features=WebRtcHideLocalIpsWithMdns 会关闭该混淆，
 * 让候选里出现真实局域网 IP，跨设备才能直连。
 *
 * 用法：
 *   npm run open:p2p             # 用 192 网段地址打开
 *   HOST=192.168.1.104 npm run open:p2p
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { localIPv4 } from '../packages/server/src/tls.ts'

const PORT = Number(process.env['PORT'] ?? 8443)
const MODE = process.env['MODE'] ?? 'p2p'

/** 优先选真实局域网地址，跳过 VPN / 链路本地地址 */
function pickHost(): string {
  const ips = localIPv4()
  const real = ips.find((ip) => ip.startsWith('192.168.') || ip.startsWith('10.'))
  return process.env['HOST'] ?? real ?? ips[0] ?? '127.0.0.1'
}

const host = pickHost()
const url = `https://${host}:${PORT}/?mode=${MODE}`

const BROWSERS = [
  // 优先 Edge（Windows 自带）
  'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
  'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
  'C:\Program Files\Google\Chrome\Application\chrome.exe',
  'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe',
]

const exe = BROWSERS.find((p) => existsSync(p))
if (!exe) {
  console.error('未找到 Edge 或 Chrome。请手动用以下地址打开，并自行加参数：')
  console.error(`  --disable-features=WebRtcHideLocalIpsWithMdns ${url}`)
  process.exit(1)
}

console.log(`\n用已禁用 mDNS 混淆的浏览器打开：\n  ${url}\n`)

execFile(exe, [
  '--disable-features=WebRtcHideLocalIpsWithMdns',
  // 自签名证书，仅在本次会话忽略
  '--ignore-certificate-errors',
  '--new-window',
  url,
], (err) => {
  if (err) console.error('启动失败：', err.message)
})
