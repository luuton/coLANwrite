import { useCallback, useEffect, useRef, useState } from "react"
import { resolveBackend } from "@colanwrite/shared"
import { BrandMark } from "./BrandMark.tsx"
import { REPO_URL, SiteFooter } from "./SiteFooter.tsx"
import { classifyCandidate, summarizeCandidates, type CandidateInfo } from "../diagnostics.ts"

type ProbeState = "idle" | "running" | "ok" | "warn" | "fail" | "info"

interface ProbeResult {
  state: ProbeState
  detail: string
  ms?: number
}

const IDLE: ProbeResult = { state: "idle", detail: "待检测" }
const RUNNING = (detail: string): ProbeResult => ({ state: "running", detail })

const SOURCE_TEXT: Record<string, string> = {
  query: "链接参数 ?server=",
  stored: "本机保存",
  "same-origin": "与页面同源",
}

function stateText(state: ProbeState): string {
  switch (state) {
    case "ok": return "通过"
    case "warn": return "注意"
    case "fail": return "失败"
    case "running": return "检测中"
    case "info": return "信息"
    default: return "待检测"
  }
}

async function probeApi(origin: string): Promise<ProbeResult> {
  const start = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    const res = await fetch(origin + "/api/health", { cache: "no-store", signal: controller.signal })
    const ms = Math.round(performance.now() - start)
    if (!res.ok) return { state: "fail", detail: "HTTP " + res.status, ms }
    const body = await res.json().catch(() => null) as { ok?: unknown } | null
    if (body && body.ok === true) return { state: "ok", detail: "接口可达", ms }
    return { state: "warn", detail: "返回内容不是预期格式，可能不是协同服务", ms }
  } catch {
    return {
      state: "fail",
      detail: "无法访问（超时、证书或跨域限制）",
      ms: Math.round(performance.now() - start),
    }
  } finally {
    clearTimeout(timer)
  }
}

function probeWebSocket(url: string, expectPong: boolean): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const start = performance.now()
    let settled = false
    let socket: WebSocket | null = null
    let timer = 0

    const finish = (state: ProbeState, detail: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket?.close() } catch { /* 已经关闭 */ }
      resolve({ state, detail, ms: Math.round(performance.now() - start) })
    }

    timer = window.setTimeout(() => finish("fail", "连接超时"), 5000)

    try {
      socket = new WebSocket(url)
    } catch {
      finish("fail", "无法创建 WebSocket")
      return
    }

    socket.onopen = () => {
      if (!expectPong) {
        finish("ok", "WebSocket 已建立")
        return
      }
      try {
        socket?.send(JSON.stringify({ type: "ping" }))
      } catch {
        finish("fail", "发送探测消息失败")
      }
    }

    socket.onmessage = (event) => {
      if (expectPong && String(event.data).includes("pong")) {
        finish("ok", "信令已连通（ping/pong）")
      }
    }

    socket.onerror = () => finish("fail", "连接失败（证书、端口或路径）")
    socket.onclose = () => finish("fail", "连接被关闭")
  })
}

interface IceProbe {
  result: ProbeResult
  candidates: CandidateInfo[]
}

function probeIce(): Promise<IceProbe> {
  if (typeof RTCPeerConnection === "undefined") {
    return Promise.resolve({
      result: { state: "fail", detail: "浏览器不支持 WebRTC" },
      candidates: [],
    })
  }

  const start = performance.now()
  return new Promise((resolve) => {
    const pc = new RTCPeerConnection({ iceServers: [] })
    const raws: string[] = []
    let done = false

    const finish = (): void => {
      if (done) return
      done = true
      try { pc.close() } catch { /* ignore */ }

      const candidates = raws.map(classifyCandidate)
      const summary = summarizeCandidates(candidates)
      let result: ProbeResult

      if (summary.total === 0) {
        result = { state: "fail", detail: "没有收集到候选地址" }
      } else if (summary.lan.length > 0) {
        result = { state: "ok", detail: "发现 " + summary.lan.length + " 个可用局域网地址" }
      } else if (summary.mdns > 0) {
        result = { state: "warn", detail: "候选地址被 mDNS 混淆为 .local，跨设备可能无法直连" }
      } else {
        result = { state: "warn", detail: "仅收集到 " + summary.total + " 个候选，未见局域网地址" }
      }

      resolve({
        result: { ...result, ms: Math.round(performance.now() - start) },
        candidates,
      })
    }

    pc.onicecandidate = (event) => {
      if (!event.candidate) {
        finish()
        return
      }
      raws.push(event.candidate.candidate)
    }

    try {
      pc.createDataChannel("probe")
      pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(finish)
    } catch {
      finish()
      return
    }

    window.setTimeout(finish, 4000)
  })
}

