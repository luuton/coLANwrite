import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, networkInterfaces, type NetworkInterfaceInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { X509Certificate, createPrivateKey, generateKeyPair, randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import forge from 'node-forge'

const HERE = dirname(fileURLToPath(import.meta.url))
/**
 * 证书目录默认在 packages/server/certs。
 * 便携版通过 COLANWRITE_CERT_DIR 指向与 data/config 同级的持久目录，升级 app 时不会丢 CA。
 */
export const CERT_DIR = process.env['COLANWRITE_CERT_DIR']
  ? resolve(process.env['COLANWRITE_CERT_DIR'])
  : join(HERE, '..', 'certs')
const KEY_PATH = join(CERT_DIR, 'key.pem')
const CERT_PATH = join(CERT_DIR, 'cert.pem')
const CA_KEY_PATH = join(CERT_DIR, 'ca-key.pem')
const CA_CERT_PATH = join(CERT_DIR, 'ca.pem')
const generateKeyPairAsync = promisify(generateKeyPair)
const CA_COMMON_NAME = 'coLANwrite Local CA'
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * 读取显式指定的公网地址（云服务器需要）。
 *
 * 云主机的公网 IP 是 NAT 映射，不在任何网卡上，localIPv4() 收集不到。
 * 若证书 SAN 里没有用户实际访问的地址，浏览器会判定证书不匹配并拒绝连接。
 *
 * 通过环境变量提供：
 *   PUBLIC_HOST=203.0.113.10          （只写 IP 或域名）
 *   PUBLIC_HOST=203.0.113.10,example.com  （多个用逗号分隔）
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

export interface LocalIPv4Entry {
  address: string
  /** 操作系统里的网卡名称，如“以太网”“WLAN”“Tailscale”“en0” */
  name: string
  /** 是否为常见物理/无线网卡（排序优先） */
  preferred: boolean
}

const PREFERRED_IFACE = /^(wi-?fi|wlan|无线局域网|ethernet|以太网|en\d|enp|wlp|eth\d)/i

function isPreferredInterface(name: string): boolean {
  return PREFERRED_IFACE.test(name)
}

function rankAddress(ip: string, name: string): number {
  const [a, b = 0] = ip.split('.').map(Number)
  if (a === 169 && b === 254) return 3
  if (isPreferredInterface(name)) return 0
  return (a === 192 && b === 168) || a === 10 || (a === 172 && b >= 16 && b <= 31) ? 1 : 2
}

/**
 * 枚举本机所有非回环 IPv4，并附带网卡名称。
 *
 * 校园网/多网卡环境下会有 Radmin VPN、Tailscale、虚拟网卡等多个地址，
 * 终端输出需要把地址和网卡名一起显示，用户才能识别哪个是真正可用的局域网地址。
 * 同一 IP 出现在多块网卡时，保留排序更靠前的那块。
 */
export function localIPv4Entries(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()
): LocalIPv4Entry[] {
  const candidates: Array<LocalIPv4Entry & { rank: number; order: number }> = []
  let order = 0
  for (const [name, list] of Object.entries(interfaces)) {
    for (const info of list ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue
      const preferred = isPreferredInterface(name)
      candidates.push({
        address: info.address,
        name,
        preferred,
        rank: rankAddress(info.address, name),
        order: order++,
      })
    }
  }
  const byAddress = new Map<string, LocalIPv4Entry & { rank: number; order: number }>()
  for (const candidate of candidates) {
    const existing = byAddress.get(candidate.address)
    if (!existing || candidate.rank < existing.rank ||
        (candidate.rank === existing.rank && candidate.order < existing.order)) {
      byAddress.set(candidate.address, candidate)
    }
  }
  // 多网卡时，终端二维码和本机邀请优先采用常用局域网网段，仍允许切换地址。
  return [...byAddress.values()]
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map(({ address, name, preferred }) => ({ address, name, preferred }))
}

/** 枚举本机所有非回环 IPv4 地址：证书 SAN 必须覆盖它们，否则浏览器拒绝 */
export function localIPv4(): string[] {
  return localIPv4Entries().map((entry) => entry.address)
}

/** 本机主机名（含 .local 别名），写入 SAN 后可尝试用主机名而非 IP 访问 */
function localHostnames(): string[] {
  const out = ['localhost']
  const raw = hostname().trim().toLowerCase()
  const clean = raw
    .replace(/[^a-z0-9.-]/g, '-')
    .replace(/\.+/g, '.')
    .replace(/^[.-]+|[.-]+$/g, '')
  if (clean && clean.length <= 253) {
    out.push(clean)
    if (!clean.endsWith('.local')) out.push(`${clean}.local`)
  }
  return [...new Set(out)]
}

export interface CertTargets {
  ips: string[]
  dns: string[]
}

/**
 * 当前这张证书应该覆盖的所有地址。
 *
 * 除了网卡 IP 和 PUBLIC_HOST，还必须包含 127.0.0.1 与 localhost：
 * 部分客户端会用回环地址访问本机服务，旧证书没写 127.0.0.1 时会报名称不匹配。
 */
export function certTargets(): CertTargets {
  const explicit = publicHosts()
  const ips = [...new Set(['127.0.0.1', ...localIPv4(), ...explicit.filter(isIPv4)])]
  const dns = [...new Set([...localHostnames(), ...explicit.filter((h) => !isIPv4(h))])]
  return { ips, dns }
}

export interface TlsMaterial {
  key: string | Buffer
  cert: string | Buffer
}

/**
 * 加载证书；不存在则提示运行 gen-cert 或启动服务自动生成。
 */
export function loadTls(dir: string = CERT_DIR): TlsMaterial {
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  if (!existsSync(keyPath) || !existsSync(certPath)) {
    throw new Error(
      `未找到证书。请先运行: npm run cert\n` +
      `期望路径: ${dir}`
    )
  }
  return { key: readFileSync(keyPath), cert: readFileSync(certPath) }
}

export interface CertCoverage {
  ok: boolean
  missing: string[]
  present: string[]
}

function emptyCoverage(targets: CertTargets): CertCoverage {
  return { ok: false, missing: [...targets.dns, ...targets.ips], present: [] }
}

/** 校验证书 SAN 是否覆盖当前所有应覆盖地址，用于启动自检、邀请提示与自动续签判断 */
export function checkCertCoverage(
  certPath: string = CERT_PATH,
  targets: CertTargets = certTargets()
): CertCoverage {
  if (!existsSync(certPath)) return emptyCoverage(targets)
  try {
    const x509 = new X509Certificate(readFileSync(certPath))
    const missing: string[] = []
    const present: string[] = []
    for (const dns of targets.dns) (x509.checkHost(dns) ? present : missing).push(dns)
    for (const ip of targets.ips) (x509.checkIP(ip) ? present : missing).push(ip)
    return { ok: missing.length === 0, missing, present }
  } catch {
    return emptyCoverage(targets)
  }
}

export type CertChangeReason =
  | 'missing'
  | 'san'
  | 'expiry'
  | 'key-mismatch'
  | 'migrated'
  | 'forced'
  | 'reset-ca'

export interface EnsureCertOptions {
  /** 证书目录，默认 packages/server/certs；测试可指向临时目录 */
  dir?: string
  /** 强制重签服务器证书（保留本地 CA） */
  force?: boolean
  /** 重建本地 CA（所有信任过旧 CA 的设备都需要重新导入） */
  resetCa?: boolean
  /** 便于测试的时间基准 */
  now?: Date
  leafDays?: number
  caDays?: number
  renewBeforeDays?: number
  /** 便于测试的 SAN 目标 */
  targets?: CertTargets
}

export interface EnsureCertResult {
  dir: string
  caCreated: boolean
  leafCreated: boolean
  changed: boolean
  writable: boolean
  reason: CertChangeReason | null
  coverage: CertCoverage
  error?: string
}

function checkPrivateKey(cert: X509Certificate, keyPem: string): boolean {
  try { return cert.checkPrivateKey(createPrivateKey(keyPem)) } catch { return false }
}

function issuedBy(leaf: X509Certificate, ca: X509Certificate): boolean {
  try { return leaf.checkIssued(ca) && leaf.verify(ca.publicKey) } catch { return false }
}

function checkWritableDir(dir: string): string | null {
  try {
    mkdirSync(dir, { recursive: true })
    accessSync(dir, constants.W_OK)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function writeAtomic(file: string, data: string, mode?: number): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, data, mode === undefined ? undefined : { mode })
    // Windows 上证书可能被杀毒/浏览器短暂占用，rename 覆盖会偶发 EPERM/EBUSY。
    // 有限重试后仍失败则抛错，由调用方报告，不留下半写入的证书文件。
    const transient = new Set(['EPERM', 'EACCES', 'EBUSY'])
    const attempts = process.platform === 'win32' ? 4 : 1
    let lastError: unknown
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        renameSync(tmp, file)
        return
      } catch (error) {
        lastError = error
        const code = (error as NodeJS.ErrnoException).code
        if (attempt === attempts - 1 || !code || !transient.has(code)) break
        sleepSync(20 * (attempt + 1))
      }
    }
    throw lastError
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* 忽略清理失败 */ }
    throw error
  }
}

