import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { X509Certificate } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
export const CERT_DIR = join(HERE, '..', 'certs')
const KEY_PATH = join(CERT_DIR, 'key.pem')
const CERT_PATH = join(CERT_DIR, 'cert.pem')

/** 枚举本机所有非回环 IPv4 地址：证书 SAN 必须覆盖它们，否则浏览器拒绝 */
export function localIPv4(): string[] {
  const out: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === 'IPv4' && !info.internal) out.push(info.address)
    }
  }
  return out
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
  const san = x509.subjectAltName ?? ''
  const ips = localIPv4()
  const missing = ips.filter((ip) => !san.includes(`IP Address:${ip}`))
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
