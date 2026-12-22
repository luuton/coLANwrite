import { createServer, type Server as HttpsServer } from 'node:https'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import type { Socket } from 'node:net'
import { readFileSync, existsSync, statSync } from 'node:fs'
import { extname, join, normalize, sep } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createCollaboration } from './collab-factory.ts'
import { createSignalingServer, isSignalingRequest } from './signaling.ts'
import { handleApi } from './http-api.ts'
import { createFeatureApiContext, type FeatureApiContext } from './feature-api.ts'
import { EnrollService, type EnrollIdentityVerifier } from './enroll.ts'
import { createEnrollEvents, isEnrollRequest } from './enroll-ws.ts'
import { CollectService } from './forms.ts'
import { readCollectRowsSnapshot } from './collect-rows.ts'
import { AuditStore } from './audit-store.ts'
import { ExportJobService } from './export-jobs.ts'
import { streamCollectWorkbook, streamEnrollWorkbook } from './excel-export.ts'
import { streamCollectCsv, streamEnrollCsv } from './csv-export.ts'
import { DATA_DIR } from './data-dir.ts'
import { CERT_DIR, ensureTlsMaterial, loadTls, localIPv4, localIPv4Entries } from './tls.ts'
import { registry } from './room.ts'
import { RoomPersistenceError } from './room-store.ts'
import { printAdminTokenOnce } from './adminAuth.ts'
import { isAdminNetworkAllowed } from './adminGuard.ts'
import { logger } from './logger.ts'
import { requestIp } from './request.ts'
import { wsCompressionEnabled } from './wsCompression.ts'

const log = logger.child('http')

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
}

export interface StackOptions {
  port?: number
  /** 默认向局域网提供服务。自动化验收只绑定本机回环地址。 */
  host?: string
  /** 静态资源目录（前端构建产物） */
  staticDir?: string | null
  /** 是否启用协同服务（方案 B 需要；方案 A 只需信令） */
  collab?: boolean
  /** 是否启用信令（P2P 需要） */
  signaling?: boolean
  /** 是否启用房间 API；仅 P2P 信令模式可关闭 */
  api?: boolean
  /** 是否使用 TLS。无证书时可临时关闭用于本机调试 */
  tls?: boolean
  /** 运行期间是否自动检测 IP 变化并续签服务器证书（默认开启） */
  autoCert?: boolean
  /** 证书自动检测间隔（毫秒），默认 15 秒；测试可调小 */
  certCheckIntervalMs?: number
  /** 证书目录，默认 packages/server/certs（便携版可用环境变量覆盖） */
  certDir?: string
  /** 选课状态持久化文件；传 null 仅内存（测试用），省略使用 DATA_DIR/enroll.json */
  enrollFile?: string | null
  /** 收集表索引持久化文件；传 null 仅内存（测试用），省略使用 DATA_DIR/forms.json */
  formsFile?: string | null
  /** 操作审计持久化文件；传 null 仅内存（测试用），省略使用 DATA_DIR/audit.jsonl */
  auditFile?: string | null
  /** 审计内存保留最近条数（默认 2000，上限 10000） */
  auditMaxEntries?: number
  /** 审计文件压实字节阈值（默认 2 MiB） */
  auditMaxFileBytes?: number
  /** 审计文件追加达到该条数后压实（默认 maxEntries * 2） */
  auditCompactAfterEntries?: number
  /** 预留的身份识别实现；省略时使用本机占位实现（仅校验学号格式） */
  enrollIdentityVerifier?: EnrollIdentityVerifier
  /** 可选注入应用层限流/冷却/导出互斥/转移码存储（测试或嵌入部署用） */
  featureContext?: FeatureApiContext
  /** 后台导出任务目录；传 null 仅禁用后台任务，省略使用 DATA_DIR/export-jobs */
  exportJobsDir?: string | null
  /** WebSocket 压缩开关；省略时读取 WS_COMPRESSION（默认开启） */
  wsCompression?: boolean
}