function newSerial(): string {
  const bytes = randomBytes(16)
  bytes[0] = ((bytes[0] ?? 0) & 0x7f) || 1
  return bytes.toString('hex')
}

/**
 * 异步生成 RSA 密钥（libuv 线程池，不阻塞事件循环）。
 * Node 导出的 PKCS#8/SPKI PEM 直接交给 node-forge 用于签名。
 */
async function newRsaKeyPair(): Promise<{
  publicKey: forge.pki.rsa.PublicKey
  privateKey: forge.pki.rsa.PrivateKey
}> {
  const { publicKey, privateKey } = await generateKeyPairAsync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return {
    publicKey: forge.pki.publicKeyFromPem(publicKey),
    privateKey: forge.pki.privateKeyFromPem(privateKey),
  }
}

/**
 * 生成本地根 CA（长期有效，只创建一次）。
 * 只要客户端信任这张 CA，之后 IP 变化时重签服务器证书就不需要重新导入。
 */
async function createCa(now: Date, days: number): Promise<{ key: string; cert: string }> {
  const keys = await newRsaKeyPair()
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = newSerial()
  cert.validity.notBefore = new Date(now.getTime() - 5 * 60 * 1000)
  cert.validity.notAfter = new Date(now.getTime() + days * DAY_MS)
  const attrs = [
    { name: 'commonName', value: CA_COMMON_NAME },
    { name: 'organizationName', value: 'coLANwrite' },
  ]
  cert.setSubject(attrs)
  cert.setIssuer(attrs)
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true, pathLenConstraint: 0 },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ])
  cert.sign(keys.privateKey, forge.md.sha256.create())
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(cert),
  }
}