function readStoredMode(): string {
  try {
    const saved = localStorage.getItem("colanwrite:mode")
    if (saved === "p2p" || saved === "ws") return saved
  } catch { /* ignore */ }
  return "ws"
}

function ProbeRow({ label, result }: { label: string; result: ProbeResult }) {
  return (
    <div className="probe-row">
      <span className="probe-label">{label}</span>
      <span className={"probe-badge is-" + result.state}>{stateText(result.state)}</span>
      <span className="probe-detail">{result.detail}</span>
      {result.ms !== undefined && <span className="probe-ms">{result.ms} ms</span>}
    </div>
  )
}

export function StatusPage() {
  useEffect(() => {
    document.title = "连接诊断 · coLANwrite"
  }, [])

  const [running, setRunning] = useState(false)
  const [api, setApi] = useState<ProbeResult>(IDLE)
  const [collab, setCollab] = useState<ProbeResult>(IDLE)
  const [signaling, setSignaling] = useState<ProbeResult>(IDLE)
  const [ice, setIce] = useState<ProbeResult>(IDLE)
  const [candidates, setCandidates] = useState<CandidateInfo[]>([])
  const [sw, setSw] = useState<ProbeResult>(RUNNING("读取注册状态…"))
  const [online, setOnline] = useState<boolean>(() => navigator.onLine)
  const [checkedAt, setCheckedAt] = useState<number | null>(null)
  const [feedback, setFeedback] = useState("")
  const runId = useRef(0)

  const backend = resolveBackend()

  useEffect(() => {
    if (!("serviceWorker" in navigator)) {
      setSw({ state: "warn", detail: "浏览器不支持 Service Worker" })
      return
    }
    let alive = true
    navigator.serviceWorker.getRegistration()
      .then((reg) => {
        if (!alive) return
        setSw(reg && reg.active
          ? { state: "ok", detail: "页面壳已缓存，可离线打开" }
          : { state: "warn", detail: "尚未注册（首次访问、非 HTTPS 或证书未信任）" })
      })
      .catch(() => {
        if (alive) setSw({ state: "warn", detail: "读取注册状态失败" })
      })
    return () => { alive = false }
  }, [])

  useEffect(() => {
    const update = (): void => setOnline(navigator.onLine)
    window.addEventListener("online", update)
    window.addEventListener("offline", update)
    return () => {
      window.removeEventListener("online", update)
      window.removeEventListener("offline", update)
    }
  }, [])

  const runAll = useCallback(async () => {
    const id = ++runId.current
    const alive = (): boolean => runId.current === id

    setRunning(true)
    setFeedback("")
    setCheckedAt(Date.now())
    setApi(RUNNING("检测中…"))
    setCollab(RUNNING("检测中…"))
    setSignaling(RUNNING("检测中…"))
    setIce(RUNNING("收集候选地址…"))
    setCandidates([])

    const target = resolveBackend()
    if (!target) {
      setApi({ state: "fail", detail: "服务端地址不合法" })
      setCollab({ state: "fail", detail: "无法确定服务端" })
      setSignaling({ state: "fail", detail: "无法确定服务端" })
    } else {
      const [apiResult, collabResult, signalingResult] = await Promise.all([
        probeApi(target.origin),
        probeWebSocket(target.wsOrigin + "/collab", false),
        probeWebSocket(target.wsOrigin + "/signaling", true),
      ])
      if (!alive()) return
      setApi(apiResult)
      setCollab(collabResult)
      setSignaling(signalingResult)
    }

    const iceResult = await probeIce()
    if (!alive()) return
    setIce(iceResult.result)
    setCandidates(iceResult.candidates)
    setRunning(false)
  }, [])

  useEffect(() => { void runAll() }, [runAll])

  const secure: ProbeResult = window.isSecureContext
    ? { state: "ok", detail: "HTTPS / localhost，可注册 Service Worker" }
    : { state: "warn", detail: "非 HTTPS：Service Worker、剪贴板不可用；WebRTC 数据仍可用" }

  const rtc: ProbeResult = typeof RTCPeerConnection !== "undefined"
    ? { state: "ok", detail: "支持 WebRTC" }
    : { state: "fail", detail: "不支持 WebRTC，无法使用 P2P 模式" }

  const idb: ProbeResult = "indexedDB" in window
    ? { state: "ok", detail: "可用，离线内容可保存在本机" }
    : { state: "warn", detail: "不可用，刷新后可能丢失本地内容" }

  const clipboard: ProbeResult = typeof navigator.clipboard !== "undefined" && window.isSecureContext
    ? { state: "ok", detail: "可用" }
    : { state: "warn", detail: "不可用（需要 HTTPS 与浏览器授权）" }

  const onlineResult: ProbeResult = online
    ? { state: "ok", detail: "浏览器认为当前在线" }
    : { state: "warn", detail: "浏览器认为当前离线，恢复网络后会自动合并" }

  const results = [secure, rtc, sw, idb, api, collab, signaling, ice]
  const failCount = results.filter((r) => r.state === "fail").length
  const warnCount = results.filter((r) => r.state === "warn").length
  const runningAny = [api, collab, signaling, ice].some((r) => r.state === "running")

  const overall = runningAny
    ? { state: "info", title: "正在检测…", detail: "通常 5 秒内完成，期间可以继续使用其他页面。" }
    : failCount > 0
      ? { state: "fail", title: "发现 " + failCount + " 项失败", detail: "按下方提示逐项排查，也可以复制报告反馈。" }
      : warnCount > 0
        ? { state: "warn", title: "有 " + warnCount + " 项需要注意", detail: "基础连接可用，但部分能力受限。" }
        : { state: "ok", title: "连接正常", detail: "页面、服务端、协同与 P2P 能力均未发现明显问题。" }

  const params = new URLSearchParams(location.search)
  const modeParam = params.get("mode")
  const mode = modeParam === "p2p" || modeParam === "ws" ? modeParam : readStoredMode()
  const room = (params.get("room") ?? "").toUpperCase()
  const observe = params.get("observe") === "1"

  const summary = summarizeCandidates(candidates)

  const tips: string[] = []
  if (!window.isSecureContext) {
    tips.push("使用 HTTPS 或 localhost 打开，否则 Service Worker、剪贴板和部分能力不可用。")
  }
  if (api.state === "fail") {
    tips.push("先在主机本机打开 /api/health；本机能通而其他设备不通时，检查地址、端口、证书与防火墙。")
  }
  if (api.state === "ok" && collab.state === "fail") {
    tips.push("接口可达但协同通道失败：确认主机运行的是完整服务，而不是只提供静态页面。")
  }
  if (signaling.state === "fail") {
    tips.push("P2P 依赖信令服务；只使用服务器模式时可以忽略这一项。")
  }
  if (summary.mdns > 0) {
    tips.push("浏览器隐藏了本地 IP（.local）：用项目自带的 open:p2p 启动参数打开浏览器，或改用服务器模式。")
  }
  if (backend && backend.source !== "same-origin") {
    tips.push("当前服务端不是页面同源地址，请确认它就是你要连接的那台主机。")
  }
  if (tips.length === 0 && !runningAny) {
    tips.push("未发现明显问题。若仍未同步，查看使用指南的「显示已同步，但看不到对方的内容」。")
  }

  const report = [
    "coLANwrite 连接诊断",
    "时间: " + (checkedAt ? new Date(checkedAt).toLocaleString() : "未检测"),
    "页面: " + location.href,
    "后端: " + (backend ? backend.origin + "（来源：" + (SOURCE_TEXT[backend.source] ?? backend.source) + "）" : "无法解析"),
    "模式: " + (mode === "p2p" ? "P2P 直连" : "服务器模式") + (room ? "，房间 " + room : ""),
    "",
    "安全上下文: " + stateText(secure.state) + " - " + secure.detail,
    "WebRTC: " + stateText(rtc.state) + " - " + rtc.detail,
    "Service Worker: " + stateText(sw.state) + " - " + sw.detail,
    "IndexedDB: " + stateText(idb.state) + " - " + idb.detail,
    "在线状态: " + stateText(onlineResult.state) + " - " + onlineResult.detail,
    "API /api/health: " + stateText(api.state) + " - " + api.detail + (api.ms === undefined ? "" : " (" + api.ms + " ms)"),
    "协同 /collab: " + stateText(collab.state) + " - " + collab.detail + (collab.ms === undefined ? "" : " (" + collab.ms + " ms)"),
    "信令 /signaling: " + stateText(signaling.state) + " - " + signaling.detail + (signaling.ms === undefined ? "" : " (" + signaling.ms + " ms)"),
    "ICE 候选: " + stateText(ice.state) + " - " + ice.detail,
    "  总数 " + summary.total + "，host " + summary.host + "，srflx " + summary.srflx + "，relay " + summary.relay + "，mDNS " + summary.mdns,
    "  可用局域网地址: " + (summary.lan.length ? summary.lan.join(", ") : "无"),
    "",
    "UA: " + navigator.userAgent,
  ].join("\n")

  const copyReport = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(report)
      setFeedback("报告已复制")
    } catch {
      setFeedback("复制失败，请从下方文本框手动复制")
    }
  }

  return (
    <div className="status-page">
      <header className="guide-header">
        <a className="guide-home" href="/">
          <BrandMark size={22} />
          <span>coLANwrite</span>
        </a>
        <div className="status-header-actions">
          <a className="header-repo" href="/guide">使用指南</a>
          <a className="header-repo" href={REPO_URL} target="_blank" rel="noreferrer noopener">
            GitHub <span aria-hidden="true">↗</span>
          </a>
        </div>
      </header>

      <section className="status-hero">
        <p className="guide-eyebrow">连接诊断</p>
        <h1>检查页面、服务端与 P2P 是否真的连通</h1>
        <p className="status-lead">
          诊断只在当前浏览器本地进行，不会上传内容或口令。修改服务端地址后，重新检测即可。
        </p>
        <div className="status-actions">
          <button type="button" className="btn-primary" onClick={() => void runAll()} disabled={running}>
            {running ? "检测中…" : "重新检测"}
          </button>
          <button type="button" className="btn-secondary" onClick={() => void copyReport()}>
            复制报告
          </button>
          <a className="btn-ghost status-tips-link" href="/guide#faq">查看常见问题</a>
        </div>
        {feedback && <p className="status-feedback" role="status">{feedback}</p>}
      </section>

      <div className={"status-summary is-" + overall.state}>
        <strong>{overall.title}</strong>
        <span>{overall.detail}</span>
      </div>

      <div className="status-grid">
        <section className="status-card">
          <header className="panel-header"><h2>页面与环境</h2></header>
          <dl className="probe-list">
            <ProbeRow label="安全上下文" result={secure} />
            <ProbeRow label="WebRTC" result={rtc} />
            <ProbeRow label="Service Worker" result={sw} />
            <ProbeRow label="IndexedDB" result={idb} />
            <ProbeRow label="剪贴板" result={clipboard} />
            <ProbeRow label="在线状态" result={onlineResult} />
          </dl>
          <p className="status-meta">页面来源：{location.origin}</p>
        </section>

        <section className="status-card">
          <header className="panel-header"><h2>服务端</h2></header>
          <dl className="probe-list">
            <ProbeRow
              label="地址解析"
              result={backend
                ? { state: "ok", detail: backend.origin + "（" + (SOURCE_TEXT[backend.source] ?? backend.source) + "）" }
                : { state: "fail", detail: "地址不合法，请回到大厅检查服务端设置" }}
            />
            <ProbeRow label="接口 /api/health" result={api} />
            <ProbeRow label="协同 /collab" result={collab} />
            <ProbeRow label="信令 /signaling" result={signaling} />
          </dl>
          <p className="status-meta">
            协同通道只验证 WebSocket 能否建立，不包含房间口令鉴权。
          </p>
        </section>

        <section className="status-card status-card-wide">
          <header className="panel-header"><h2>P2P 候选地址</h2></header>
          <dl className="probe-list">
            <ProbeRow label="ICE 收集" result={ice} />
          </dl>
          <p className="status-meta">
            共 {summary.total} 个候选，host {summary.host}，srflx {summary.srflx}，relay {summary.relay}，mDNS {summary.mdns}
            {summary.lan.length > 0 && "；可用局域网地址：" + summary.lan.join("、")}
          </p>
          {candidates.length > 0 ? (
            <pre className="status-candidates">
              {candidates.map((c) => c.kind + "  " + (c.address ?? "(无地址)") + (c.mdns ? "  (mDNS)" : "")).join("\n")}
            </pre>
          ) : (
            <p className="status-meta">没有候选地址。若使用 P2P，请检查浏览器是否允许 WebRTC。</p>
          )}
        </section>

        <section className="status-card">
          <header className="panel-header"><h2>当前会话</h2></header>
          <dl className="probe-list">
            <ProbeRow label="协作模式" result={{ state: "info", detail: mode === "p2p" ? "P2P 直连" : "服务器模式" }} />
            <ProbeRow label="房间" result={{ state: "info", detail: room || "未指定（回到大厅加入房间）" }} />
            <ProbeRow label="身份" result={{ state: "info", detail: observe ? "观察者（只读）" : "编辑者" }} />
          </dl>
          <p className="status-meta">
            房间、模式与身份来自当前链接和本机设置，不会包含口令。
          </p>
        </section>

        <section className="status-card">
          <header className="panel-header"><h2>排查建议</h2></header>
          <ul className="status-tips">
            {tips.map((tip) => <li key={tip}>{tip}</li>)}
          </ul>
          <p className="status-meta">
            更多说明见 <a href="/guide#faq">使用指南 · 常见问题</a>。
          </p>
        </section>
      </div>

      <details className="status-report">
        <summary>诊断报告（可手动复制）</summary>
        <textarea readOnly value={report} rows={16} aria-label="诊断报告" />
      </details>

      <SiteFooter />
    </div>
  )
}
