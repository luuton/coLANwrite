import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { X509Certificate } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
export const CERT_DIR = join(HERE, '..', 'certs')
const KEY_PATH = join(CERT_DIR, 'key.pem')
const CERT_PATH = join(CERT_DIR, 'cert.pem')

/**
 * 读取显式指定的公网地址（云服务器需要）。
 *
 * 云主机的公网 IP 是 NAT 映射，不在任何网卡上，localIPv4() 收集不到。
 * 若证书 SAN 里没有用户实际访问的地址，浏览器会判定证书不匹配并拒绝连接。
 *
 * 通过环境变量提供：
 *   PUBLIC_HOST=47.96.238.237          （只写 IP 或域名）
 *   PUBLIC_HOST=47.96.238.237,example.com  （多个用逗号分隔）
 */
export function publicHosts(): string[] {
  const raw = process.env['PUBLIC_HOST'] ?? ''
  return raw
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
}

/** 判断字符串是否为 IPv4 字面量 */
export function isIPv4(s: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(s)
}

/** 枚举本机所有非回环 IPv4 地址：证书 SAN 必须覆盖它们，否则浏览器拒绝 */
export function localIPv4(): string[] {
  const out: string[] = []
  const preferred = new Set<string>()
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue
      out.push(info.address)
      if (/^(wi-?fi|wlan|无线局域网|ethernet|以太网|en\d|enp|wlp|eth\d)/i.test(name)) preferred.add(info.address)
    }
  }
  // 多网卡时，终端二维码和本机邀请优先采用常用局域网网段，仍允许切换地址。
  const rank = (ip: string): number => {
    const [a, b = 0] = ip.split('.').map(Number)
    if (a === 169 && b === 254) return 3
    if (preferred.has(ip)) return 0
    return (a === 192 && b === 168) || a === 10 || (a === 172 && b >= 16 && b <= 31) ? 1 : 2
  }
  return [...new Set(out)].sort((a, b) => rank(a) - rank(b))
}

export interface TlsMaterial {
  key: string | Buffer
  cert: string | Buffer
}

/**
 * 加载证书；不存在则提示运行 gen-cert。
 * 不在这里自动生成，因为信任证书是人工步骤，自动生成容易让人误以为已就绪。
 */
export function loadTls(): TlsMaterial {
  if (!existsSync(KEY_PATH) || !existsSync(CERT_PATH)) {
    throw new Error(
      `未找到证书。请先运行: npm run cert\n` +
      `期望路径: ${CERT_DIR}`
    )
  }
  return { key: readFileSync(KEY_PATH), cert: readFileSync(CERT_PATH) }
}

/** 校验证书 SAN 是否覆盖当前所有本机 IP，用于启动时自检并打印警告 */
export function checkCertCoverage(): { ok: boolean; missing: string[]; present: string[] } {
  if (!existsSync(CERT_PATH)) return { ok: false, missing: localIPv4(), present: [] }
  const pem = readFileSync(CERT_PATH, 'utf8')
  const x509 = new X509Certificate(pem)
  const ips = localIPv4()
  const missing = ips.filter(ip => !x509.checkIP(ip))
  return { ok: missing.length === 0, missing, present: ips }
}

export function ensureCertDir(): void {
  if (!existsSync(CERT_DIR)) mkdirSync(CERT_DIR, { recursive: true })
}

export function writeCert(key: string, cert: string): void {
  ensureCertDir()
  writeFileSync(KEY_PATH, key, { mode: 0o600 })
  writeFileSync(CERT_PATH, cert)
}

export const CERT_PATHS = { KEY_PATH, CERT_PATH }
