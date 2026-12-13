import { useCallback, useEffect, useRef, useState } from "react"
import { resolveBackend } from "@colanwrite/shared"
import { BrandMark } from "./BrandMark.tsx"
import { REPO_URL, SiteFooter } from "./SiteFooter.tsx"
import { classifyCandidate, summarizeCandidates, type CandidateInfo } from "../diagnostics.ts"
import { clientLog, type ClientLogEntry } from "../log.ts"
import { fetchServiceInfo, collabEnabled, signalingEnabled, type ServiceInfo, MODE_LABEL } from "../hooks/useBackendCapabilities.ts"

type ProbeState = "idle" | "running" | "ok" | "warn" | "fail" | "info"

interface ProbeResult {
  state: ProbeState
  detail: string
  ms?: number
  /** 原始错误摘要，只显示在检测日志里，便于反馈问题时定位 */
  error?: string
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

interface InfoProbe {
  result: ProbeResult
  info: ServiceInfo | null
}

async function probeInfo(origin: string): Promise<InfoProbe> {
  const start = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    const res = await fetch(origin + "/api/info", { cache: "no-store", signal: controller.signal })
    const ms = Math.round(performance.now() - start)
    if (!res.ok) {
      return { result: { state: "warn", detail: "旧服务端没有能力声明", ms }, info: null }
    }
    const info = await res.json().catch(() => null) as ServiceInfo | null
    if (!info || info.service !== "colanwrite" || typeof info.capabilities !== "object") {
      return { result: { state: "warn", detail: "能力声明格式不正确", ms }, info: null }
    }
    return {
      result: {
        state: "ok",
        detail: (MODE_LABEL[info.mode] ?? info.mode) + " · v" + info.version,
        ms,
      },
      info,
    }
  } catch (error) {
    return {
      result: {
        state: "warn",
        detail: "无法读取能力声明",
        ms: Math.round(performance.now() - start),
        error: error instanceof Error ? error.message : String(error),
      },
      info: null,
    }
  } finally {
    clearTimeout(timer)
  }
}

