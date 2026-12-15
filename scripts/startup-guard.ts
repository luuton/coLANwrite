/**
 * 启动前的环境自检。
 *
 * 把常见的启动失败（端口占用、缺证书、缺构建产物）转成可操作的提示，
 * 而不是抛一堆堆栈让人猜。三个脚本共用这一份。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { X509Certificate } from 'node:crypto'
import type { EnsureCertResult } from '../packages/server/src/tls.ts'
import { CERT_PATHS, localIPv4Entries } from '../packages/server/src/tls.ts'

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
    const certPath = CERT_PATHS.CERT_PATH
    const keyPath = CERT_PATHS.KEY_PATH
    if (!existsSync(certPath) || !existsSync(keyPath)) {
      ok = false
      actions.push('缺少 TLS 证书（HTTPS 必需）。')
      actions.push('  生成：npm run cert')
      actions.push('  首次使用信任本地 CA（只需一次）：')
      actions.push(`    Windows：certutil -user -addstore Root "${CERT_PATHS.CA_CERT_PATH}"`)
      actions.push(`    macOS：sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${CERT_PATHS.CA_CERT_PATH}"`)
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

const REASON_TEXT: Record<string, string> = {
  missing: '首次生成',
  san: '本机 IP/地址已变化',
  expiry: '证书即将过期',
  'key-mismatch': '密钥与证书不匹配',
  migrated: '已迁移到本地 CA',
  forced: '已按要求重新签发',
  'reset-ca': '已重置本地 CA',
}

function printTrustCommands(caPath: string): void {
  if (process.platform === 'win32') {
    console.log(`    Windows: certutil -user -addstore Root "${caPath}"`)
  } else if (process.platform === 'darwin') {
    console.log(`    macOS:   sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${caPath}"`)
  } else {
    console.log(`    Debian/Ubuntu: sudo cp "${caPath}" /usr/local/share/ca-certificates/colanwrite-ca.crt && sudo update-ca-certificates`)
    console.log(`    Fedora:        sudo trust anchor --store "${caPath}"`)
    console.log(`    Chrome NSS:    certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n "coLANwrite Local CA" -i "${caPath}"`)
  }
}

/**
 * 检查本地 CA 是否已在当前用户的系统信任库中。
 * 返回 null 表示平台不支持检测或检测失败，避免误报。
 */
export function isLocalCaTrusted(caPath: string = CERT_PATHS.CA_CERT_PATH): boolean | null {
  if (!existsSync(caPath)) return null
  try {
    const x509 = new X509Certificate(readFileSync(caPath))
    if (process.platform === 'win32') {
      const out = execFileSync('certutil', ['-user', '-store', 'Root'], {
        encoding: 'latin1',
        timeout: 3000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      const fp = x509.fingerprint.replace(/:/g, '').toLowerCase()
      return out.toLowerCase().includes(fp)
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('security', ['find-certificate', '-Z', '-a', '-c', 'coLANwrite Local CA'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      const fp = x509.fingerprint256.replace(/:/g, '').toLowerCase()
      return out.toLowerCase().includes(fp)
    }
    const bundlePath = '/etc/ssl/certs/ca-certificates.crt'
    if (existsSync(bundlePath)) {
      const bundle = readFileSync(bundlePath, 'utf8').replace(/\s+/g, '')
      const body = readFileSync(caPath, 'utf8').replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
      return body.length > 0 && bundle.includes(body)
    }
    return null
  } catch {
    return null
  }
}

/**
 * 打印启动时自动准备证书的结果。
 * 本地 CA 不变时只换服务器证书，已信任 CA 的设备不需要重新导入。
 */
export function reportCertPreparation(r: EnsureCertResult): void {
  const caPath = CERT_PATHS.CA_CERT_PATH
  if (r.caCreated) {
    console.log(`\n已创建本地 CA: ${caPath}`)
    if (r.reason === 'reset-ca') {
      console.log('  CA 已重置：所有设备都需要重新信任 ca.pem。')
      printTrustCommands(caPath)
    } else if (r.reason === 'migrated') {
      console.log('  证书已升级为由本地 CA 签发：请重新把 ca.pem 导入信任库一次，之后换 IP 无需再操作。')
      printTrustCommands(caPath)
    } else {
      console.log('  首次使用请把 ca.pem 导入系统信任库（只需一次，之后换 IP 自动续签）：')
      printTrustCommands(caPath)
    }
  }
  if (r.leafCreated) {
    const why = r.reason ? REASON_TEXT[r.reason] ?? r.reason : '已更新'
    const addresses = localIPv4Entries()
      .map(({ address, name }) => `[${name}] ${address}`)
      .join(', ') || 'localhost'
    console.log(`\n已自动更新 HTTPS 证书（${why}），当前地址: ${addresses}`)
    if (!r.caCreated) console.log('  已信任 ca.pem 的设备无需重新导入；服务运行期间换 IP 也会自动续签。')
  }
  if (!r.writable && !r.coverage.ok) {
    console.warn('\n⚠️ 证书目录不可写，无法自动更新证书；当前地址可能不被证书覆盖。')
    if (r.error) console.warn('  ' + r.error)
  }
  // 首次创建时上面已经打印过信任命令；之后若仍未导入信任库，每次启动简短提醒
  if (!r.caCreated && existsSync(caPath) && isLocalCaTrusted(caPath) === false) {
    console.log('\n提示：本地 CA 尚未导入系统信任库（浏览器会警告，PWA 与跨源请求可能失败）：')
    printTrustCommands(caPath)
  }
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
