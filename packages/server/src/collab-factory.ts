import { Server } from '@hocuspocus/server'
import * as Y from 'yjs'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DATA_DIR = join(HERE, '..', 'data')

export interface CollabOptions {
  /** Hocuspocus 监听的内部端口（只绑 127.0.0.1，对外由 TLS 服务暴露） */
  internalPort?: number
  /** 是否把文档落盘，默认开启：服务端重启后可从磁盘恢复（文档 §7.3） */
  persist?: boolean
  /** 只读房间判定：返回 true 表示该连接不允许写 */
  isReadOnly?: (documentName: string, token: string) => boolean
}

/**
 * 创建 Hocuspocus 实例。
 * 注意：Hocuspocus 内部自建 http.createServer，没有 HTTPS 选项，
 * 所以这里只让它绑在 127.0.0.1 的内部端口上，
 * 由 tls 服务把 request / upgrade 转发进来（文档 §5.5）。
 */
export async function createCollaboration(opts: CollabOptions = {}) {
  const persist = opts.persist ?? true
  if (persist && !existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true })

  const fileOf = (name: string): string =>
    join(DATA_DIR, `${encodeURIComponent(name)}.ydoc`)

  const instance = new Server({
    port: opts.internalPort ?? 0,
    address: '127.0.0.1',
    quiet: true,
    // 落盘节流：100ms 内的多次修改合并写一次，最多拖 500ms
    debounce: 100,
    maxDebounce: 500,

    async onLoadDocument({ documentName, document }) {
      if (!persist) return
      const file = fileOf(documentName)
      if (!existsSync(file)) return
      try {
        Y.applyUpdate(document, new Uint8Array(readFileSync(file)))
      } catch (e) {
        console.error(`[collab] 读取文档失败 ${documentName}:`, e)
      }
    },

    async onStoreDocument({ documentName, document }) {
      if (!persist) return
      const file = fileOf(documentName)
      try {
        writeFileSync(file, Y.encodeStateAsUpdate(document))
      } catch (e) {
        console.error(`[collab] 写入文档失败 ${documentName}:`, e)
      }
    },

    async onAuthenticate({ documentName, token }) {
      // 简化策略：token 形如 "ro" 表示只读观察者（文档 F12）
      // 真正的鉴权在扩展时接入，这里保证接口存在且行为可预测。
      if (opts.isReadOnly?.(documentName, token)) {
        return { readOnly: true }
      }
      return {}
    },
  })

  // Hocuspocus 内部会自建 http 服务；这里让它绑在内网回环的随机端口，
  // 对外一律由 stack 的 TLS 服务转发，避免额外暴露一个明文端口。
  await instance.listen()

  return {
    instance,
    /** 转发普通 HTTP 请求 */
    requestHandler: instance.requestHandler,
    /** 转发 upgrade 事件 */
    handleUpgrade(req: any, socket: any, head: Buffer): void {
      instance.httpServer.emit('upgrade', req, socket, head)
    },
    async destroy(): Promise<void> {
      await instance.destroy()
    },
    stats(): { documents: number } {
      return { documents: instance.hocuspocus.getDocumentsCount() }
    },
  }
}
