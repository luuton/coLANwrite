/**
 * 停止占用指定端口的服务进程。
 * 用途：上一次启动的终端被关了、或忘了 Ctrl+C，导致下次启动报 EADDRINUSE。
 *
 *   npm run stop                    # 默认清 8443
 *   PORT=8447 npm run stop          # 清指定端口
 *   PORT=8443,8447 npm run stop     # 一次清多个
 */
import { execFileSync } from 'node:child_process'

const rawPorts = (process.env['PORT'] ?? '8443')
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
const PORTS = rawPorts.map(Number).filter((n) => Number.isFinite(n))

function pidsOnPort(port: number): string[] {
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8' })
    const pids = new Set<string>()
    for (const line of out.split('\n')) {
      const cols = line.trim().split(/\s+/)
      // 本地地址在第 2 列，形如 0.0.0.0:8443
      if (cols.length >= 5 && cols[1]?.endsWith(`:${port}`) && line.includes('LISTENING')) {
        const pid = cols[cols.length - 1]
        if (pid && /^\d+$/.test(pid)) pids.add(pid)
      }
    }
    return [...pids]
  } catch {
    return []
  }
}

let total = 0
for (const port of PORTS) {
  const pids = pidsOnPort(port)
  if (pids.length === 0) {
    console.log(`端口 ${port}：无监听服务`)
    continue
  }
  for (const pid of pids) {
    try {
      execFileSync('taskkill', ['/PID', pid, '/F'], { stdio: 'ignore' })
      console.log(`端口 ${port}：已结束进程 PID ${pid}`)
      total++
    } catch {
      console.error(`端口 ${port}：结束 PID ${pid} 失败，可能需要管理员权限`)
    }
  }
}

console.log(total === 0 ? '\n无需清理。' : `\n共清理 ${total} 个进程。`)
