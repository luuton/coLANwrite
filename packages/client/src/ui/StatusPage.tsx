import { useCallback, useEffect, useRef, useState } from "react"
import { resolveBackend } from "@colanwrite/shared"
import { Icon } from "./LobbyIcons.tsx"
import { ReferenceHeader } from "./ReferenceHeader.tsx"
import { SiteFooter } from "./SiteFooter.tsx"
import { classifyCandidate, summarizeCandidates, type CandidateInfo } from "../diagnostics.ts"
import { clientLog, type ClientLogEntry } from "../log.ts"
import { connectionAdvice, probeServer, type ProbeResult, type ProbeState } from "../api/connectionProbe.ts"
import { type ServiceInfo, MODE_LABEL } from "../hooks/useBackendCapabilities.ts"
import { copyText } from "./clipboard.ts"
import { withBackendQuery } from "./navigation.ts"

const IDLE: ProbeResult = { state: "idle", detail: "待检测" }
const RUNNING = (detail: string): ProbeResult => ({ state: "running", detail })

const SOURCE_TEXT: Record<string, string> = {
  query: "来自邀请链接",
  stored: "已保存",
  "same-origin": "与当前页面相同",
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

interface IceProbe {
  result: ProbeResult
  candidates: CandidateInfo[]
}

function probeIce(): Promise<IceProbe> {
  if (typeof RTCPeerConnection === "undefined") {
    return Promise.resolve({
      result: { state: "fail", detail: "浏览器不支持 P2P 直连" },
      candidates: [],
    })
  }

  const start = performance.now()
  return new Promise((resolve) => {
    let pc: RTCPeerConnection
    try { pc = new RTCPeerConnection({ iceServers: [] }) }
    catch {
      resolve({ result: { state: "fail", detail: "浏览器无法开启 P2P 直连" }, candidates: [] })
      return
    }
    const raws: string[] = []
    let done = false

    const timer = window.setTimeout(() => finish(), 4000)
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { pc.close() } catch { /* ignore */ }

      const candidates = raws.map(classifyCandidate)
      const summary = summarizeCandidates(candidates)
      let result: ProbeResult

      if (summary.total === 0) {
        result = { state: "fail", detail: "没有找到可用的连接地址" }
      } else if (summary.lan.length > 0) {
        result = { state: "ok", detail: "找到 " + summary.lan.length + " 个可用局域网地址" }
      } else if (summary.mdns > 0) {
        result = { state: "warn", detail: "部分局域网地址被浏览器隐藏，跨设备可能无法直连" }
      } else {
        result = { state: "warn", detail: "仅找到 " + summary.total + " 个连接地址，未找到局域网地址" }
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
      <dt className="probe-label">{label}</dt>
      <dd className={"probe-badge is-" + result.state}>{stateText(result.state)}</dd>
      <dd className="probe-detail">{result.detail}</dd>
      {result.ms !== undefined && <dd className="probe-ms">{result.ms} ms</dd>}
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
  const probe = useRef<AbortController | null>(null)

  const backend = resolveBackend()

  useEffect(() => {
    if (!("serviceWorker" in navigator)) {
      setSw({ state: "warn", detail: "浏览器不支持离线缓存" })
      return
    }
    let alive = true
    navigator.serviceWorker.getRegistration()
      .then((reg) => {
        if (!alive) return
        setSw(reg && reg.active
          ? { state: "ok", detail: "离线缓存已启用" }
          : { state: "warn", detail: "尚未启用（首次访问或连接不安全）" })
      })
      .catch(() => {
        if (alive) setSw({ state: "warn", detail: "读取离线缓存状态失败" })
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
    probe.current?.abort()
    const controller = new AbortController()
    probe.current = controller
    const alive = (): boolean => !controller.signal.aborted

    setRunning(true)
    setFeedback("")
    setCheckedAt(Date.now())
    setApi(RUNNING("检测中…"))
    setCollab(RUNNING("检测中…"))
    setSignaling(RUNNING("检测中…"))
    setIce(RUNNING("检查本地网络地址…"))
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
      add("服务地址无法解析")
      setApi({ state: "fail", detail: "服务地址不合法" })
      setCollab({ state: "fail", detail: "无法确定服务地址" })
      setSignaling({ state: "fail", detail: "无法确定服务地址" })
    } else {
      add("服务 " + target.origin + "（" + (SOURCE_TEXT[target.source] ?? target.source) + "）")
      const { info, api: apiResult, collab: collabResult, signaling: signalingResult } =
        await probeServer(target.origin, true, controller.signal)
      if (!alive()) return
      setServiceInfo(info)
      add(info ? "服务信息已获取" : "未获取服务声明，已按实际通道检测")
      setApi(apiResult)
      setCollab(collabResult)
      setSignaling(signalingResult)
      add("服务接口: " + stateText(apiResult.state) + " · " + apiResult.detail +
        (apiResult.ms === undefined ? "" : " · " + apiResult.ms + " ms") +
        (apiResult.error ? " · " + apiResult.error : ""))
      add("协同连接: " + stateText(collabResult.state) + " · " + collabResult.detail +
        (collabResult.ms === undefined ? "" : " · " + collabResult.ms + " ms") +
        (collabResult.error ? " · " + collabResult.error : ""))
      add("连接服务: " + stateText(signalingResult.state) + " · " + signalingResult.detail +
        (signalingResult.ms === undefined ? "" : " · " + signalingResult.ms + " ms") +
        (signalingResult.error ? " · " + signalingResult.error : ""))
    }

    const iceResult = await probeIce()
    if (!alive()) return
    setIce(iceResult.result)
    setCandidates(iceResult.candidates)
    add("网络地址: " + stateText(iceResult.result.state) + " · " + iceResult.result.detail +
      (iceResult.result.error ? " · " + iceResult.result.error : ""))
    add("检测完成")
    setRunning(false)
  }, [])

  useEffect(() => {
    void runAll()
    return () => probe.current?.abort()
  }, [runAll])

  const secure: ProbeResult = window.isSecureContext
    ? { state: "ok", detail: "当前使用安全连接，可启用离线缓存" }
    : { state: "warn", detail: "当前不是安全连接：离线缓存和剪贴板可能不可用，P2P 仍可使用" }

  const rtc: ProbeResult = typeof RTCPeerConnection !== "undefined"
    ? { state: "ok", detail: "支持 P2P 直连" }
    : { state: "fail", detail: "不支持 P2P 直连，无法使用 P2P 模式" }

  const idb: ProbeResult = "indexedDB" in window
    ? { state: "ok", detail: "可用，离线内容可保存在本机" }
    : { state: "warn", detail: "不可用，刷新后可能丢失本地内容" }

  const clipboard: ProbeResult = typeof navigator.clipboard !== "undefined" && window.isSecureContext
    ? { state: "ok", detail: "可用" }
    : { state: "warn", detail: "不可用（需要安全连接与浏览器授权）" }

  const onlineResult: ProbeResult = online
    ? { state: "ok", detail: "当前在线" }
    : { state: "warn", detail: "当前离线，恢复网络后会自动合并" }

  const params = new URLSearchParams(location.search)
  const modeParam = params.get("mode")
  const mode = modeParam === "p2p" || modeParam === "ws" ? modeParam : readStoredMode()
  const room = (params.get("room") ?? "").toUpperCase()
  const observe = params.get("observe") === "1"

  const summary = summarizeCandidates(candidates)

  // 服务器协作不依赖 WebRTC。P2P 缺失时仍在明细中保留检测结果。
  const results = mode === "ws" ? [secure, sw, idb, api, collab] : [secure, rtc, sw, idb, signaling, ice]
  const failCount = results.filter(r => r.state === "fail").length
  const warnCount = results.filter(r => r.state === "warn").length
  const runningAny = results.some(r => r.state === "running" || r.state === "idle")
  const overall = runningAny
    ? { state: "info", title: "正在检测…", detail: "检测在此页面进行，原房间可以继续编辑。" }
    : mode === "ws" && (collab.state !== "ok" || api.state !== "ok")
      ? { state: "fail", title: "服务器协作不可用", detail: connectionAdvice(api, collab) }
      : mode === "p2p" && signaling.state === "info"
        ? { state: "warn", title: "未提供 P2P 连接服务", detail: "新设备加入时需要可用的信令服务。" }
        : failCount > 0
          ? { state: "fail", title: "发现 " + failCount + " 项失败", detail: "请查看下方排查建议。" }
          : warnCount > 0
            ? { state: "warn", title: "有 " + warnCount + " 项需要注意", detail: "请查看下方检测明细。" }
            : { state: "ok", title: "当前模式连接检查通过", detail: mode === "ws"
              ? "服务接口和协作通道握手正常。请回到房间确认是否已同步。"
              : "信令与本地网络能力正常。请在房间内确认对端已加入。" }

  const tips: string[] = []
  if (!window.isSecureContext) {
    tips.push("请使用安全连接（HTTPS）打开，否则离线缓存、剪贴板和部分功能不可用。")
  }
  if (!runningAny && mode === "ws" && (api.state !== "ok" || collab.state !== "ok")) {
    tips.push("请主机同学确认当前地址和端口。若页面和服务地址不同，还需检查浏览器的本地网络访问权限。")
  }
  if (signaling.state === "fail") {
    tips.push("新设备通过 P2P 加入需要信令服务。服务器模式可忽略此项。")
  }
  if (mode === "p2p" && summary.mdns > 0) {
    tips.push("浏览器隐藏了部分局域网地址，跨设备可能无法直连：可改用服务器模式或更换浏览器。")
  }
  if (backend && backend.source !== "same-origin") {
    tips.push("当前服务地址与页面地址不同，请确认它就是你要连接的主机。")
  }
  if (tips.length === 0 && !runningAny) {
    tips.push("未发现明显问题。若仍未同步，查看使用指南的常见问题。")
  }

  // 复制内容只使用固定字段。原始 URL、短码、地址、运行日志和服务返回值仅在本机查看。
  const report = [
    "coLANwrite 连接诊断",
    "时间 " + (checkedAt ? new Date(checkedAt).toLocaleString() : "未检测"),
    "页面协议 " + location.protocol,
    "服务 " + (backend ? (backend.origin === location.origin ? "同源" : "跨源") +
      " · " + SOURCE_TEXT[backend.source] : "无法解析"),
    "模式 " + (mode === "p2p" ? "P2P 直连" : "服务器模式"),
    ...Object.entries({ 安全连接: secure, 在线状态: onlineResult, 离线缓存: sw, 本地存储: idb,
      服务接口: api, 协作通道: collab, 信令服务: signaling, 浏览器直连: rtc, 网络地址: ice,
    }).map(([label, item]) => label + " " + stateText(item.state) +
      (item.ms === undefined ? "" : " · " + item.ms + " ms") + (item.error ? " · " + item.error : "")),
    "可用局域网地址数 " + summary.lan.length,
  ].join("\n")

  const copyReport = async (): Promise<void> => {
    const ok = await copyText(report)
    if (ok) {
      setFeedback("报告已复制")
      return
    }
    setFeedback("复制失败，请展开下方诊断报告并手动复制")
    const reportDetails = document.getElementById("status-report") as HTMLDetailsElement | null
    if (reportDetails) {
      reportDetails.open = true
      reportDetails.scrollIntoView({ block: "nearest" })
    }
  }

  return (
    <>
    <ReferenceHeader page="status" />
    <main className="status-page">
      <section className="status-hero">
        <div>
          <h1>连接诊断</h1>
          <p className="status-lead">检测不会提交文档或口令。复制报告会省略房间码、链接、网络地址和原始日志。</p>
        </div>
        <div className="status-actions">
          <button type="button" className="btn-secondary" onClick={() => void copyReport()}>
            <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <rect x="8" y="8" width="13" height="13" rx="2.5"/><path d="M16 5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2"/>
            </svg>
            复制报告
          </button>
          <button type="button" className="btn-primary" onClick={() => void runAll()} disabled={running}>
            <Icon name="refresh" size={16} />{running ? "检测中…" : "重新检测"}
          </button>
        </div>
        {feedback && <p className="status-feedback" role="status">{feedback}</p>}
      </section>

      <section className={"status-summary is-" + overall.state} role="status">
        <div className="reference-indicator" aria-hidden="true">
          {overall.state === "warn" ? "!" : (
            <Icon name={overall.state === "ok" ? "check" : overall.state === "fail" ? "close" : "pulse"} size={24} />
          )}
        </div>
        <div className="diagnosis-summary">
          <strong>{overall.title}</strong>
          <span>{overall.detail}</span>
        </div>
        {checkedAt && (
          <span className="diagnosis-time">检测于 {new Date(checkedAt).toLocaleTimeString("zh-CN", { hour12: false })}</span>
        )}
      </section>

      <div className="status-grid">
        <section className="status-card">
          <header className="panel-header"><h2><Icon name="pulse" size={18} />服务连接</h2></header>
          <dl className="probe-list">
            <ProbeRow
              label="服务地址"
              result={backend
                ? { state: "ok", detail: backend.origin + "（" + (SOURCE_TEXT[backend.source] ?? backend.source) + "）" }
                : { state: "fail", detail: "地址不合法，请回到工作台检查服务设置" }}
            />
            <ProbeRow label="服务接口" result={api} />
            <ProbeRow label="协作通道" result={collab} />
            <ProbeRow label="连接服务" result={signaling} />
          </dl>
          {backend && api.state === "fail" && (
            <a className="inline-link" href={backend.origin + "/api/health"} target="_blank" rel="noreferrer">
              在新窗口检查服务
            </a>
          )}
          <p className="status-meta">
            连接检查只验证能否连通，不包含房间口令校验。
          </p>
        </section>

        <section className="status-card">
          <header className="panel-header"><h2><Icon name="home" size={18} />页面与设备</h2></header>
          <dl className="probe-list">
            <ProbeRow label="安全连接" result={secure} />
            <ProbeRow label="P2P 直连" result={rtc} />
            <ProbeRow label="离线缓存" result={sw} />
            <ProbeRow label="本地存储" result={idb} />
            <ProbeRow label="剪贴板" result={clipboard} />
            <ProbeRow label="在线状态" result={onlineResult} />
          </dl>
          <p className="status-meta">当前页面：{location.origin}</p>
        </section>

        <section className="status-card">
          <header className="panel-header"><h2><Icon name="server" size={18} />服务信息</h2></header>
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
                  ["连接服务", serviceInfo.capabilities.signaling],
                  ["房间列表", serviceInfo.capabilities.rooms],
                  ["口令", serviceInfo.capabilities.roomPassword],
                  ["观察者", serviceInfo.capabilities.readonly],
                  ["本地保存", serviceInfo.capabilities.persistence],
                ] as const).map(([label, enabled]) => (
                  <span key={label} className={"cap-chip " + (enabled ? "is-on" : "is-off")}>
                    {label}{enabled ? " ✓" : " —"}
                  </span>
                ))}
              </div>
            </>
          ) : (
            <p className="status-meta">未获取到服务信息，已按完整功能继续检测。</p>
          )}
        </section>

        <section className="status-card">
          <header className="panel-header"><h2><Icon name="users" size={18} />当前会话</h2></header>
          <dl className="probe-list">
            <ProbeRow label="协作模式" result={{ state: "info", detail: mode === "p2p" ? "P2P 直连" : "服务器模式" }} />
            <ProbeRow label="房间" result={{ state: "info", detail: room || "未指定（回到工作台加入房间）" }} />
            <ProbeRow label="身份" result={{ state: "info", detail: observe ? "观察者（只读）" : "编辑者" }} />
          </dl>
          <p className="status-meta">
            房间、模式与身份来自当前链接和浏览器设置，不会包含口令。
          </p>
        </section>

        <section className="status-card">
          <header className="panel-header"><h2><Icon name="peers" size={18} />P2P 连接地址</h2></header>
          <dl className="probe-list">
            <ProbeRow label="地址检查" result={ice} />
          </dl>
          <p className="status-meta">
            {summary.total > 0 ? `找到 ${summary.total} 个连接地址` : "没有找到连接地址"}
            {summary.lan.length > 0 && "；可用局域网地址：" + summary.lan.join("、")}
          </p>
          {candidates.length > 0 ? (
            <details className="status-report">
              <summary>查看详细地址</summary>
              <pre className="status-candidates">
                {candidates.map((c) => (c.address ?? "(无地址)") + (c.mdns ? "  (地址被浏览器隐藏)" : "")).join("\n")}
              </pre>
            </details>
          ) : (
            <p className="status-meta">没有找到连接地址。若使用 P2P 直连，请检查浏览器是否允许本地网络连接。</p>
          )}
        </section>

        <section className="status-card">
          <header className="panel-header"><h2><Icon name="guide" size={18} />排查建议</h2></header>
          <ul className="status-tips">
            {tips.map((tip) => <li key={tip}>{tip}</li>)}
          </ul>
          <p className="status-meta">
            更多说明见 <a href={withBackendQuery("/guide#faq")}>使用指南 · 常见问题</a>。
          </p>
        </section>
      </div>

      <div className="status-log-heading">
        <h2>检测记录</h2>
        <a className="status-tips-link" href={withBackendQuery("/guide#faq")}>查看常见问题<Icon name="arrow" size={15} /></a>
      </div>
      <details className="status-report">
        <summary>详细检测日志（{probeLogs.length} 条）</summary>
        <pre className="status-log">{probeLogs.join(String.fromCharCode(10)) || "尚未检测"}</pre>
      </details>

      <details className="status-report">
        <summary>运行日志（{appLogs.length} 条）</summary>
        <pre className="status-log">
          {appLogs.slice(-60).map((entry) =>
            new Date(entry.ts).toLocaleTimeString() + " " + entry.level.toUpperCase() +
            " [" + entry.scope + "] " + entry.message +
            (entry.detail ? " · " + entry.detail : "")
          ).join(String.fromCharCode(10)) || "暂无"}
        </pre>
      </details>

      <details className="status-report" id="status-report">
        <summary>诊断报告（可复制给技术支持）</summary>
        <textarea readOnly value={report} rows={16} aria-label="诊断报告" />
      </details>

      <SiteFooter />
    </main>
    </>
  )
}