async function probeApi(origin: string): Promise<ProbeResult> {
  const start = performance.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    const res = await fetch(origin + "/api/health", { cache: "no-store", signal: controller.signal })
    const ms = Math.round(performance.now() - start)
    if (!res.ok) {
      return { state: "fail", detail: "HTTP " + res.status, ms, error: "HTTP " + res.status }
    }
    const body = await res.json().catch(() => null) as { ok?: unknown } | null
    if (body && body.ok === true) return { state: "ok", detail: "接口可达", ms }
    return {
      state: "warn",
      detail: "返回内容不是预期格式，可能不是协同服务",
      ms,
      error: "unexpected-body",
    }
  } catch (error) {
    return {
      state: "fail",
      detail: "无法访问（超时、证书或跨域限制）",
      ms: Math.round(performance.now() - start),
      error: error instanceof Error ? error.message : String(error),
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

    const finish = (state: ProbeState, detail: string, error?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket?.close() } catch { /* 已经关闭 */ }
      const result: ProbeResult = { state, detail, ms: Math.round(performance.now() - start) }
      if (error !== undefined) result.error = error
      resolve(result)
    }

    timer = window.setTimeout(() => finish("fail", "连接超时", "timeout"), 5000)

    try {
      socket = new WebSocket(url)
    } catch (error) {
      finish("fail", "无法创建 WebSocket", error instanceof Error ? error.message : String(error))
      return
    }

    socket.onopen = () => {
      if (!expectPong) {
        finish("ok", "WebSocket 已建立")
        return
      }
      try {
        socket?.send(JSON.stringify({ type: "ping" }))
      } catch (error) {
        finish("fail", "发送探测消息失败", error instanceof Error ? error.message : String(error))
      }
    }

    socket.onmessage = (event) => {
      if (expectPong && String(event.data).includes("pong")) {
        finish("ok", "信令已连通（ping/pong）")
      }
    }

    socket.onerror = () => finish("fail", "连接失败（证书、端口或路径）", "websocket-error")
    socket.onclose = (event) => finish(
      "fail",
      "连接被关闭",
      "close " + event.code + (event.reason ? " " + event.reason : "")
    )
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
  const [probeLogs, setProbeLogs] = useState<string[]>([])
  const [appLogs, setAppLogs] = useState<ClientLogEntry[]>(() => clientLog.snapshot())
  const [serviceInfo, setServiceInfo] = useState<ServiceInfo | null>(null)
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
    setAppLogs(clientLog.snapshot())
    return clientLog.subscribe(() => setAppLogs(clientLog.snapshot()))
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
    setServiceInfo(null)

    const lines: string[] = []
    const add = (message: string): void => {
      lines.push(new Date().toLocaleTimeString() + "  " + message)
      setProbeLogs(lines.slice())
    }
    add("开始检测，页面 " + location.origin)

    const target = resolveBackend()
    if (!target) {
      add("服务端地址无法解析")
      setApi({ state: "fail", detail: "服务端地址不合法" })
      setCollab({ state: "fail", detail: "无法确定服务端" })
      setSignaling({ state: "fail", detail: "无法确定服务端" })
    } else {
      add("服务端 " + target.origin + "（" + (SOURCE_TEXT[target.source] ?? target.source) + "）")
      const infoProbe = await probeInfo(target.origin)
      if (!alive()) return
      setServiceInfo(infoProbe.info)
      add("能力声明: " + infoProbe.result.detail +
        (infoProbe.result.error ? " · " + infoProbe.result.error : ""))
      const collabAllowed = collabEnabled(infoProbe.info)
      const signalingAllowed = signalingEnabled(infoProbe.info)
      const [apiResult, collabResult, signalingResult] = await Promise.all([
        probeApi(target.origin),
        collabAllowed
          ? probeWebSocket(target.wsOrigin + "/collab", false)
          : Promise.resolve<ProbeResult>({ state: "info", detail: "当前后端不提供协同服务（仅信令）" }),
        signalingAllowed
          ? probeWebSocket(target.wsOrigin + "/signaling", true)
          : Promise.resolve<ProbeResult>({ state: "info", detail: "当前后端不提供信令" }),
      ])
      if (!alive()) return
      setApi(apiResult)
      setCollab(collabResult)
      setSignaling(signalingResult)
      add("API /api/health: " + stateText(apiResult.state) + " · " + apiResult.detail +
        (apiResult.ms === undefined ? "" : " · " + apiResult.ms + " ms") +
        (apiResult.error ? " · " + apiResult.error : ""))
      add("协同 /collab: " + stateText(collabResult.state) + " · " + collabResult.detail +
        (collabResult.ms === undefined ? "" : " · " + collabResult.ms + " ms") +
        (collabResult.error ? " · " + collabResult.error : ""))
      add("信令 /signaling: " + stateText(signalingResult.state) + " · " + signalingResult.detail +
        (signalingResult.ms === undefined ? "" : " · " + signalingResult.ms + " ms") +
        (signalingResult.error ? " · " + signalingResult.error : ""))
    }

    const iceResult = await probeIce()
    if (!alive()) return
    setIce(iceResult.result)
    setCandidates(iceResult.candidates)
    const iceSummary = summarizeCandidates(iceResult.candidates)
    add("ICE 候选: " + stateText(iceResult.result.state) + " · " + iceResult.result.detail +
      " · host " + iceSummary.host + " / srflx " + iceSummary.srflx +
      " / relay " + iceSummary.relay + " / mDNS " + iceSummary.mdns +
      (iceResult.result.error ? " · " + iceResult.result.error : ""))
    add("检测完成")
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
  if (api.state === "fail" && backend && backend.source !== "same-origin") {
    tips.push("跨源后端若使用自签名证书，浏览器不会为后台请求弹证书页：先在「服务端」设置里打开一次后端地址并接受证书，或给后端配置受信任证书。")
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
    "服务能力: " + (serviceInfo
      ? serviceInfo.service + " v" + serviceInfo.version + " · " + serviceInfo.mode +
        " · collab=" + String(serviceInfo.capabilities.collab) +
        " signaling=" + String(serviceInfo.capabilities.signaling) +
        " rooms=" + String(serviceInfo.capabilities.rooms)
      : "未获取"),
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
    "检测日志:",
    ...probeLogs,
    "",
    "最近客户端日志:",
    ...appLogs.slice(-30).map((entry) =>
      new Date(entry.ts).toLocaleTimeString() + " " + entry.level.toUpperCase() +
      " [" + entry.scope + "] " + entry.message +
      (entry.detail ? " · " + entry.detail : "")
    ),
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
          <header className="panel-header"><h2>服务能力</h2></header>
          {serviceInfo ? (
            <>
              <dl className="probe-list">
                <ProbeRow label="服务" result={{ state: "info", detail: serviceInfo.service + " · v" + serviceInfo.version }} />
                <ProbeRow label="运行模式" result={{ state: "info", detail: MODE_LABEL[serviceInfo.mode] ?? serviceInfo.mode }} />
              </dl>
              <div className="capability-chips">
                {([
                  ["静态页", serviceInfo.capabilities.static],
                  ["协同", serviceInfo.capabilities.collab],
                  ["信令", serviceInfo.capabilities.signaling],
                  ["房间 API", serviceInfo.capabilities.rooms],
                  ["口令", serviceInfo.capabilities.roomPassword],
                  ["观察者", serviceInfo.capabilities.readonly],
                  ["持久化", serviceInfo.capabilities.persistence],
                ] as const).map(([label, enabled]) => (
                  <span key={label} className={"cap-chip " + (enabled ? "is-on" : "is-off")}>
                    {label}{enabled ? " ✓" : " —"}
                  </span>
                ))}
              </div>
              <p className="status-meta">能力来自 <code>/api/info</code></p>
            </>
          ) : (
            <p className="status-meta">未获取到能力声明（旧服务端或 /api/info 不可达），按完整能力处理。</p>
          )}
        </section>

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
        <summary>检测日志（{probeLogs.length} 条）</summary>
        <pre className="status-log">{probeLogs.join(String.fromCharCode(10)) || "尚未检测"}</pre>
      </details>

      <details className="status-report">
        <summary>最近客户端日志（{appLogs.length} 条）</summary>
        <pre className="status-log">
          {appLogs.slice(-60).map((entry) =>
            new Date(entry.ts).toLocaleTimeString() + " " + entry.level.toUpperCase() +
            " [" + entry.scope + "] " + entry.message +
            (entry.detail ? " · " + entry.detail : "")
          ).join(String.fromCharCode(10)) || "暂无"}
        </pre>
      </details>

      <details className="status-report">
        <summary>诊断报告（可手动复制）</summary>
        <textarea readOnly value={report} rows={16} aria-label="诊断报告" />
      </details>

      <SiteFooter />
    </div>
  )
}
