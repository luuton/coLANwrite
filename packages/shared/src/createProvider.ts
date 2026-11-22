import * as Y from 'yjs'
import type { CollabMode, CollabProvider, CreateProviderOptions } from './types.ts'
import { WsProvider } from './provider/ws.ts'
import { P2pProvider } from './provider/p2p.ts'

/**
 * 全项目唯一的协作入口。
 *
 * 前端在两种模式之间切换时只需要换 mode，上层编辑器、UI、存储都不需要改动。
 * 同一个 Y.Doc 可以跨模式复用：切换时会保留本地 CRDT 状态（实测验证）。
 */
export function createProvider(
  mode: CollabMode,
  doc: Y.Doc,
  opts: CreateProviderOptions
): CollabProvider {
  switch (mode) {
    case 'ws':
      return new WsProvider(doc, opts)
    case 'p2p':
      return new P2pProvider(doc, opts)
    default: {
      const never: never = mode
      throw new Error(`未知的协作模式: ${String(never)}`)
    }
  }
}

export { WsProvider } from './provider/ws.ts'
export { P2pProvider } from './provider/p2p.ts'
