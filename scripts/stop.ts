/**
 * 停止占用 8443 的服务进程。
 * 用途：上一次启动的终端被关了、或忘了 Ctrl+C，导致下次启动报 EADDRINUSE。
 */
import { execFileSync } from 'node:child_process'

const PORT = Number(process.env['PORT'] ?? 8443)

function pidsOnPort(port: number): string[] {
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8' })
    const pids = new Set<string>()
    for (const line of out.split('\n')) {
      const cols = line.trim().split(/\s+/)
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

const pids = pidsOnPort(PORT)
if (pids.length === 0) {
  console.log(`端口 ${PORT} 上没有正在监听的服务。`)
  process.exit(0)
}

for (const pid of pids) {
  try {
    execFileSync('taskkill', ['/PID', pid, '/F'], { stdio: 'ignore' })
    console.log(`已结束进程 PID ${pid}（端口 ${PORT}）`)
  } catch {
    console.error(`结束 PID ${pid} 失败，可能需要管理员权限。`)
  }
}