/** 用本地 CA 签发服务器证书，SAN 覆盖当前全部地址 */
async function createLeaf(
  caCertPem: string,
  caKeyPem: string,
  targets: CertTargets,
  now: Date,
  days: number
): Promise<{ key: string; cert: string }> {
  const caCert = forge.pki.certificateFromPem(caCertPem)
  const caKey = forge.pki.privateKeyFromPem(caKeyPem)
  const keys = await newRsaKeyPair()
  const cert = forge.pki.createCertificate()
  cert.publicKey = keys.publicKey
  cert.serialNumber = newSerial()
  cert.validity.notBefore = new Date(now.getTime() - 5 * 60 * 1000)
  cert.validity.notAfter = new Date(now.getTime() + days * DAY_MS)
  cert.setSubject([
    { name: 'commonName', value: 'colanwrite.local' },
    { name: 'organizationName', value: 'coLANwrite' },
  ])
  cert.setIssuer(caCert.subject.attributes)
  const altNames = [
    ...targets.dns.map((value) => ({ type: 2, value })),
    ...targets.ips.map((ip) => ({ type: 7, ip })),
  ]
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectKeyIdentifier' },
    {
      name: 'authorityKeyIdentifier',
      keyIdentifier: caCert.generateSubjectKeyIdentifier().getBytes(),
    },
    { name: 'subjectAltName', altNames },
  ])
  cert.sign(caKey, forge.md.sha256.create())
  return {
    key: forge.pki.privateKeyToPem(keys.privateKey),
    cert: forge.pki.certificateToPem(cert),
  }
}

/**
 * 确保 TLS 材料可用并适应当前网络：
 *
 * - 首次运行：自动创建本地 CA 与服务器证书；
 * - 校园网/DHCP 换 IP：服务器启动或运行期间发现 SAN 缺失，自动用同一 CA 重签；
 * - 证书临近过期（默认 30 天内）：自动续签；
 * - 旧版自签名 cert.pem：自动迁移到本地 CA（需要一次性重新信任 ca.pem）；
 * - 外部证书（如挂载的 Let's Encrypt）不会被自动覆盖；
 * - 证书目录只读（如 Docker 挂载）时只报告，不阻塞启动。
 */