const RESERVED = ['/collab', '/signaling', '/api/']
const SHUTDOWN_GRACE_MS = 1_000

/** 读取根 package.json 的版本；失败时返回 0.0.0，绝不阻塞服务启动 */
let cachedVersion = ''
function serviceVersion(): string {
  if (cachedVersion) return cachedVersion
  try {
    const raw = readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')
    cachedVersion = String((JSON.parse(raw) as { version?: unknown }).version ?? '0.0.0')
  } catch {
    cachedVersion = '0.0.0'
  }
  return cachedVersion
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function isReserved(pathname: string): boolean {
  return RESERVED.some((p) => pathname === p || pathname.startsWith(p))
}

/** 极简静态文件服务，带路径穿越防护与 SPA 回退 */
function serveStatic(
  root: string,
  req: IncomingMessage,
  res: ServerResponse
): void {
  const url = new URL(req.url ?? '/', 'http://localhost')
  let pathname = decodeURIComponent(url.pathname)
  if (pathname.endsWith('/')) pathname += 'index.html'

  const resolved = normalize(join(root, pathname))
  const rootWithSep = normalize(root).endsWith(sep) ? normalize(root) : normalize(root) + sep
  if (!resolved.startsWith(rootWithSep)) {
    log.warn('static-forbidden', { ip: requestIp(req), path: pathname })
    res.writeHead(403).end('forbidden')
    return
  }

  const tryFiles = [resolved, join(root, 'index.html')]
  for (const file of tryFiles) {
    let isFile = false
    try {
      isFile = existsSync(file) && statSync(file).isFile()
    } catch (error) {
      log.warn('static-stat-failed', { path: file, error })
    }
    if (!isFile) continue

    let body: Buffer
    try {
      body = readFileSync(file)
    } catch (error) {
      log.error('static-read-failed', { path: file, error })
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('internal error')
      return
    }

    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      // 带 hash 的资源可长缓存；index.html 必须不缓存，否则更新后拿到旧壳
      'Cache-Control': file.endsWith('index.html') ? 'no-store' : 'public, max-age=31536000, immutable',
    })
    res.end(body)
    return
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found')
}

