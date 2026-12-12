/**
 * 连接诊断的纯逻辑。
 *
 * 浏览器侧负责收集数据，这里只做解析与汇总，便于单元测试。
 */

export type CandidateKind = 'host' | 'srflx' | 'relay' | 'other'

export interface CandidateInfo {
  raw: string
  kind: CandidateKind
  /** 候选地址；0.0.0.0 视为无效 */
  address: string | null
  /** 是否被浏览器 mDNS 混淆成 xxxx.local */
  mdns: boolean
}

export interface CandidateSummary {
  total: number
  host: number
  srflx: number
  relay: number
  mdns: number
  /** 可用于局域网直连的地址（host、非 mDNS、非 0.0.0.0） */
  lan: string[]
}

/**
 * 解析 SDP 中的单条 ICE 候选。
 *
 * 形如：
 *   candidate:842163049 1 udp 1677729535 192.168.1.5 54321 typ host ...
 *   candidate:1 1 udp 1677729535 abc123.local 50000 typ host ...
 */
export function classifyCandidate(raw: string): CandidateInfo {
  const parts = raw.trim().split(/\s+/)
  const typIndex = parts.indexOf('typ')
  const kindRaw = typIndex >= 0 ? parts[typIndex + 1] : undefined
  const kind: CandidateKind =
    kindRaw === 'host' || kindRaw === 'srflx' || kindRaw === 'relay' ? kindRaw : 'other'

  const rawAddress = parts[4]
  const address = rawAddress && rawAddress !== '0.0.0.0' ? rawAddress : null

  return {
    raw,
    kind,
    address,
    mdns: address !== null && /\.local$/i.test(address),
  }
}

export function summarizeCandidates(list: CandidateInfo[]): CandidateSummary {
  const lan = [
    ...new Set(
      list
        .filter((c) => c.kind === 'host' && c.address !== null && !c.mdns)
        .map((c) => c.address as string)
    ),
  ]

  return {
    total: list.length,
    host: list.filter((c) => c.kind === 'host').length,
    srflx: list.filter((c) => c.kind === 'srflx').length,
    relay: list.filter((c) => c.kind === 'relay').length,
    mdns: list.filter((c) => c.mdns).length,
    lan,
  }
}