export async function ensureTlsMaterial(opts: EnsureCertOptions = {}): Promise<EnsureCertResult> {
  const dir = opts.dir ?? CERT_DIR
  const paths = {
    key: join(dir, 'key.pem'),
    cert: join(dir, 'cert.pem'),
    caKey: join(dir, 'ca-key.pem'),
    caCert: join(dir, 'ca.pem'),
  }
  const now = opts.now ?? new Date()
  const targets = opts.targets ?? certTargets()
  const leafDays = opts.leafDays ?? 365
  const caDays = opts.caDays ?? 3650
  const renewBeforeMs = (opts.renewBeforeDays ?? 30) * DAY_MS
  const coverage = checkCertCoverage(paths.cert, targets)
  const result: EnsureCertResult = {
    dir,
    caCreated: false,
    leafCreated: false,
    changed: false,
    writable: true,
    reason: null,
    coverage,
  }

  // 读取现有本地 CA
  let caPem: string | null = null
  let caKeyPem: string | null = null
  let caX: X509Certificate | null = null
  let caValid = false
  try {
    if (existsSync(paths.caCert) && existsSync(paths.caKey)) {
      caPem = readFileSync(paths.caCert, 'utf8')
      caKeyPem = readFileSync(paths.caKey, 'utf8')
      const parsed = new X509Certificate(caPem)
      const expOk = new Date(parsed.validTo).getTime() - now.getTime() > renewBeforeMs
      if (parsed.ca && expOk && checkPrivateKey(parsed, caKeyPem)) {
        caX = parsed
        caValid = true
      }
    }
  } catch {
    caValid = false
  }

  // 读取现有服务器证书
  let leafX: X509Certificate | null = null
  let leafKeyPem = ''
  let leafReadable = false
  try {
    if (existsSync(paths.cert) && existsSync(paths.key)) {
      const leafPem = readFileSync(paths.cert, 'utf8')
      leafKeyPem = readFileSync(paths.key, 'utf8')
      leafX = new X509Certificate(leafPem)
      leafReadable = true
    }
  } catch {
    leafReadable = false
    leafX = null
  }

  const issuerText = leafX?.issuer ?? ''
  const selfSigned = !!leafX && issuerText === leafX.subject
  const localCaIssued = !!(leafX && caX && issuedBy(leafX, caX))
  const claimsLocalCa = issuerText.includes(CA_COMMON_NAME)
  // 非本工具管理的外部证书（例如挂载的 Let's Encrypt 证书）不自动覆盖
  const external = leafReadable && !selfSigned && !localCaIssued && !claimsLocalCa
  if (external && !opts.force && !opts.resetCa) return result

  let reason: CertChangeReason | null = null
  let leafNeedsIssue = false
  let caNeedsCreate = false

  if (opts.resetCa) {
    caNeedsCreate = true
    leafNeedsIssue = true
    reason = 'reset-ca'
  } else if (!caValid) {
    caNeedsCreate = true
    leafNeedsIssue = true
    reason = leafReadable && selfSigned ? 'migrated' : claimsLocalCa ? 'migrated' : 'missing'
  } else if (!leafReadable || !leafX) {
    leafNeedsIssue = true
    reason = 'missing'
  } else if (!checkPrivateKey(leafX, leafKeyPem)) {
    leafNeedsIssue = true
    reason = 'key-mismatch'
  } else if (opts.force) {
    leafNeedsIssue = true
    reason = 'forced'
  } else if (selfSigned || !localCaIssued) {
    leafNeedsIssue = true
    reason = 'migrated'
  } else if (!coverage.ok) {
    leafNeedsIssue = true
    reason = 'san'
  } else if (new Date(leafX.validTo).getTime() - now.getTime() < renewBeforeMs) {
    leafNeedsIssue = true
    reason = 'expiry'
  }

  if (!caNeedsCreate && !leafNeedsIssue) return result

  const writeError = checkWritableDir(dir)
  if (writeError) {
    result.writable = false
    result.error = writeError
    return result
  }

  try {
    if (caNeedsCreate) {
      const freshCa = await createCa(now, caDays)
      writeAtomic(paths.caKey, freshCa.key, 0o600)
      writeAtomic(paths.caCert, freshCa.cert)
      caPem = freshCa.cert
      caKeyPem = freshCa.key
      caX = new X509Certificate(freshCa.cert)
      caValid = true
      result.caCreated = true
    }
    if (leafNeedsIssue) {
      if (!caPem || !caKeyPem) throw new Error('本地 CA 不可用，无法签发服务器证书')
      const leaf = await createLeaf(caPem, caKeyPem, targets, now, leafDays)
      writeAtomic(paths.key, leaf.key, 0o600)
      writeAtomic(paths.cert, leaf.cert)
      result.leafCreated = true
    }
  } catch (error) {
    result.writable = false
    result.error = error instanceof Error ? error.message : String(error)
    // 可能已写入 CA 但服务器证书失败：保留 changed/reason，让启动提示仍提醒重新信任
    result.changed = result.caCreated || result.leafCreated
    result.reason = result.changed ? reason : null
    result.coverage = checkCertCoverage(paths.cert, targets)
    return result
  }

  result.changed = result.caCreated || result.leafCreated
  result.reason = reason
  result.coverage = checkCertCoverage(paths.cert, targets)
  return result
}

/** 兼容旧调用：写入服务器证书（不处理 CA） */
export function writeCert(key: string, cert: string): void {
  ensureCertDir()
  writeAtomic(KEY_PATH, key, 0o600)
  writeAtomic(CERT_PATH, cert)
}

export function ensureCertDir(): void {
  if (!existsSync(CERT_DIR)) mkdirSync(CERT_DIR, { recursive: true })
}

export const CERT_PATHS = {
  KEY_PATH,
  CERT_PATH,
  CA_KEY_PATH,
  CA_CERT_PATH,
}