export async function startStack(opts: StackOptions = {}) {
  const port = opts.port ?? 8443
  const useTls = opts.tls ?? true
  const wantCollab = opts.collab ?? true
  const wantSignaling = opts.signaling ?? true
  const wantApi = opts.api ?? true
  const staticDir = opts.staticDir === undefined ? null : opts.staticDir
  const wsCompression = opts.wsCompression ?? wsCompressionEnabled()
  const exportJobsDir = wantApi && opts.exportJobsDir !== null
    ? (opts.exportJobsDir ?? join(DATA_DIR, 'export-jobs'))
    : null
  const mode = wantCollab
    ? (staticDir ? 'full' : 'backend')
    : (wantSignaling ? (staticDir ? 'p2p' : 'signaling') : 'api')

  // 服务能力声明：无需鉴权，只描述公开能力，不包含房间、用户、令牌或路径
  const info = {
    service: 'colanwrite',
    protocol: 1,
    version: serviceVersion(),
    mode,
    capabilities: {
      static: staticDir !== null,
      collab: wantCollab,
      signaling: wantSignaling,
      rooms: wantApi,
      roomPassword: wantCollab && wantApi,
      readonly: wantCollab,
      persistence: wantCollab,
      export: ['md', 'html', 'pdf'],
      enroll: wantApi,
      forms: wantApi,
      exportJobs: exportJobsDir !== null,
      websocketCompression: wsCompression,
    },
    endpoints: {
      info: '/api/info',
      health: '/api/health',
      api: wantApi ? '/api' : null,
      collab: wantCollab ? '/collab' : null,
      signaling: wantSignaling ? '/signaling' : null,
      enroll: wantApi ? '/api/enroll' : null,
      enrollEvents: wantApi ? '/enroll-ws' : null,
      forms: wantApi ? '/api/forms' : null,
    },
    auth: {
      roomPassword: wantCollab && wantApi,
      admin: wantApi,
    },
    limits: {
      maxBodyBytes: 1 << 20,
    },
  }

  // F15 选课权威状态与 F14 收集表索引：只在提供 API 的模式下启用。
  // 文件不存在时不立即写盘；第一次成功变更才创建，避免只读/临时部署产生空文件。
  // 统一短码命名空间：文档房间、收集表、选课系统共用 6 位短码，分配时互相避让
  let formsRef: CollectService | null = null
  let enrollRef: EnrollService | null = null
  const enroll = wantApi
    ? new EnrollService({
        file: opts.enrollFile !== undefined ? opts.enrollFile : join(DATA_DIR, 'enroll.json'),
        identityVerifier: opts.enrollIdentityVerifier,
        codeTaken: (code) => registry.get(code) !== undefined || formsRef?.hasCode(code) === true,
      })
    : null
  enrollRef = enroll
  const enrollIdentity = enroll?.identityInfo()
  if (enrollIdentity?.provisional) {
    log.warn('enroll-identity-provisional', {
      provider: enrollIdentity.provider,
      hint: '当前仅校验学号格式，生产环境请接入真实身份认证或设置 COLANWRITE_ENROLL_ALLOW_PLACEHOLDER=1 明确启用演示模式',
    })
  }
  const collectMaxRowsEnv = Number(process.env['COLLECT_MAX_TOTAL_ROWS'])
  const collectMaxTotalRows = Number.isFinite(collectMaxRowsEnv) && collectMaxRowsEnv > 0
    ? Math.floor(collectMaxRowsEnv)
    : undefined
  const forms = wantApi
    ? new CollectService({
        file: opts.formsFile !== undefined ? opts.formsFile : join(DATA_DIR, 'forms.json'),
        ...(collectMaxTotalRows !== undefined ? { maxTotalRows: collectMaxTotalRows } : {}),
        documentExists: (docName) => existsSync(join(DATA_DIR, `${encodeURIComponent(docName)}.ydoc`)),
        codeTaken: (code) => registry.get(code) !== undefined || enrollRef?.hasCode(code) === true,
      })
    : null
  formsRef = forms

  // 操作审计：仅内存/NDJSON 持久化，失败绝不影响业务；启动时容错加载已有记录
  const auditStore = wantApi
    ? new AuditStore({
        file: opts.auditFile !== undefined ? opts.auditFile : join(DATA_DIR, 'audit.jsonl'),
        ...(opts.auditMaxEntries !== undefined ? { maxEntries: opts.auditMaxEntries } : {}),
        ...(opts.auditMaxFileBytes !== undefined ? { maxFileBytes: opts.auditMaxFileBytes } : {}),
        ...(opts.auditCompactAfterEntries !== undefined
          ? { compactAfterEntries: opts.auditCompactAfterEntries }
          : {}),
      })
    : null

  const collab = wantCollab
    ? await createCollaboration({
        // 把文档连接数同步给房间注册表，使 /api/rooms 的 users 反映真实在线人数
        onConnectionCountChange: (documentName, count) => {
          if (forms?.looksLikeDocument(documentName)) return
          if (count > 0 && !registry.has(documentName)) {
            try { registry.ensure(documentName) } catch (error) {
              if (!(error instanceof RoomPersistenceError)) throw error
              log.error('anonymous-room-persist-failed', { room: documentName, error })
            }
          }
          registry.setUsers(documentName, count)
        },
        // 房间口令校验：收集表分片只允许创建者凭证连接（旧版无凭证表单由哨兵拒绝）
        passwordOf: (documentName) => forms?.looksLikeDocument(documentName)
          ? forms.ownerCredentialForDocument(documentName)
          : registry.passwordOf(documentName),
        roomExists: (documentName) => registry.has(documentName) || (forms?.hasDocument(documentName) ?? false),
        // 旧文档缺少原来的鉴权记录，显式开启匿名建房也不能将它当作全新房间；
        // 收集表分片文档不是房间，不受房间关闭/孤儿判断影响。
        isRoomClosed: (documentName) => forms?.looksLikeDocument(documentName)
          ? false
          : registry.isClosed(documentName) || registry.hasOrphanedDocument(documentName),
        // collect-* 属于受管命名空间：即使 ALLOW_ANON_ROOM=1 也必须在服务端登记过
        mustExist: (documentName) => forms?.looksLikeDocument(documentName) ?? false,
        // 公网部署时阻止匿名建房：只有 POST /api/rooms 创建过的房间才能连入，
        // 避免攻击者用随机短码堆积空文档。局域网模式可用 ALLOW_ANON_ROOM=1 放开。
        allowUnknownRoom: process.env['ALLOW_ANON_ROOM'] === '1',
        compression: wsCompression,
      })
    : null
  if (forms) {
    // 汇总/分片行数：活跃文档读内存，未连接分片回退磁盘 .ydoc；快照附带版本号供服务按片缓存
    forms.setRowSourceSnapshot((docName) => readCollectRowsSnapshot(docName, collab?.activeDocument(docName)))
    if (collab) {
      // 填写者 HTTP 提交由服务端 DirectConnection 写入分片文档
      forms.setRowWriter((docName, row) => collab.appendCollectRow(docName, row))
      // 创建者单条记录修改/删除
      forms.setRowMutator((docName, rowId, op) => collab.mutateCollectRow(docName, rowId, op))
    }
  }
  const featureContext = opts.featureContext ?? createFeatureApiContext()
  if (collab) featureContext.compactRows = (documentName) => collab.compactCollectRows(documentName)
  if (collab) featureContext.dropDocument = (documentName) => collab.dropDocument(documentName)
  featureContext.auditStore = auditStore
  let exportJobs: ExportJobService | null = null
  if (exportJobsDir) {
    if (featureContext.exportJobs) {
      exportJobs = featureContext.exportJobs
    } else {
      exportJobs = new ExportJobService({
        dir: exportJobsDir,
        guards: featureContext.guards,
        autoStart: false,
        generator: (job) => {
          if (job.kind === 'enroll') {
            if (!enroll) return null
            const state = enroll.adminSnapshot(job.resourceId)
            if (!state) return null
            return job.format === 'csv' ? streamEnrollCsv(state) : streamEnrollWorkbook(state)
          }
          if (!forms) return null
          const data = forms.exportData(job.resourceId)
          if (!data) return null
          return job.format === 'csv'
            ? streamCollectCsv(data.form, data.rows)
            : streamCollectWorkbook(data.form, data.rows, { summary: data.summary })
        },
      })
      featureContext.exportJobs = exportJobs
    }
  }
  const signaling = wantSignaling ? createSignalingServer({ compression: wsCompression }) : null
  const enrollEvents = enroll ? createEnrollEvents(enroll, { compression: wsCompression }) : null

  const requestListener = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'local'}`)
      const pathname = url.pathname

      // 能力声明与健康检查在任何模式下都可用；房间 API 仍受 wantApi 控制
      if (pathname === '/api/info' && req.method === 'GET') {
        sendJson(res, 200, info)
        return
      }
      if (pathname === '/api/health' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, ts: Date.now() })
        return
      }
      if (wantApi) {
        if (await handleApi(req, res, pathname, collab?.connectionCount, collab?.disconnectRoom, {
          enroll,
          forms,
          dropDocument: collab ? (documentName) => collab.dropDocument(documentName) : undefined,
          featureContext,
        })) return
      } else if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { error: 'API disabled in signaling-only mode' })
        return
      }

      if (collab && (pathname === '/collab' || pathname.startsWith('/collab/'))) {
        await collab.requestHandler(req, res)
        return
      }

      if (signaling && isSignalingRequest(req.url, signaling.path)) {
        // 普通 HTTP 请求打到信令路径，给个明确回应而不是挂起
        res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end('此路径需要 WebSocket 升级')
        return
      }
      if (enrollEvents && isEnrollRequest(req.url, enrollEvents.path)) {
        res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' })
          .end('此路径需要 WebSocket 升级')
        return
      }
      // 管理页与应用管理接口只允许内网/回环来源（经反向代理时按 X-Forwarded-For 首段判断）；
      // 需要公网访问管理页的部署必须显式设置 ADMIN_ALLOW_PUBLIC=1，并自行承担风险。
      if (pathname === '/admin' || pathname.startsWith('/admin/')) {
        if (!isAdminNetworkAllowed(req)) {
          log.warn('admin-page-denied', { ip: requestIp(req) })
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
            .end('管理页面仅允许内网或回环地址访问')
          return
        }
      }

      if (staticDir) {
        serveStatic(staticDir, req, res)
        return
      }

      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(
        'coLANwrite server is running.\n' +
        '静态目录未配置，前端请单独启动或先执行构建。\n'
      )
    } catch (error) {
      log.error('request-failed', { method: req.method, url: req.url, error })
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('internal error')
      } else {
        try { res.end() } catch { /* 响应可能已中断 */ }
      }
    }
  }

  let server: HttpsServer | HttpServer
  let certTimer: NodeJS.Timeout | undefined
  const certDir = opts.certDir ?? CERT_DIR
  if (useTls) {
    const autoCert = opts.autoCert ?? true
    // 直接调用 startStack 的库使用者也要能自动获得/续签证书
    if (autoCert) {
      const prepared = await ensureTlsMaterial({ dir: certDir })
      if (!prepared.writable && !prepared.coverage.ok) {
        log.warn('tls-prepare-failed', { reason: prepared.error })
      } else if (prepared.caCreated || prepared.leafCreated) {
        log.info('tls-prepared', {
          reason: prepared.reason,
          caCreated: prepared.caCreated,
          addresses: localIPv4(),
        })
      }
    }
    const { key, cert } = loadTls(certDir)
    server = createServer({ key, cert }, requestListener)

    // 校园网/DHCP 可能在运行中换 IP（休眠唤醒、切换 Wi-Fi）。
    // 定期检查 SAN，必要时用同一本地 CA 重签并热替换 TLS 上下文，避免重启服务。
    // 密钥在 libuv 线程池中异步生成，续签不会卡住请求处理。
    if (autoCert) {
      const intervalMs = opts.certCheckIntervalMs ?? 15_000
      let checking = false
      certTimer = setInterval(() => {
        if (checking) return
        checking = true
        void (async () => {
          try {
            const result = await ensureTlsMaterial({ dir: certDir })
            if (!result.writable) {
              // 只读挂载等场景不可能自动更新证书，停止轮询避免重复报错
              if (certTimer) clearInterval(certTimer)
              certTimer = undefined
              if (!result.coverage.ok) log.warn('tls-renew-skipped', { reason: result.error })
              return
            }
            if (!result.leafCreated) return
            const material = loadTls(certDir)
            ;(server as HttpsServer).setSecureContext({ key: material.key, cert: material.cert })
            const addresses = localIPv4()
            log.info('tls-renewed', {
              reason: result.reason,
              caCreated: result.caCreated,
              addresses,
              interfaces: localIPv4Entries().map(({ address, name }) => `[${name}] ${address}`),
              urls: addresses.map((ip) => `https://${ip}:${port}/`),
            })
          } catch (error) {
            log.debug('tls-renew-check-failed', { error })
          } finally {
            checking = false
          }
        })()
      }, intervalMs)
      certTimer.unref?.()
    }
  } else {
    server = createHttpServer(requestListener)
  }

  // 浏览器可能只完成 TLS 握手，始终不发 HTTP 请求。跟踪底层连接才能同时
  // 覆盖这些预连接、未完成的握手和已升级的 WebSocket。
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })

  server.on('upgrade', (req, socket, head) => {
    if (!server.listening) {
      socket.destroy()
      return
    }
    (socket as any).on?.('error', () => {})
    const url = req.url ?? ''
    try {
      if (signaling && isSignalingRequest(url, signaling.path)) {
        signaling.handleUpgrade(req, socket as any, head)
        return
      }
      if (enrollEvents && isEnrollRequest(url, enrollEvents.path)) {
        enrollEvents.handleUpgrade(req, socket as any, head)
        return
      }
      if (collab && (url.split('?')[0] === '/collab' || url.startsWith('/collab/'))) {
        collab.handleUpgrade(req, socket as any, head)
        return
      }
    } catch (e) {
      log.error('upgrade-failed', { url: req.url, error: e })
    }
    log.debug('upgrade-ignored', { url: req.url })
    socket.destroy()
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', (error) => {
      log.error('listen-failed', { port, error })
      reject(error)
    })
    server.listen(port, opts.host ?? '0.0.0.0', () => resolve())
  })
  log.info('listening', { port, tls: useTls, collab: wantCollab, signaling: wantSignaling, wsCompression })

  // 监听起来后再订阅审计日志，避免监听失败时遗留监听器
  let detachAudit: (() => void) | null = auditStore?.attach() ?? null
  // 已持久化的后台导出任务在审计挂载后再开始处理
  exportJobs?.start()
  const roomSweepTimer = collab ? setInterval(() => {
    try {
      const removed = registry.sweep(Date.now(), name => collab.hasRoomContent(name))
      if (removed > 0) log.info('rooms-idle-reaped', { removed })
    } catch (error) {
      log.warn('rooms-idle-sweep-failed', { error })
    }
  }, 60_000) : undefined
  roomSweepTimer?.unref()

  // 启动时提示管理令牌（本地开发开箱可用；公网部署从日志取）
  if (wantCollab) printAdminTokenOnce()

  const scheme = useTls ? 'https' : 'http'
  const wsScheme = useTls ? 'wss' : 'ws'
  const urls = localIPv4().map((ip) => `${scheme}://${ip}:${port}/`)

  let closing: Promise<void> | undefined
  const shutdown = async (): Promise<void> => {
    log.info('shutdown', { port })
    if (roomSweepTimer) clearInterval(roomSweepTimer)
    if (certTimer) {
      clearInterval(certTimer)
      certTimer = undefined
    }
    // 先停止监听，避免浏览器在关闭期间重连。超时只回收传输连接，
    // 不给文档落盘设超时，必须等 Hocuspocus 清空待写入队列。
    const stopped = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        for (const socket of sockets) socket.destroy()
      }, SHUTDOWN_GRACE_MS)
      timer.unref()
      server.close(() => {
        clearTimeout(timer)
        resolve()
      })
    })
    signaling?.close()
    enrollEvents?.close()
    const jobsClosed = exportJobs?.close() ?? Promise.resolve()
    detachAudit?.()
    detachAudit = null
    auditStore?.close()
    enroll?.close()
    forms?.close()
    await Promise.all([stopped, collab?.destroy(), jobsClosed])
    log.info('stopped', { port })
  }

  return {
    port,
    server,
    collab,
    signaling,
    enroll,
    forms,
    audit: auditStore,
    exportJobs,
    enrollEvents,
    urls,
    wsUrls: {
      collab: `${wsScheme}://<host>:${port}/collab`,
      signaling: `${wsScheme}://<host>:${port}/signaling`,
      enroll: `${wsScheme}://<host>:${port}/enroll-ws`,
    },
    stats() {
      return {
        collab: collab?.stats() ?? null,
        signaling: signaling?.stats() ?? null,
        enroll: enrollEvents?.stats() ?? null,
      }
    },
    close(): Promise<void> {
      closing ??= shutdown()
      return closing
    },
  }
}
