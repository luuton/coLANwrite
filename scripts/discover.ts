import { listenForBroadcasts } from '../packages/server/src/discovery.ts'

// 只被动接收本项目的通告，不需要浏览器具备 UDP 能力。
console.log('正在等待 coLANwrite 局域网通告（7 秒）…')
const seen = new Set<string>()
const listener = listenForBroadcasts((payload, address) => {
  // 使用报文来源地址，避免多网卡机器通告了另一个网段的地址。
  const url = `https://${address}:${payload.port}/`
  if (seen.has(url)) return
  seen.add(url)
  console.log(`大厅  ${url}`)
  for (const room of payload.rooms) {
    console.log(`  ${room.code} · ${room.users} 人在线  ${url}?room=${room.code}&mode=ws`)
  }
}, 41234, () => {
  console.error('无法接收通告，请扫码或在浏览器中打开服务端打印的地址。')
  clearTimeout(timer)
  listener.close()
  process.exitCode = 1
})
const timer = setTimeout(() => {
  listener.close()
  if (!seen.size) console.log('未收到通告。请检查是否连接同一局域网，也可扫码或打开服务端打印的地址。')
}, 7000)
