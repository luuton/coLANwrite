/**
 * WebSocket per-message-deflate（RFC 7692）压缩配置。
 *
 * 三个 WebSocket 端点（/collab、/signaling、/enroll-ws）共用同一组参数。
 * 浏览器与 Node `ws` 客户端默认都会协商 permessage-deflate；服务端显式启用后，
 * 大文档同步帧会压缩传输，小消息（ping、信令、小增量）保持明文以节省 CPU。
 */
export const WS_COMPRESSION_THRESHOLD = 1024
export const WS_COMPRESSION_CONCURRENCY_LIMIT = 10

const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no', 'disabled'])

/** 是否启用压缩：默认开启；环境变量 `WS_COMPRESSION=0|false|off|no|disabled` 可关闭。 */
export function wsCompressionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env['WS_COMPRESSION']?.trim().toLowerCase()
  if (!raw) return true
  return !DISABLED_VALUES.has(raw)
}

export interface WsCompressionServerOptions {
  perMessageDeflate:
    | false
    | {
        /** 小于此字节数的消息不压缩 */
        threshold: number
        /** 双向每帧独立压缩上下文：降低长连接内存与跨消息压缩侧信道风险 */
        clientNoContextTakeover: boolean
        serverNoContextTakeover: boolean
        /** 并发 zlib 操作上限，防止大量连接同时压缩耗尽 CPU */
        concurrencyLimit: number
      }
}

export function wsCompressionOptions(enabled: boolean = wsCompressionEnabled()): WsCompressionServerOptions {
  if (!enabled) return { perMessageDeflate: false }
  return {
    perMessageDeflate: {
      threshold: WS_COMPRESSION_THRESHOLD,
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
      concurrencyLimit: WS_COMPRESSION_CONCURRENCY_LIMIT,
    },
  }
}
