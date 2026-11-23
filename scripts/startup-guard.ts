/**
 * 启动前的环境自检。
 *
 * 把常见的启动失败（端口占用、缺证书、缺构建产物）转成可操作的提示，
 * 而不是抛一堆堆栈让人猜。三个脚本共用这一份。
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const DIST = join(ROOT, 'packages', 'client', 'dist')

/** 检查端口是否可绑定。返回 true 表示可用。 */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer()
    srv.once('error', (err: NodeJS.ErrnoException) => {
      // EADDRINUSE 才是"被占用"，其他错误（如权限）另作处理
      resolve(err.code === 'EADDRINUSE' ? false : true)
    })
    srv.once('listening', () => {
      srv.close(() => resolve(true))
    })
    srv.listen(port, '0.0.0.0')
  })
}

/** 找出占用端口的进程 PID（仅 Windows / Linux，尽力而为） */
export function findPidOnPort(port: number): string | null {
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8' })
    const line = out
      .split('\n')
      .find((l) => l.includes(`:${port}`) && l.includes('LISTENING'))
    if (!line) return null
    const pid = line.trim().split(/\s+/).pop()
    return pid && /^\d+$/.test(pid) ? pid : null
  } catch {
    return null
  }
}

export interface GuardResult {
  ok: boolean
  /** 需要用户执行的下一步动作 */
  actions: string[]
}

/**
 * 启动前自检。不直接退出进程，交给调用方决定如何呈现。
 */
export async function preflight(opts: {
  port: number
  needCert: boolean
  needBuild: boolean
}): Promise<GuardResult> {
  const actions: string[] = []
  let ok = true

  // 1) 端口占用
  const free = await isPortFree(opts.port)
  if (!free) {
    ok = false
    const pid = findPidOnPort(opts.port)
    actions.push(
      `端口 ${opts.port} 已被占用${pid ? `（PID ${pid}）` : ''}。`
    )
    actions.push(
      pid
        ? `  结束它：taskkill /PID ${pid} /F      （Linux/macOS：kill ${pid}）`
        : `  找出占用者：netstat -ano | findstr :${opts.port}`
    )
    actions.push(`  或换个端口：PORT=${opts.port + 1} npm run dev:full`)
  }

  // 2) 证书
  if (opts.needCert) {
    const certPath = join(ROOT, 'packages', 'server', 'certs', 'cert.pem')
    if (!existsSync(certPath)) {
      ok = false
      actions.push('缺少 TLS 证书（HTTPS 必需）。')
      actions.push('  生成：npm run cert')
      actions.push('  Windows 导入信任库：certutil -user -addstore Root "packages/server/certs/cert.pem"')
      actions.push('  macOS 导入信任库：sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain packages/server/certs/cert.pem')
    }
  }

  // 3) 前端构建
  if (opts.needBuild && !existsSync(DIST)) {
    // 只是警告，不阻止启动（仍可提供 API / 协同）
    actions.push('未找到前端构建产物，页面将无法访问。')
    actions.push('  构建：npm run build:client')
  }

  return { ok, actions }
}

/** 统一打印自检结果并决定是否退出 */
export async function guardOrExit(opts: {
  port: number
  needCert: boolean
  needBuild: boolean
  label: string
}): Promise<void> {
  const r = await preflight(opts)
  if (r.actions.length === 0) return

  const isFatal = !r.ok
  const head = isFatal ? `✖ [${opts.label}] 无法启动` : `⚠️ [${opts.label}] 提示`
  console.error(`\n${head}\n`)
  for (const a of r.actions) console.error(a.startsWith('  ') ? a : `  · ${a}`)
  console.error('')

  if (isFatal) process.exit(1)
}
