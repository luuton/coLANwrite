import * as Y from 'yjs'

/**
 * 版本历史记录与回放。
 *
 * 原理：Yjs 每次修改都会产生一个增量 update（几十字节）。
 * 按顺序把这些 update 应用到一份空白文档，就能重建任意时刻的文档状态。
 * 实测：6238 字文档插入 1 个字约 22 字节，5 次段落插入共 288 字节。
 *
 * 内存控制：超过上限时，把最早的若干条合并成一个基线（Y.mergeUpdates 无损），
 * 既限制条数又不丢失回放能力。
 */

export type UpdateOrigin = 'local' | 'remote'

export interface HistoryEntry {
  /** 递增序号，从 1 开始 */
  seq: number
  /** 记录时间（毫秒） */
  t: number
  /** 该 update 的字节数 */
  bytes: number
  origin: UpdateOrigin
  update: Uint8Array
}

export interface HistoryRecorderOptions {
  /** 最多保留多少条增量记录，超出的合并进基线 */
  maxEntries?: number
  /** 判定为远端的 origin 标记 */
  remoteOrigin?: unknown
}

/**
 * 增量记录器。
 * 只负责收集，不做渲染——回放由 replay() 完成。
 */
export class HistoryRecorder {
  private readonly maxEntries: number
  private readonly remoteOrigin: unknown
  private entries: HistoryEntry[] = []
  /** 被裁掉的旧记录的合并结果，回放时作为起点 */
  private baseline: Uint8Array | null = null
  private seq = 0

  constructor(opts: HistoryRecorderOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? 5000)
    this.remoteOrigin = opts.remoteOrigin ?? 'remote'
  }

  /** 当前保留的增量条数（不含基线） */
  get size(): number {
    return this.entries.length
  }

  /** 是否有被裁剪成基线的历史 */
  get hasBaseline(): boolean {
    return this.baseline !== null
  }

  /** 记录一条增量。返回 null 表示该 update 为空、被忽略 */
  record(update: Uint8Array, origin: unknown): HistoryEntry | null {
    if (update.length === 0) return null

    const entry: HistoryEntry = {
      seq: ++this.seq,
      t: Date.now(),
      bytes: update.length,
      origin: origin === this.remoteOrigin ? 'remote' : 'local',
      update,
    }
    this.entries.push(entry)
    this.trim()
    return entry
  }

  /** 只读快照，避免外部直接改动内部数组 */
  snapshot(): readonly HistoryEntry[] {
    return this.entries.slice()
  }

  clear(): void {
    this.entries = []
    this.baseline = null
    this.seq = 0
  }

  /**
   * 超出上限时，把最早的若干条合并进基线。
   * 用 Y.mergeUpdates 而不是简单丢弃，保证回放结果仍然正确。
   */
  private trim(): void {
    if (this.entries.length <= this.maxEntries) return

    const overflow = this.entries.length - this.maxEntries
    const dropped = this.entries.splice(0, overflow)
    const parts = this.baseline ? [this.baseline, ...dropped.map((e) => e.update)] : dropped.map((e) => e.update)

    try {
      this.baseline = Y.mergeUpdates(parts)
    } catch {
      // 合并失败（极端情况）时退化为丢弃，至少不会崩
      console.warn('[history] 基线合并失败，已退化为丢弃')
      this.baseline = null
    }
  }

  /**
   * 回放到指定位置。
   *
   * @param toSeq 目标序号；省略表示回放到最后
   * @param opts.fragmentName TipTap 使用的 XmlFragment 名，默认 'default'
   * @returns 该时刻的文档副本与纯文本快照
   */
  replay(
    toSeq?: number,
    opts: { fragmentName?: string } = {}
  ): { doc: Y.Doc; text: string; xmlLength: number; at: HistoryEntry | null } {
    const target = toSeq ?? Infinity
    const doc = new Y.Doc()

    if (this.baseline) {
      try { Y.applyUpdate(doc, this.baseline) } catch { console.warn('[history] 基线损坏，回放从空文档开始') }
    }

    let at: HistoryEntry | null = null
    for (const e of this.entries) {
      if (e.seq > target) break
      try {
        Y.applyUpdate(doc, e.update)
        at = e
      } catch {
        // 单条损坏不影响后续，继续尝试
        console.warn('[history] 跳过损坏的历史帧', e.seq)
      }
    }

    const fragment = doc.getXmlFragment(opts.fragmentName ?? 'default')
    return {
      doc,
      text: xmlToText(fragment.toString()),
      xmlLength: fragment.length,
      at,
    }
  }

  /** 轻量元数据列表，用于时间轴；不逐帧重建文本（大文档下避免 O(帧数 × 字数)） */
  frameMetas(): HistoryFrameMeta[] {
    return this.entries.map((e) => ({
      seq: e.seq,
      t: e.t,
      bytes: e.bytes,
      origin: e.origin,
    }))
  }

  /** 逐帧元数据（兼容命名）：与 frameMetas() 相同，不包含文本 */
  frames(): HistoryFrameMeta[] {
    return this.frameMetas()
  }

  /**
   * 按需重建单帧文本与结构长度：只回放到指定 seq，不计算其它帧。
   * 目标序号不存在（早于首条或落在被跳过/损坏的帧）时返回 null。
   */
  frameAt(seq: number, opts: { fragmentName?: string } = {}): HistoryFrame | null {
    const { doc, text, xmlLength, at } = this.replay(seq, opts)
    doc.destroy()
    if (!at || at.seq !== seq) return null
    return {
      seq: at.seq,
      t: at.t,
      bytes: at.bytes,
      origin: at.origin,
      text,
      xmlLength,
    }
  }
}

/**
 * 时间轴采样：帧数不超过 maxPoints 时原样返回；否则在首尾之间均匀采样，
 * 始终保留第一帧与最后一帧（用于“恢复到最新”）。纯函数，不修改输入。
 */
export function sampleHistoryFrames<T>(frames: readonly T[], maxPoints = 200): T[] {
  if (maxPoints < 1) return []
  if (frames.length <= maxPoints) return frames.slice()
  if (maxPoints === 1) return [frames[frames.length - 1]!]
  const out: T[] = []
  const step = (frames.length - 1) / (maxPoints - 1)
  for (let i = 0; i < maxPoints; i++) {
    const index = Math.round(i * step)
    if (out.length === 0 || out[out.length - 1] !== frames[index]) out.push(frames[index]!)
  }
  return out
}

export interface HistoryFrameMeta {
  seq: number
  t: number
  bytes: number
  origin: UpdateOrigin
}

export interface HistoryFrame extends HistoryFrameMeta {
  text: string
  xmlLength: number
}

/**
 * 从 Y.XmlFragment 的字符串表示中提取纯文本。
 *
 * Y.XmlFragment.toString() 返回形如 <paragraph>文本</paragraph> 的串，
 * 这里去掉标签与属性，保留可读文本用于时间轴预览。
 */
export function xmlToText(xml: string): string {
  if (!xml) return ''
  return xml
    // 段落/标题等块级元素的结束标记转为换行，保留段落感
    .replace(/<\/(paragraph|heading|listItem|blockquote|codeBlock|horizontalRule)>/g, '\n')
    .replace(/<[^>]*>/g, '')
    // Yjs 的 XML 串会转义实体
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
