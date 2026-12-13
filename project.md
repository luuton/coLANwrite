# coLANwrite 技术设计文档

> **局域网 P2P 多人在线协作文档编辑器**
> 本文档是全项目唯一的技术基准，包含可行性结论、架构决策、逐功能实现路径、实测约束与验收标准。
> 标注 ✅ 的结论均在本机（Windows 11 / Node 22.19 / Edge）用真实浏览器实例实测通过；⚠️ 为已知限制；⏳ 为尚待验证项。

---

## 0. 可行性结论（先看这一节）

**结论：主线技术路线成立，可以立项开发。**

### 0.1 项目交付两套方案

同一份代码，两种部署形态，通过 `createProvider(mode)` 切换。详细设计见 §4.6。

| | 方案 A：P2P 小规模 | 方案 B：单机服务端大规模 |
| --- | --- | --- |
| 传输 | WebRTC 直连（全连接网格） | WebSocket 经服务器中转（星型） |
| 服务器 | 只做信令介绍，**可退场** | 页面 + 协同 + 信令 + 裁决，全程在线 |
| 实测人数 | 2-14 人（20 人可连但延迟 885ms） | **20-500 人**（500 并发实测全通过） |
| 配额业务（选课） | 不支持 | 支持 |
| 权限控制 | 仅房间口令 | 服务端可鉴权、只读、踢人 |
| 演示亮点 | 关服务器协作继续 | 一个班同时在线填表 |

**边界判定**：≤8 人用 A；9-14 人 A 勉强；**≥15 人切 B**。两套方案共用编辑器、CRDT 内核、UI 与存储，差异只在传输层和启动脚本。

### 0.2 功能可行性

| 判定 | 功能 | 依据 |
| --- | --- | --- |
| ✅ 可行 | 富文本编辑（F1） | TipTap 3.35 + ProseMirror 实测通过 |
| ✅ 可行 | 实时同步（F2） | Hocuspocus 局域网 WebSocket 15ms 同步 |
| ✅ 可行 | 在线用户与远程光标（F3） | awareness 实测 2 用户，光标 widget 正确渲染 |
| ✅ 可行 | 连接状态（F4） | 两套 provider 均能上报状态，需在抽象层归一化 |
| ⚠️ 需重新定义 | 局域网自动发现（F5） | 浏览器无 UDP 能力，见 §5.4，改为服务端广播 |
| ✅ 可行 | 短码房间（F6） | 纯服务端房间命名，零技术风险 |
| ✅ 可行 | 离线编辑与重连合并（F7） | y-indexeddb 实测断网写入、重连双向合并 |
| ✅ 可行 | P2P 直连（F8） | y-webrtc 跨浏览器进程 2.0-2.7s 建连并同步 |
| ✅ 可行 | WebDAV 云备份（F9） | 需目标服务端开 CORS，否则 100% 失败 |
| ✅ 可行 | 版本历史回放（F10） | update 日志重放实测重建成功 |
| ✅ 可行 | 流量统计（F11） | doc.on('update') 字节计数，实测 22 字节/单字 |
| ✅ 可行 | 只读观察者（F12） | 无需 CRDT 支持，靠服务端拦截写操作 |
| ⏳ 待验证 | Word/WPS 桥接（F13） | 非主线，暂不投入 |
| ✅ 可行 | 在线收集表（F14） | Y.Array<Y.Map> 实测：1000 行 146KB，单格改 43B，20 人 18ms 同步 |
| ⚠️ 需服务端裁决 | 选课系统（F15） | **CRDT 无法保证名额**，实测并发会超额，必须服务端权威裁决，见 §4.5.2 |
| ✅ 可行 | 服务能力声明（F16） | 新增 `GET /api/info`，返回版本、协议与能力；旧客户端忽略即可 |
| ✅ 可行 | 文档导出（F17） | 编辑器侧读取 ProseMirror JSON/HTML，生成 MD / HTML / PDF |

### 0.3 必须先接受的架构级结论

1. **HTTPS 不是可选项，是 PWA 与 P2P 加密的前置条件**。crypto.subtle、Service Worker、剪贴板在普通 HTTP 局域网地址下不存在，详见 §5.1。
2. **一旦上 HTTPS，协同与信令都必须走 wss://**。HTTPS 页面连 ws:// 会直接被浏览器拒绝，详见 §5.2。
3. **Hocuspocus 客户端在服务端重启后不会自动重连**，必须销毁重建 provider 实例，详见 §5.3。
4. **CRDT 保证最终一致，但不保证业务规则正确**。名额、唯一性、排他性约束必须由服务端权威裁决，详见 §4.5.2。

---

## 1. 项目定义与目标

### 1.1 一句话定义

一个不依赖公网、不托管用户数据的网页版多人在线协作文档编辑器：同一局域网内打开页面即可协作，基于 CRDT 自动合并冲突，支持 P2P 直连（服务器可退场）与用户自带 WebDAV 存储备份。

### 1.2 目标（按优先级）

| 优先级 | 目标 | 验收方式 |
| --- | --- | --- |
| P0 | 打开页面即可协同编辑，多人实时同步 | 两台设备同编一份文档，内容与光标实时可见 |
| P0 | 断网可继续编辑，重连自动合并无冲突 | 断网写入 -> 恢复网络 -> 双向内容都在 |
| P1 | 服务器退场后已建立连接继续协作 | 关闭信令服务，已同步的两端继续互相同步 |
| P1 | 页面资产本地缓存，服务器关闭后仍可打开 | 关掉 Web 服务后刷新页面仍能加载 |
| P1 | 文档快照可备份到用户自己的 WebDAV | 备份文件能在网盘中看到并拉回 |

### 1.3 非目标（明确不做）

- 不做用户注册登录体系（无账号，房间即会话）
- 不做中心化数据托管（服务端默认不落库，仅在内存中转）
- 不做 Word/WPS 插件本体（最多做导入导出桥接）
- 不保证公网可访问（定位局域网）

---

## 2. 技术选型与语言决定

### 2.1 语言结论：全栈 TypeScript

**决定性理由是生态锁定，不是个人偏好。** 三个核心件都是 TS 原生实现，协同协议为私有二进制协议，只有 JS/TS 侧有官方实现：

| 技术点 | 依赖 | 非 TS 实现的代价 |
| --- | --- | --- |
| CRDT 合并 | Yjs | 需自己实现 YATA 算法，不可行 |
| 感知协议（光标/在线列表） | y-protocols/awareness | 需逆向私有二进制格式 |
| 富文本绑定 | @tiptap/y-tiptap | 需在 ProseMirror 与 Yjs 间手写双向映射 |
| 协同服务端 | Hocuspocus | 需重写整套 websocket + sync 协议 |
| P2P | y-webrtc | 需重新实现信令协议与加密握手 |

因此：前端、服务端、脚本、构建全部使用 TypeScript，禁止混入 Python/Go 写核心链路（可存在一次性运维脚本，但不进主仓库）。

### 2.2 版本锁定（实测通过的组合）

以下组合已在真实浏览器中逐项联调通过，package.json 中使用精确版本号，不要写 ^：

```json
{
  "yjs": "13.6.33",
  "@tiptap/core": "3.35.0",
  "@tiptap/react": "3.35.0",
  "@tiptap/starter-kit": "3.35.0",
  "@tiptap/extension-collaboration": "3.35.0",
  "@tiptap/extension-collaboration-caret": "3.35.0",
  "@tiptap/y-tiptap": "3.3.1",
  "@hocuspocus/server": "4.9.0",
  "@hocuspocus/provider": "4.9.0",
  "y-webrtc": "10.3.0",
  "y-indexeddb": "9.0.12",
  "react": "19.x",
  "vite": "8.x",
  "typescript": "5.x"
}
```

运行时基线：**Node.js >= 22**（@hocuspocus/server@4.9.0 的 engines 强制要求 node >=22），实测使用 Node 22.19.0。

### 2.3 分层职责

| 层 | 技术 | 职责 |
| --- | --- | --- |
| 编辑器 | TipTap 3（ProseMirror） | 富文本编辑与文档模型 |
| 协同核心 | Yjs | CRDT 数据结构，冲突自动收敛 |
| Provider 抽象 | 自研（packages/shared） | 抹平 ws/p2p 差异，全项目唯一协作入口 |
| 协同服务 | Hocuspocus（挂载在自建 HTTPS 上） | WebSocket 协同、awareness 广播 |
| P2P | y-webrtc | 浏览器间直连 |
| 信令 | 自研 wss 中继（约 50 行） | y-webrtc 官方信令无 TLS，必须自建 |
| 传输层 | Node https + ws | 单端口承载 页面 + 协同 + 信令 |
| 发现 | Node dgram（服务端 UDP 广播） | 局域网自我通告 |
| 页面缓存 | vite-plugin-pwa | 离线壳 |
| 离线持久化 | y-indexeddb | 本地存储与断网续写 |
| 云备份 | WebDAV（fetch 直传） | 用户自带存储 |

---

## 3. 工程结构

采用 npm workspaces 单仓多包，目的是让三人共用一套类型定义（这是 A/B 并行的前提）：

```text
coLANwrite/
├─ package.json                 # workspaces 根
├─ packages/
│  ├─ shared/                   # 第 2 周前必须冻结
│  │  ├─ src/types.ts           # CollabProvider 接口、消息类型、房间元数据
│  │  ├─ src/createProvider.ts  # ws / p2p 双实现 + 事件归一化
│  │  └─ src/protocol.ts        # 短码规则、房间命名、API DTO
│  │
│  ├─ client/                   # React + Vite 前端（成员 A 主导）
│  │  ├─ src/editor/            # TipTap 配置、工具栏、协作插件
│  │  ├─ src/collab/            # provider 生命周期、重连策略
│  │  ├─ src/ui/                # 布局、在线列表、状态灯、设置页
│  │  ├─ src/storage/           # y-indexeddb、WebDAV 客户端
│  │  └─ src/pwa/               # service worker 注册
│  │
│  └─ server/                   # Node 服务（成员 B 主导）
│     ├─ src/index.ts           # 单端口 TLS 服务启动
│     ├─ src/collab.ts          # Hocuspocus 挂载
│     ├─ src/signaling.ts       # wss 信令中继
│     ├─ src/discovery.ts       # UDP 广播 + 房间 API
│     ├─ src/room.ts            # 短码 <-> 房间映射
│     ├─ src/tls.ts             # 证书加载/生成
│     └─ certs/                 # 自签名证书（gitignore）
│
└─ scripts/
   ├─ gen-cert.ts               # 按本机 IP 生成 SAN 证书
   ├─ serve-p2p.ts              # 方案 A：只起 信令 + 静态页（无协同服务）
   └─ serve-full.ts             # 方案 B：页面 + /collab + /signaling + /api 单端口
```

---

## 4. 系统架构

### 4.1 运行时拓扑

```text
                    局域网（同一网段）
┌──────────────┐         ┌──────────────┐         ┌──────────────┐
│  浏览器 A     │<───────>│ Node 服务     │<───────>│  浏览器 B     │
│              │  wss    │ (单端口 8443) │  wss    │              │
│ TipTap       │         │              │         │ TipTap       │
│ Yjs Doc      │         │ /      静态页 │         │ Yjs Doc      │
│ y-indexeddb  │         │ /collab 协同 │         │ y-indexeddb  │
│ Provider ────┼─────────┤ /signaling   │         │ Provider     │
└──────┬───────┘         │ /api/* 房间  │         └──────┬───────┘
       │                 └──────┬───────┘                │
       │  WebRTC 数据通道（P2P 模式，服务器不参与）        │
       └──────────────────────┴──────────────────────────┘
                    ▲
                    │ UDP 广播（服务端 -> 局域网）
              ┌─────┴──────┐        ┌──────────────────┐
              │ 局域网节点  │        │ 用户自有 WebDAV   │
              └────────────┘        │ （浏览器 fetch 直传）│
                                    └──────────────────┘
```

**关键设计**：一个 HTTPS 端口同时承载页面、协同 WebSocket、信令 WebSocket。已实测可行（见 §5.5），部署只有一个端口、一张证书，演示时少一个失败点。

### 4.2 客户端内部分层

```text
UI 层（React）
  ├─ EditorPane      <- 只依赖 CollabProvider 接口
  ├─ PresencePanel   <- 读 provider.status.peers
  ├─ StatusBadge     <- 读 provider.status.phase
  └─ SettingsPane    <- WebDAV 配置、模式切换
        |
CollabProvider 抽象层   <- 全项目唯一协作入口
  ├─ WsAdapter   -> HocuspocusProvider
  └─ P2pAdapter  -> WebrtcProvider
        |
Y.Doc（唯一真相源）
  ├─ y-indexeddb（离线持久化）
  └─ TipTap（y-prosemirror 绑定）
```

### 4.3 Provider 抽象层接口（第 2 周前冻结）

这是 A/B 并行的契约。两套 provider 的事件名和载荷不一样，必须在适配器里归一化：

| 能力 | Hocuspocus | y-webrtc | 抽象层归一化为 |
| --- | --- | --- | --- |
| 连接状态 | on('status',{status})，connecting/connected/disconnected | on('status',{connected})，布尔 | phase: connecting/connected/reconnecting/offline |
| 同步完成 | on('synced',{state}) | on('synced',{synced}) | on('synced', () => void) |
| 在线用户 | provider.awareness | provider.awareness | awareness（直接透出，类型一致） |
| 连接的对端 | 无对端概念 | on('peers',{added,removed}) | peers: PeerInfo[] |
| 销毁 | destroy() | destroy() | destroy() |

```ts
// packages/shared/src/types.ts
export type CollabMode = 'ws' | 'p2p'

export interface PeerInfo {
  clientId: number
  name: string
  color: string
}

export type CollabPhase = 'connecting' | 'connected' | 'reconnecting' | 'offline'

export interface CollabStatus {
  phase: CollabPhase
  synced: boolean
  peers: PeerInfo[]          // 不含自己
}

export interface CollabProvider {
  readonly mode: CollabMode
  readonly awareness: Awareness
  readonly status: CollabStatus
  on(event: 'status', cb: (s: CollabStatus) => void): () => void
  on(event: 'synced', cb: () => void): () => void
  /** 服务端重启等场景下重建底层连接，保留同一个 Y.Doc */
  reconnect(): void
  destroy(): void
}

export function createProvider(
  mode: CollabMode,
  doc: Y.Doc,
  opts: { room: string; user: PeerInfo; serverUrl: string; signalingUrl: string }
): CollabProvider
```

**reconnect() 是必须的接口**，原因见 §5.3 —— 两套 provider 都不会自动从服务端重启中恢复。

### 4.4 握手连接流程（实测报文）

> 两种模式的握手机制完全不同。以下报文序列由真实 WebSocket 帧解码得到，不是协议文档的转述。

#### 4.4.1 ws 模式：星型，每人一次握手

服务器是唯一枢纽，所有数据经它中转。

```text
status: connecting
open                                   <- TLS 握手已完成，WebSocket 升级完成
SEND  doc=<room>  Auth        27B      <- (1) 身份声明
SEND  doc=<room>  Sync step1  22B      <- (2) "我有什么"：本地状态向量
SEND  doc=<room>  Awareness   68B      <- (3) "我是谁"：名字/颜色
RECV  doc=<room>  Auth        31B      <- (4) 服务器确认身份
                                      <- PROVIDER_AUTH
SEND  doc=<room>  Awareness   68B      <- 认证完成后重发
RECV  doc=<room>  Awareness   68B      <- 拿到其他人的状态
RECV  doc=<room>  Sync step1  22B      <- (5) "你有什么"：服务器反向询问
SEND  doc=<room>  Sync step2  23B      <- (6) 补上服务器缺的差量
RECV  doc=<room>  Sync step2  23B      <- (7) 服务器补上我缺的差量
                                      <- PROVIDER_SYNCED  ★ 退场演示必须等这里
RECV  doc=<room>  SyncStatus  20B      <- 服务器确认已处理
```

机制要点：

- **Auth 与 Sync 并行发出**，不等认证返回，所以服务器能在数据流入前完成权限校验。
- **Sync 是双向往返**（step1/step2 各一次）。新节点自动获得全量历史，无需单独拉快照。
- 服务端同时持有：文档本体、连接列表、awareness 状态。

实测三方共存：P1 加入看到 1 人，P2 加入看到 2 人，P3 加入看到 3 人；服务端 `getConnectionsCount() = 3`、`awareness.size = 3`、客户端之间 `webrtcConns = null`（无直连）。

#### 4.4.2 p2p 模式：全连接网格，每人 n-1 次握手

握手是三方参与的：A、B 之外还有信令服务。

```text
(1) 所有节点向信令 subscribe(room)          <- 加入房间话题
(2) 每个节点 publish({ type:'announce' })     <- "我在这里"
(3) 信令把 announce 广播给同话题的其他节点
(4) 收到 announce 的一方主动发起：
      new WebrtcConn(initiator=true, remotePeerId)
(5) 发起方生成 SDP offer ->
      publish({ type:'signal', to:<对方ID>, signal })
(6) 对方 publish({ type:'signal', signal: answer })
(7) ICE 交换（清空 STUN 后走 host candidate 直连）
(8) 数据通道 open -> 走与 ws 相同的 Sync step1/step2
```

**信令只在 (1)-(7) 参与，数据通道一建立就彻底退出。** 这就是"服务器仅作介绍人"的真实机制。

实测拓扑演化（独立浏览器进程）：

```text
P1 加入: webrtcConns=0
P2 加入: webrtcConns=1
P3 加入: webrtcConns=2      -> 三角完全图
```

5 节点实测：每节点 4 条连接，总边数 20 = N(N-1) ✅
10 节点实测：每节点 9 条连接，总边数 90 = N(N-1) ✅，10 人并发各写一条 68ms 全员收敛。

#### 4.4.3 两种模式的取舍

| 维度 | ws | p2p |
| --- | --- | --- |
| 拓扑 | 星型 | 完全图 |
| 第 n 人加入的握手次数 | 1 | n-1 |
| 服务器是否转发数据 | 是 | 否 |
| 新节点补齐历史 | 由服务器提供 | 由任一在线对端提供（实测可补齐） |
| 权限控制 | 服务端可靠拦截 | 仅靠房间口令，需 HTTPS |
| 信令挂掉后已连节点 | 全部失联 | 继续工作 |
| 单节点连接上限 | 无 | maxConns = 20 + random(0..15) |
| 适合规模 | 大（几十人） | 小（10 人以内，见 §4.5） |

#### 4.4.4 两个必须防的坑

**坑一：同浏览器多标签会伪造 P2P 成功。** 同浏览器的标签页通过 BroadcastChannel 直接同步，绕开 WebRTC。特征是 `bcConns > 0` 且 `webrtcConns = 0`。测试与验收必须使用**独立浏览器进程**。

**坑二：退场时机错误会直接失败。**

| 关信令时的状态 | 之后能否同步 |
| --- | --- |
| 已 PROVIDER_SYNCED（数据通道可用） | 能 ✅ |
| 仍在握手（webrtcConns > 0 但未 synced） | 不能 ❌ |

演示脚本必须等状态灯出现"已同步"，不能看到"已连接"就关。

### 4.5 大规模场景设计（收集表与选课系统）

> 本节回答两个具体问题：**收集表/选课系统能不能直接用现有架构做？大规模怎么办？**
> 结论先给：**能，但必须区分"文档型协同"与"配额型裁决"，后者不能交给 CRDT。**

#### 4.5.1 规模实测基线

以下数字来自本机实测，可直接用于容量规划。

**表格数据体的成本（Y.Array<Y.Map>，每行 5 个字段）**

| 行数 | 全量快照 | 改一个单元格 | 新增一行 |
| --- | --- | --- | --- |
| 100 | 14.3 KB | 43 B | 108 B |
| 1000 | 146.1 KB | 43 B | 108 B |
| 3000 | 444.6 KB | 44 B | 114 B |

**并发接入成本（1000 行文档，ws 模式）**

| 指标 | 实测值 |
| --- | --- |
| 20 人并发打开页面 | 6162 ms（含浏览器启动） |
| 20 人全部同步到 1000 行 | **18 ms** |
| 20 人同时各写 1 行，全部收敛 | **98 ms** |
| 服务端连接数 / awareness | 21 / 21 |
| 服务端 RSS | 124 MB |

**P2P 全连接的规模代价（独立浏览器进程）**

| 节点数 | 总连接数 | 每节点连接 | 建连总耗时 | 10 人并发写收敛 |
| --- | --- | --- | --- | --- |
| 3 | 6 | 2 | ~2 s | — |
| 5 | 20 | 4 | ~6 s | — |
| 10 | 90 | 9 | **25.2 s** | **68 ms** |

关键读取：**写入延迟几乎不随人数增长（全在 100ms 内），但建连与全量同步成本随人数线性/平方增长。** 这是决定架构的分水岭。

#### 4.5.2 CRDT 的能力边界（必须承认的硬限制）

**CRDT 保证"最终一致"，不保证"规则正确"。** 三者实测对比（容量=1，两名学生并发选课）：

| 数据结构 | 合并后结果 | 双方一致 | 是否违反容量 |
| --- | --- | --- | --- |
| Y.Array 追加记录 | 2 条记录 | 是 | **超额** ❌ |
| Y.Map 学号为 key | 2 个 key | 是 | **超额** ❌ |
| Y.Map 数字计数器 +1 | 计数=1，名单=2 | 是 | **账实不符** ❌ |

**第三条最危险**：两个学生本地都被告知"选课成功"，合并后计数器是 1、名单却是 2 人。数据没丢，但**业务规则被静默破坏**，且客户端的成功提示已经发出去了，事后无法撤回。

**结论：配额、名额、排他性约束、唯一性校验，一律不能只靠 CRDT 合并。** 必须有一个权威裁决点。

#### 4.5.3 两类功能的结构性区分

| 维度 | A 类：文档型协同 | B 类：配额型裁决 |
| --- | --- | --- |
| 例子 | 收集表填写、选课意向登记、报名备注、作业提交内容 | 选课占名额、投票计票、抢座位、唯一用户名 |
| 冲突本质 | 各写各的，合并即可 | 资源有限，必须有人说了算 |
| 可用架构 | CRDT 直连（ws 或 p2p） | **服务端权威裁决 + 客户端乐观更新与回滚** |
| 规模瓶颈 | 全量快照大小 | 裁决点的串行化压力 |
| 是否可离线 | 可以（离线编辑，重连合并） | 不可以（离线期间的裁决结果无效） |

**选课系统同时包含两类**：选课动作是 B 类，学生填的备注/志愿说明是 A 类。必须分开建模。

#### 4.5.4 大规模三层架构

```text
        ┌──────────────────────────────────────────────┐
        │  第 1 层：静态资源 + 房间列表 + 短码           │
        │  无状态，可多实例，反向代理负载均衡            │
        └───────────────────┬──────────────────────────┘
                            │
        ┌───────────────────▼──────────────────────────┐
        │  第 2 层：权威裁决服务（选课名额）             │
        │  · 单一写者，串行化处理选课请求                │
        │  · 内存态 + 定期落盘，带版本号                 │
        │  · 通过 WebSocket 推送裁决结果                 │
        └───────────────────┬──────────────────────────┘
                            │
        ┌───────────────────▼──────────────────────────┐
        │  第 3 层：协同文档服务（收集表内容）           │
        │  · Hocuspocus 多房间，按房间分片               │
        │  · 只承载 A 类数据，不承载名额计数             │
        └──────────────────────────────────────────────┘
```

**核心原则：把"名额"从 CRDT 文档里拿出来，放进一个单写者的裁决服务。** CRDT 只负责内容，不负责裁决。

#### 4.5.5 选课系统：权威裁决 + 乐观回滚

**协议设计**

```text
1. 客户端提交 POST /api/enroll { courseId, studentId, nonce }
2. 服务端串行处理（单进程内一个队列，或用 Redis 分布式锁）：
     if (used < capacity && !alreadyEnrolled(studentId)) {
       used++; roster.add(studentId)
       return { ok: true, seat: used, version: ++v }
     }
     return { ok: false, reason: 'FULL' | 'DUPLICATE' }
3. 客户端收到 ok:true 后，才把该行写入协同文档（A 类数据）
4. 收到 ok:false 则撤销本地乐观展示
```

**为什么必须这样做**：实测已证明 CRDT 合并会出现"两人都以为成功、计数只加 1"。裁决服务是唯一能保证"容量不被突破"的位置。

**规模处理**

| 压力点 | 手段 |
| --- | --- |
| 同一课程瞬间大量请求 | 单课程一个串行队列；不同课程天然并行 |
| 跨进程/跨实例 | Redis 原子操作或数据库行锁，不能用内存态 |
| 客户端等待 | 返回乐观结果 + 最终裁决推送（两端确认） |
| 反复提交/重试 | 客户端生成 nonce，服务端幂等去重 |
| 公示与统计 | 裁决结果定期导出为只读快照，供全员阅读 |

**离线支持的正确边界**：允许离线填写"选课意向"（A 类，走 CRDT），重连后再提交正式选课请求（B 类，走裁决）。**不允许离线直接占名额。**

#### 4.5.6 收集表：分片与懒加载

收集表是 A 类，可以充分利用 CRDT，但行数增长会拖慢首屏。

| 数据规模 | 推荐策略 |
| --- | --- |
| < 500 行 | 单文档，直接同步（实测 14 KB 级，无感） |
| 500 - 3000 行 | 单文档 + 首屏只渲染可视区域（虚拟列表）；全量快照 150-450 KB |
| > 3000 行 | **按时间/班级分片成多个子文档**，每片独立房间，前端按需订阅 |

分片规则示例：

```text
collect-<formId>-shard-<n>     每片 500 行
接口 /api/forms/<id>/shards    返回分片清单与行数
前端进入时为每个分片 createProvider()，滾动到哪片就加载哪片
```

**注意**：分片会牺牲"整表一次性汇总"的能力，跨片统计必须由服务端聚合，不能靠单个 Y.Doc。

#### 4.5.7 人数分层：什么时候该放弃 P2P

| 人数 | 推荐模式 | 理由 |
| --- | --- | --- |
| 2 - 8 | P2P 全连接 | 建连快（实测 5 人 6 秒内），无服务器依赖，是答辩亮点 |
| 9 - 15 | **ws 为主，P2P 作为演示模式** | P2P 建连成本上升（10 人 25 秒），全连接边数 90 |
| 16 - 50 | 仅 ws | 20 人实测 18ms 同步，服务器无压力 |
| > 50 | ws + 多实例分片 | 单实例内存与快照上行成为瓶颈，需按房间分片 |

**关键判断**：P2P 的建连耗时随人数平方增长（完全图），10 人已需 25 秒，**课堂规模（30-50 人）在 P2P 下不可行**。这种情况下 P2P 只能作为"小范围演示"，正式使用走 ws。

#### 4.5.8 混合模式（可选进阶）

若既要大规模又要保留"退场"叙事，可采用**枢纽节点**方案：

```text
· 从 N 人中选出 2-3 个"锚点"（网络稳定、在线时间长）
· 锚点之间保持 P2P 全连接
· 普通成员只与锚点建立 ws 或 p2p 连接
· 锚点负责转发，普通成员之间不直连
· 连接数从 O(N²) 降为 O(N·k)，k 为锚点数
```

代价是引入了"谁当锚点"和"锚点失效怎么办"两个新问题。**建议作为论文中的扩展讨论，不进入实现范围。**

#### 4.5.9 本节的工程结论

1. **选课/投票等有配额的功能，必须走服务端权威裁决**，CRDT 只存展示数据。实测已证明纯 CRDT 会静默破坏容量约束。
2. **收集表可完全走 CRDT**，但超过 3000 行要分片，否则首屏同步成本过高。
3. **P2P 的适用范围是 8 人以内**，超过则建连时间不可接受（实测 10 人 25 秒）。
4. **ws 模式支撑 20 人无压力**（实测 18ms 同步、RSS 124MB），课堂规模足够。
5. 服务端内存态裁决必须落盘，否则违反 §5.3 的重启恢复约束。

### 4.5b 部署形态：静态站与后端分离

前面讨论的是「协作模式」（ws / p2p）。这里讨论另一维度：**页面与后端是否同机**。

#### 三种形态

| 形态 | 页面 | 后端 | 适用 |
| --- | --- | --- | --- |
| 同源 | 服务端自己 | 同机 | 局域网，当前默认 |
| 静态站 + 本地后端 | Cloudflare Pages | 局域网某机器 | 演示、跨房间 |
| 静态站 + 云后端 | Cloudflare Pages | 公网服务器 | 远程访问 |

#### 实测约束

| 能力 | 结果 |
| --- | --- |
| HTTPS 页面 → 跨源 HTTPS API | ✅ 需后端开 CORS |
| HTTPS 页面 → 跨源 `wss://` | ✅ 可直接连接 |
| HTTPS 页面 → `ws://` 或 `http://` | ❌ 混合内容拦截 |

#### 地址解析优先级

```
?server= 参数  >  localStorage  >  同源（location.origin）
```

未带协议时按页面是否 HTTPS 自动补 `https` / `http`；
HTTPS 页面遇到 http 候选会跳过并继续回退，避免静默连错。

#### 为什么不能只靠 Cloudflare

Cloudflare 免费版的 Worker 请求数与 WebSocket 连接有限额，心跳也计入。
因此**推荐让前端直连云服务器的 wss 地址**（不走 Cloudflare 代理），
Cloudflare 只承担静态资源与真证书。

### 4.6 双方案设计：P2P 小规模 / 单机服务端大规模

> 本节把项目明确拆成两套独立可交付的方案。它们共用同一套编辑器与 CRDT 内核，**差异只在传输层与部署形态**，因此可以用同一个代码库编译出两种模式。

#### 4.6.1 方案对照

| 维度 | 方案 A：P2P 小规模 | 方案 B：单机服务端大规模 |
| --- | --- | --- |
| 定位 | 同处一室的几人临时协作 | 一个班/一个教研组的正式使用 |
| 传输 | WebRTC 直连（全连接网格） | WebSocket 经服务器中转（星型） |
| 服务器角色 | 只做信令介绍，可退场 | 页面分发 + 协同 + 信令 + 裁决，全程在线 |
| 实测适用人数 | **2 - 14 人**（20 人仍可连但延迟明显） | **20 - 500 人**（500 并发实测全通过） |
| 部署复杂度 | 一台机器跑信令即可 | 一台机器跑 HTTPS 服务（含证书） |
| 断网离线编辑 | 支持（y-indexeddb） | 支持（y-indexeddb） |
| 权限控制 | 只有房间口令 | 服务端可鉴权、可只读、可踢人 |
| 配额型业务（选课） | **不支持**（无权威裁决点） | **支持**（串行裁决） |
| 演示亮点 | "关服务器协作继续" | "一个班同时在线填表" |

**核心判断：两套方案不是二选一的技术路线，而是两种规模下的正确形态。** 同一份代码通过 `createProvider(mode)` 切换，这正是 §4.3 抽象层存在的意义。

#### 4.6.2 实测容量基线（本机，Edge/Node 22）

**方案 B：单机服务端承载能力**

测试条件：单房间 2000 行表格（CRDT 快照 224KB），每个客户端完整同步。

| 并发连接 | 建连耗时 | 全部同步完成 | 服务端连接数 | 服务端 RSS | heap |
| --- | --- | --- | --- | --- | --- |
| 50 | 160 ms | 173 ms | 51 | 79 MB | 19 MB |
| 200 | 1751 ms | 1972 ms | 201 | 165 MB | 72 MB |
| 500 | 6643 ms | 9939 ms | 501 | 437 MB | 272 MB |

结论：**单机 500 并发连接全部成功同步，内存 437MB**。这是一个普通笔记本的量级，课堂规模（30-60 人）绰绰有余。

**浏览器端并发（含浏览器自身开销）**

| 并发标签页 | 全部同步 | 并发写收敛 | 服务端 RSS |
| --- | --- | --- | --- |
| 10 | 9 ms | 44 ms | 148 MB |
| 25 | 65 ms | 55 ms | 147 MB |
| 50 | 52 ms | 937 ms | 158 MB |
| 100 | 97 ms | 228 ms | 181 MB |

注：浏览器端"就绪耗时"主要花在启动 Chromium 进程上（100 个标签页 43 秒），**不是服务端瓶颈**。

**多房间并行**

20 个房间 × 10 人 = 200 连接，房间隔离正确，服务端 RSS 162MB。

**方案 A：P2P 网格的规模曲线**

测试条件：每个节点独立浏览器进程，排除 BroadcastChannel 干扰。

| 节点数 | 全连接边数 | 新增节点建连耗时 | 单点写入全员可见 |
| --- | --- | --- | --- |
| 2 | 2 | 5759 ms（首次，含 ICE） | — |
| 5 | 20 | 12 ms | 20-35 ms |
| 8 | 56 | 15 ms | 260 ms |
| 14 | 182 | 20 ms | 970 ms |
| 20 | 380 | 43 ms | **885 ms** |

关键读取：

- **建连不是瓶颈**（首个对端 5.7 秒是 ICE 协商，之后每个新对端仅 10-45ms）。
- **扩散延迟才是瓶颈**：8 人 260ms、14 人 970ms 已影响体验。
- 每节点 `maxConns` 实测 20-34（源码默认 `20 + random(0..15)`），20 人时接近上限。

#### 4.6.3 边界判定：什么时候切换到方案 B

| 人数 | 推荐 | 理由 |
| --- | --- | --- |
| 2 - 8 | **方案 A** | 建连快、延迟 260ms 内、服务器可退场 |
| 9 - 14 | 方案 A 勉强可用 | 延迟接近 1 秒，仅在"必须无服务器"时使用 |
| 15 - 20 | **切换方案 B** | P2P 延迟已达 1 秒，且接近 maxConns 上限 |
| 20 - 500 | **方案 B** | 实测全部通过 |

**切换触发条件（写进 UI）**：

```text
if (onlinePeers > 12) {
  提示："当前人数较多，建议切换到服务器模式以获得更好体验"
  提供一键切换（复用同一 Y.Doc，见 §5.3 运行时切换）
}
```

#### 4.6.4 同一代码库如何承载两套方案

```text
packages/
  shared/          <- 完全共用：createProvider(mode)、类型、协议
  client/          <- 完全共用：编辑器、UI、存储
  server/
    index.ts       <- 方案 B 必需（HTTPS + 协同 + 信令 + 裁决）
    signaling.ts   <- 方案 A 只需这一个（也可被 B 复用）

部署形态：
  方案 A：node scripts/serve-p2p.ts     起 信令 + 静态页（无协同服务）
  方案 B：node scripts/serve-full.ts    起 完整服务（页面 + /collab + /signaling + /api）
```

**前端构建产物完全相同**，差异只在于启动脚本与 `mode` 默认值。这样答辩时可以现场演示"同一份代码，两种部署"。

#### 4.6.5 功能在各方案下的可用性

| 功能 | 方案 A（P2P） | 方案 B（服务端） | 说明 |
| --- | --- | --- | --- |
| F1 富文本编辑 | ✅ | ✅ | 共用 |
| F2 实时同步 | ✅ | ✅ | 传输层不同 |
| F3 光标/在线列表 | ✅ | ✅ | awareness 共用 |
| F7 离线续写 | ✅ | ✅ | y-indexeddb 共用 |
| F8 P2P 直连 | ✅（本方案即此） | ✅（作为演示模式） | B 也可切到 P2P |
| F9 WebDAV 备份 | ✅ | ✅ | 浏览器直传 |
| F5 局域网发现 | ⚠️ 受限 | ✅ | P2P 无服务端，房间靠短码/口令 |
| F6 短码房间 | ✅（本地生成） | ✅（服务端分配） | |
| F14 收集表 | ✅（8 人内） | ✅ | |
| F15 选课配额 | ❌ | ✅ | **必须权威裁决** |
| F12 只读观察者 | ❌ 无法强制 | ✅ | 服务端可拦截写 |
| PWA 离线壳 | ✅ 已实现 | ✅ 已实现 | 两者都需 HTTPS + 可信证书 |

**这张表是选方案时的决策依据**：只要涉及配额、权限、大群，就必须选 B。

#### 4.6.6 方案 B 的服务端资源规划

按实测数据外推（2000 行文档）：

| 目标规模 | 预计 RSS | 建议配置 |
| --- | --- | --- |
| ≤ 50 人 | ~80 MB | 任意笔记本 |
| ≤ 200 人 | ~165 MB | 4GB 内存机器 |
| ≤ 500 人 | ~437 MB | 8GB 内存机器，建议 SSD |
| > 500 人 | 需分片 | 多实例 + 按房间路由 |

**单机上限保守估计 500 并发连接**，超出后需：
1. 按房间分片到多个进程/实例；
2. 引入 Redis 做 awareness 与裁决的跨实例同步；
3. 静态资源上 CDN 或独立反向代理。

课设范围内**不需要做这些**，但答辩时可作为"如果规模再大"的展开点。

---

## 5. 关键技术约束（实测证据）

> 本节是文档最重要的部分。每条都通过浏览器实测，直接决定实现路径。不要凭经验省掉任何一条。

### 5.1 HTTPS 是硬门槛

| 能力 | http://<局域网IP> | https:// 自签名（未信任） | https:// 证书被系统信任 |
| --- | --- | --- | --- |
| crypto.subtle | 不存在 | 有 | 有 |
| Service Worker 注册 | 完全不支持 | SecurityError | 成功 |
| navigator.clipboard | 不可用 | 可用 | 可用 |
| IndexedDB | 可用 | 可用 | 可用 |
| WebRTC DataChannel | 可用（不加密时） | 可用 | 可用 |
| P2P 端到端加密（password） | 抛 importKey 错 | 可用 | 可用 |

实现要求：

- 服务端必须提供 HTTPS（见 §7.1 的 tls.ts）。
- 证书必须包含本机局域网 IP 的 SAN（见 §5.6 的 gen-cert.ts 自动生成）。
- 演示机必须把证书导入系统信任库（Windows：certutil -addstore），否则 PWA 演示无法进行。
- **保底模式**：若现场 HTTPS 无法就绪，退化为纯 HTTP 局域网模式，此时 F2/F3/F7/F8（不加密）仍可用，但没有 PWA 离线、没有剪贴板、没有 P2P 加密，答辩时需明确说明。

### 5.2 混合内容：HTTPS 页面不能连 ws://

实测错误：Failed to construct 'WebSocket': An insecure WebSocket connection may not be initiated from a page loaded over HTTPS.

- 唯一豁免是 ws://localhost（localhost 被视为安全源），所以在开发机上测得好好的，一换局域网 IP 就崩。
- 因此 /collab 与 /signaling 必须同时提供 wss://。
- **y-webrtc 官方信令服务无 TLS 选项**（源码写死 http.createServer），必须自建 wss 中继。协议很简单（subscribe / unsubscribe / publish / ping 四种消息），已按官方实现复刻并验证。

### 5.3 重连行为（差异很大，必须分别处理）

**Hocuspocus 客户端：自动重连行为不稳定，不能依赖。** 这一点经过多轮复测，结论可以精确表述为：

| 环境 | 服务端重启后是否自动恢复 |
| --- | --- |
| 真实浏览器 + `wss://` | 通常可以（原生 WebSocket 自行重试，实测第 5 次尝试成功） |
| 真实浏览器 + `ws://` 明文 | 可以 |
| Node `ws` 库 + `wss://`（自签名） | **可能永久卡死**：close 后再无任何事件，`provider.connect()` 也无效 |
| Node `ws` 库 + `ws://` 明文 | 可以 |

```text
成功场景（浏览器 wss）：
  open#1 → close#1:4408 → err#2 → close#2:1006 → ... → open#5   ✅ 自愈

失败场景（Node ws + 自签名 wss）：
  connect → auth → close → （服务端已恢复，但再无任何事件）      ❌ 卡死
  recreate provider 之后：1 秒内恢复，服务端拿回全部内容          ✅
```

**因此不要把"会不会自动重连"当作可依赖的行为。** 项目采用的策略是：接口上提供确定的 `reconnect()`（销毁重建），UI 在长时间停留在 `reconnecting` 时自动兜底调用，并给用户一个手动重连按钮。这样无论底层处于哪种时序，行为都是可预测的。

这个差异对**服务端测试脚本**尤其重要：用 Node 写的压测/联调脚本会撞上自签名证书被拒导致的重连卡死，而浏览器不会。测试脚本必须显式信任自签名证书（`rejectUnauthorized: false`），并且不要用"没自动重连"来判断产品有缺陷。

**y-webrtc 客户端：信令重连是自动的。** 实测信令服务 kill 再启动后，客户端 unsuccessfulReconnects 归零、connected: true，老对继续同步、新对端也能加入。

**y-webrtc 的退场前提：必须等到 synced === true。** 实测对比：

| 关闭信令时的状态 | 关闭后是否还能同步 |
| --- | --- |
| 已 synced: true（数据通道建成） | **能** ✅ |
| 仍在握手（webrtcConns.size > 0 但未 synced） | **不能** ❌ |

因此，**演示脚本必须显式等待"已同步"指示再关闭服务器**，不能刚连上就拔。

**实现要求**：抽象层 reconnect() 对 ws 模式做「销毁重建」，对 p2p 模式做「检查 webrtcConns 后再决定」，并在 UI 上把 phase 映射成用户能理解的状态（重连中 / 已离线 / 已同步）。

### 5.4 浏览器无法做 UDP 发现（F5 必须改方案）

浏览器没有任何 UDP / mDNS API。原设想"打开页面即自动发现同网段用户"在纯浏览器侧不可能实现。

修正后的方案，按投入排序：

| 方案 | 做法 | 零配置程度 | 成本 |
| --- | --- | --- | --- |
| **A（推荐，用作 P1 验收）** | 服务端用 dgram 周期广播自身信息；服务端提供 /api/rooms 返回当前房间与在线人数；页面进入后展示房间列表，点选即加入 | 无需输入 IP（用二维码解决服务地址） | 低 |
| B | 服务端启动时在终端打印 URL 二维码，手机扫码即进 | 完全无需输入 | 极低 |
| C | 提供 lan-scan 小 CLI（Node），在加入方机器上广播探测并打印发现的地址 | 一条命令 | 中 |

**建议 A + B 一起做。** 答辩话术改为"服务端自动通告 + 扫码/房间列表，无需手动输入 IP"，而不是"浏览器自动发现"。实测 Node dgram 广播与自身过滤均正常。

### 5.5 单端口多路复用（已实测）

一个 HTTPS 服务可以同时处理：静态页面、/collab 的 WebSocket 升级、/signaling 的 WebSocket 升级、/api/* 的 HTTP 请求。要点：

- Hocuspocus 内部自建了 http.createServer，没有 https 选项；解法是把外部 request 和 upgrade 事件转发给它暴露的 httpServer 与 requestHandler。
- 自建 wss 信令用 ws.WebSocketServer({ noServer: true }) + 手动 handleUpgrade。
- 路由靠 req.url 前缀区分。

实测结果：同一端口 8443 下，ws 模式与 p2p 模式都同步成功。

### 5.6 证书与 SAN

浏览器对"证书域名不匹配"的处理比"证书不受信任"更严格：SAN 里没有当前 IP 时，即使信任了根证书也可能拒绝。证书必须包含所有可能的访问地址：

```ts
// 生成时自动枚举本机所有非内网回环的 IPv4
const altNames = [
  { type: 2, value: 'localhost' },
  ...ips.map(ip => ({ type: 7, ip }))
]
```

实测自动生成了 <局域网IP> / <局域网IP> / <局域网IP> 三个 SAN，覆盖热点/有线/虚拟网卡。

### 5.7 P2P 默认会访问公网 STUN（与"不依赖公网"冲突）

simple-peer 默认 ICE 配置包含 stun.l.google.com 与 stun.twilio.com。在无外网的教室里这会拖慢建连（每个候选超时）。

**解法（已实测）**：局域网场景直接清空 ICE 服务器，仅用 host candidate 即可直连：

```ts
new WebrtcProvider(room, doc, {
  signaling: [wssUrl],
  peerOpts: { config: { iceServers: [] } }   // 实测：局域网内正常建连，iceConnectionState=connected
})
```

这样项目在网络层面对公网真正零依赖。

### 5.7b WebRTC 的 mDNS 候选混淆（跨设备 P2P 的头号障碍）

**实测发现**：Chrome/Edge 默认启用 mDNS 混淆，把 ICE 候选里的本地 IP 替换成随机主机名。

```text
未禁用时（默认）：
  candidate:... 4e200883-3e83-4ab9-895a-b16aae3efe5e.local 63201 typ host

禁用后：
  candidate:... <局域网IP> 54738 typ host
```

**为什么这个坑很隐蔽**：

| 场景 | 表现 |
| --- | --- |
| 同机两个浏览器 | 能通（本机可解析自己的 .local 名） |
| 同机不同网卡 | 能通（同上） |
| 跨设备（手机 + 电脑） | **常失败**：对方设备解析不了你的 .local 名 |

失效时不报错，`awareness` 仍然能通过信令传递（所以能看到对方在线），但**数据通道建不起来**，表现为"显示已同步/在线，但内容不同步"。

**规避办法**：

1. 电脑端用 `--disable-features=WebRtcHideLocalIpsWithMdns` 启动（项目提供 `npm run open:p2p`）
2. 或改用服务器模式（不受影响）
3. 手机浏览器无法加启动参数，因此只需电脑端提供真实 IP 候选

**这也解释了为什么"清空 ICE 服务器"看起来能工作**：清空只消除了对公网 STUN 的依赖，与 mDNS 混淆无关，两者是叠加的两个坑。

### 5.8 WebDAV 必须开 CORS

实测：无 CORS 头时浏览器 fetch 直接 Failed to fetch（预检 OPTIONS 就被拦）；配好 CORS 后 PUT 返回 201。

- 需要 Access-Control-Allow-Origin、-Methods: PUT, GET, PROPFIND, OPTIONS、-Headers: Authorization, Content-Type。
- 演示环境建议用本地 Docker 起一个自己控 CORS 的 WebDAV。
- UI 上必须给失败反馈（CORS 失败在浏览器里无法区分"网络不通"和"被拦"，需在文档/提示里写清楚）。

### 5.9 TipTap v3 的破坏性差异

参考项目多为 v2，直接照抄会踩：

1. StarterKit 必须 StarterKit.configure({ undoRedo: false })，否则内置撤销与 Yjs 撤销栈冲突。
2. 远程光标 class 改名：v2 是 collaboration-cursor__caret，**v3 是 collaboration-carets__caret**（样式表必须跟着改）。
3. 撤销/重做由 @tiptap/extension-collaboration 内置的 yUndoPlugin 提供（实测 v3.35 已包含），不需要额外装包（@tiptap/extension-collaboration-history 在该版本不存在）。
4. 只读模式用 editor.setEditable(false)，不要靠删扩展。

### 5.10 增量同步的真实数字

实测（6238 字中文富文本）：

| 指标 | 数值 |
| --- | --- |
| 全文快照 encodeStateAsUpdate | 15,969 字节 |
| 插入 1 个字符产生的 update | **22 字节** |
| 插入一个代码块 | 77 字节 |
| 5 次段落插入总计 | 288 字节（均 58 字节/次） |

流量面板直接展示 update 事件的字节数即可，数字真实且漂亮。

---

## 6. 功能清单与实现路径

> 每个功能给出：做什么 / 在哪做 / 怎么做 / 怎么验收 / 坑在哪。

### P0 核心功能

#### F1 富文本编辑

- **做什么**：加粗、斜体、标题 H1-H3、有序/无序列表、引用、代码块、行内代码、分隔线、撤销重做。
- **在哪做**：packages/client/src/editor/
- **怎么做**：
  1. Editor 用 StarterKit.configure({ undoRedo: false })（见 §5.9）。
  2. 工具栏用 editor.chain().focus().toggleBold().run() 这类命令；激活态读 editor.isActive('bold')。
  3. 撤销重做调用 editor.commands.undo()，底层由 Collaboration 的 yUndoPlugin 提供，天然是 Yjs-aware 的。
  4. 样式用普通 CSS，不要引入 v2 的远程光标 CSS。
- **验收**：本地单机可完成全部格式操作；撤销重做不破坏同步。
- **坑**：undoRedo 忘记关会导致多人编辑时撤销行为诡异。

#### F2 多端实时同步

- **做什么**：多人同时编辑同一文档，内容实时收敛。
- **在哪做**：packages/shared/src/createProvider.ts + packages/server/src/collab.ts
- **怎么做**：
  1. 服务端：Hocuspocus 挂到自建 HTTPS（§5.5），onLoadDocument/onStoreDocument 可选接入持久化。
  2. 客户端：new Y.Doc() 是唯一真相源，TipTap 通过 Collaboration.configure({ document: doc }) 绑定。
  3. 抽象层 createProvider('ws', ...) 返回 Hocuspocus 适配器。
  4. 房间名直接作为 Hocuspocus 的 name。
- **验收**：两台设备（不同浏览器进程）同编，200ms 内互相可见。
- **坑**：Y.Doc 必须在组件生命周期外创建并复用，不要在 useEffect 里随渲染重建。

#### F3 在线用户与远程光标

- **做什么**：显示当前在线协作者列表，并在编辑区内渲染其他人的光标与选区。
- **在哪做**：packages/client/src/collab/, src/ui/PresencePanel.tsx
- **怎么做**：
  1. 编辑器加 CollaborationCaret.configure({ provider, user: { name, color } })。
  2. 光标渲染需要真实聚焦才会产生 cursor 位置；仅设置选择区不会渲染光标 widget（实测）。
  3. 在线列表读 provider.awareness.getStates()，按 state.user 渲染；awareness.on('change') 时刷新。
  4. 识别"自己"：比对 awareness.clientID。
- **验收**：两个人同时编辑，各自能看到对方带名字标签的光标，且颜色稳定。
- **坑**：颜色必须是 #RRGGBB 六位（v3 会校验），否则光标渲染为透明；光标 class 是 collaboration-carets__caret。

#### F4 连接状态指示

- **做什么**：状态灯显示"已连接 / 重连中 / 已离线"，并区分"已同步"。
- **在哪做**：抽象层归一化（§4.3）+ src/ui/StatusBadge.tsx
- **怎么做**：
  1. 适配器把两套事件映射成 phase。
  2. synced 单独暴露，因为"连上"不等于"数据已同步"（§5.3 的退场前提就是 synced）。
  3. UI 三态 + 一个"已同步"小勾。
- **验收**：拔网线显示重连中，恢复后回到已连接且已同步。
- **坑**：不要在 UI 里直接读底层 provider 字段，否则切换模式时全崩。

### P1 创新功能

#### F5 局域网自动发现（方案已改）

- **做什么**：同网段用户无需手动输入 IP 即可发现可加入的房间；服务端自动通告自身。
- **在哪做**：packages/server/src/discovery.ts + src/room.ts；前端 src/ui/RoomList.tsx
- **怎么做**：
  1. 服务端 dgram 定时向 255.255.255.255:PORT 广播 {service:'colanwrite', host, port, rooms}（实测广播与自身过滤均正常）。
  2. 服务端提供 GET /api/rooms -> [{ code, title, users, updatedAt }]。
  3. 前端进入首页请求 /api/rooms 渲染可加入房间，点击即用短码加入。
  4. 服务端启动时终端打印访问二维码（内容为 https://<lan-ip>:8443/?room=<code>）。
  5. 广播失败时降级为"手动输入地址 / 短码"。
- **验收**：手机扫码直接进房间；首页能看到同服务器所有活跃房间及人数。
- **坑**：不要承诺"浏览器能自动发现"，答辩口径改为"服务端自动通告 + 扫码/房间列表"。

#### F6 短码房间

- **做什么**：6 位短码表示房间，用完即散。
- **在哪做**：packages/server/src/room.ts
- **怎么做**：
  1. 短码字符集去掉易混字符（0/O/1/I/l），例如 Crockford Base32。
  2. 服务端维护 code -> roomName 映射；首次访问 /r/:code 时按需创建。
  3. 房间在最后一个连接断开后延迟 N 分钟回收（可配置）。
  4. 短码与 Hocuspocus 的 name 解耦（code 是给人看的，name 是 CRDT 房间标识）。
- **验收**：输入 6 位码进入同一文档；不同码互不可见。
- **坑**：短码要防碰撞，生成后查表重试。

#### F7 离线编辑与重连合并

- **做什么**：断网继续写，恢复后双向自动合并。
- **在哪做**：packages/client/src/storage/indexeddb.ts；服务端可选持久化
- **怎么做**：
  1. 客户端 new IndexeddbPersistence(room, doc)，监听 synced 事件后再认为本地就绪。
  2. 网络断开时 provider 断开，但 doc 仍在，编辑照常。
  3. 恢复后 provider 重连会做 sync step1/step2，Yjs 自动合并（实测双向合并成功）。
  4. 服务端可选：onStoreDocument 写 Y.encodeStateAsUpdate 到文件，onLoadDocument 读回。**实测重启后能从磁盘恢复**。
- **验收**：断网写入若干段 -> 恢复 -> 两端内容都在，且顺序一致。
- **坑**：IndexeddbPersistence 的 synced 与 provider 的 synced 是两回事，UI 要分开处理。

#### F8 P2P 直连模式

- **做什么**：两浏览器之间直接建 WebRTC 数据通道同步，服务器只做信令介绍。
- **在哪做**：packages/shared/src/createProvider.ts 的 p2p 分支 + packages/server/src/signaling.ts
- **怎么做**：
  1. 信令服务：ws.WebSocketServer({ noServer: true })，实现 subscribe/unsubscribe/publish/ping 四种消息（协议已从官方源码复刻，实测可用）。
  2. 客户端：new WebrtcProvider(room, doc, { signaling: [wssUrl], peerOpts: { config: { iceServers: [] } } })（见 §5.7）。
  3. 模式切换：调用抽象层 createProvider('p2p', ...)，**复用同一个 Y.Doc**，本地内容不丢（实测切换后本地状态完整保留）。
  4. 两端都要切到 p2p 才在同一网络；单端切换会与旧网络脱离（这是正确行为，UI 需提示）。
- **验收**：两端切到 P2P -> 关闭信令服务 -> 已同步的两端继续互编；新节点无法加入（符合预期）。
- **坑**：
  - 必须在 synced === true 之后再关服务（§5.3）。
  - **同一浏览器的多个标签页会走 BroadcastChannel**，看起来"同步成功"实则没走 WebRTC。测试必须用两个独立浏览器实例（实测同浏览器 bcConns 有值、webrtcConns 为 0）。
  - 默认 ICE 会访问公网 STUN，必须清空。

#### F9 用户自带存储（WebDAV）云备份

- **做什么**：把当前文档快照 PUT 到用户自己的 WebDAV，也能从远端拉回。
- **在哪做**：packages/client/src/storage/webdav.ts + src/ui/SettingsPane.tsx
- **怎么做**：
  1. 设置页收集：地址、用户名、密码（或 token）、目标路径。
  2. **凭据只存 localStorage，永不发往本项目服务端**。
  3. 备份：fetch(url, { method: 'PUT', headers: { Authorization: 'Basic ' + btoa(u+':'+p) }, body: Y.encodeStateAsUpdate(doc) })。
  4. 恢复：GET 回字节后 Y.applyUpdate(doc, bytes)（CRDT 合并语义，不做覆盖式还原）。
  5. 可选：额外存一份 JSON 便于外部查看。
- **验收**：备份后能在网盘看到文件；另一设备拉取后内容一致。
- **坑**：目标 WebDAV 必须开 CORS（§5.8），否则必然失败；Basic 认证在 HTTPS 下才安全；错误提示要能区分 401/404/CORS 失败。

### P2 扩展功能

#### F10 版本历史回放

- **做什么**：按时间轴回放文档演进。
- **在哪做**：packages/client/src/collab/history.ts
- **怎么做**：
  1. 监听 doc.on('update', (u, origin) => log.push({ t: Date.now(), u }))。
  2. 回放时新建一个空 Y.Doc，按序 applyUpdate，每一步导出渲染。
  3. 实测：5 次编辑重放，快照序列正确，最终结构与实时文档一致。
- **验收**：拖动时间轴能看到文档逐步成形。
- **坑**：日志要在会话开始时清零；长会话需要设上限（如 2000 条）防内存膨胀。

#### F11 流量统计面板

- **做什么**：展示单次编辑产生的网络字节数与累计量。
- **在哪做**：packages/client/src/collab/metrics.ts
- **怎么做**：
  1. doc.on('update', u => bytes += u.length) 得到"产生量"。
  2. provider 层若能拿到原始帧大小则统计"实际传输量"；拿不到时就展示"产生量"并注明口径。
  3. UI 展示最近一次编辑字节数与累计值。
- **验收**：输入一个字显示约 20-30 字节。
- **坑**：口径必须在 UI 上写清楚（是 CRDT update 字节，不是含 WebSocket 帧头的字节）。

#### F12 只读观察者模式

- **做什么**：教师/组长旁听，能看不能改。
- **在哪做**：packages/shared/src/createProvider.ts + 服务端鉴权
- **怎么做**：
  1. 客户端 editor.setEditable(false) 隐藏工具栏。
  2. 服务端用 Hocuspocus 的 onAuthenticate 下发只读标记，beforeHandleMessage 中拒绝来自只读连接的内容类消息。
  3. 只读连接仍需接收 awareness，光标可见。
- **验收**：观察者能看到实时光标，但输入被拒。
- **坑**：只在客户端禁用是可绕过的，必须服务端拦截写操作。

#### F13 Word/WPS 桥接（低优先）

- **做什么**：导入/导出 docx 的桥，非协作主战场。
- **建议**：时间不足时不做。若要做，用 mammoth（docx->HTML）与 docx（HTML->docx）在客户端转换，转成 ProseMirror JSON 后写入 Y.Doc。

### 业务形态扩展（收集表 / 选课）

> 以下两项是"文档协同"之上的业务形态。它们的关键约束见 §4.5，尤其是配额裁决不能交给 CRDT。

#### F14 在线收集表

- **做什么**：一张表多人同时填写，逐行提交，实时看到他人填写进度；支持列类型（文本/数字/选项/时间）。
- **在哪做**：packages/shared/src/table.ts + packages/client/src/editor/table/
- **数据结构**：Y.Doc 下挂 Y.Array('rows')，每行是一个 Y.Map，key 为列名。
- **怎么做**：
  1. 单元格编辑用 row.set(colKey, value)，实测单格修改仅 43 字节。
  2. 新增行用 rows.push([new Y.Map()])，实测 108-114 字节。
  3. UI 用虚拟列表，只渲染可视区域（3000 行时全量快照 444 KB）。
  4. 超过 3000 行改为分片多文档（§4.5.6），前端按需订阅。
  5. 汇总统计交给服务端聚合，不要在前端遍历全部分片。
- **验收**：20 人同时填写 1000 行表格，18ms 内全部同步；并发各写一行 98ms 内收敛（均为实测值）。
- **坑**：
  - 行顺序：Y.Array 的并发插入顺序是确定的，但不等于"提交时间顺序"，展示时需另加时间戳排序。
  - 整表快照随行数线性增长，是首屏慢的主因，不是写入慢。
  - 删除行用 rows.delete(index, 1)，但并发删除可能误删相邻行，建议标记删除而非物理删除。

#### F15 选课系统（配额型）

- **做什么**：课程容量有限，学生选课不能超额；支持退课、名额公示。
- **在哪做**：packages/server/src/enroll.ts（权威裁决）+ packages/client/src/ui/Enroll/（展示）
- **关键前提**：名额不能放在 CRDT 里。实测证明并发选课会"两人都成功、计数只加 1"（§4.5.2）。
- **怎么做**：
  1. 服务端维护权威状态：courseId、capacity、roster（Set）、version。
  2. 选课请求进单课程串行队列，原子判断 used < capacity 且 roster 无该学生。
  3. 通过 WebSocket 推送裁决结果；客户端收到 ok:true 后才写入协同文档的展示行。
  4. 客户端用 nonce 保证幂等，防重复提交。
  5. 裁决状态定期落盘，服务重启后恢复（否则违反 §5.3）。
  6. 退课走同一队列，释放名额后递增 version 并广播。
- **验收**：
  - 容量 10、50 人同时抢，最终恰好 10 人成功，无超额。
  - 同一学生重复提交，仅记 1 次。
  - 服务端重启后名额状态不丢。
- **坑**：
  - 离线不能直接占名额。允许离线填写"意向"（走 CRDT），联网后提交正式请求。
  - 多实例部署时内存态会失效，必须换 Redis 原子操作或数据库行锁。
  - 客户端乐观展示必须可回滚，否则失败提示与界面不一致。

#### F16 服务能力声明（已实现）

- **状态**：`GET /api/info` 与 `/api/health` 已实现；full / backend / p2p / signaling 四种模式返回一致结构。
- **做什么**：让服务端明确声明"我是谁、提供哪些能力、协议版本是多少"，供前端、部署检查与第三方工具发现。
- **在哪做**：`packages/server/src/http-api.ts`，可选 `/.well-known/colanwrite.json` 别名。
- **怎么做**：
  1. `GET /api/info` 无需鉴权，返回固定结构，不包含在线人数、磁盘路径、令牌等敏感信息。
  2. 字段至少包含：`service`、`protocol`、`version`、`capabilities`（collab / signaling / rooms / password / readonly / export）、`endpoints`。
  3. 旧服务端没有该接口时，客户端收到 404 后按"基础能力"降级。
  4. UDP 通告可附加 `protocol` 与能力摘要，便于 `npm run discover` 显示版本。
  5. `/api/health` 保持最小响应，避免监控探针依赖能力字段。
- **验收**：
  - `curl /api/info` 返回稳定 JSON，重启后 `version` 不变、能力与启动模式一致。
  - 以 `--no-static` 启动时，能力中明确标记 `static: false`。
  - 日志与响应中不出现管理令牌、口令、数据目录。
- **坑**：能力声明只能描述"服务端支持什么"，不能作为安全边界；真正的写权限仍由 Hocuspocus 鉴权强制。

#### F17 文档导出

- **做什么**：把当前房间正文导出为 Markdown、HTML 或 PDF，供提交作业、归档与打印。
- **在哪做**：`packages/client/src/export/`（C 线），读取 TipTap 编辑器与 Y.Doc，不改协议。
- **分阶段**：
  1. P1：Markdown、HTML、打印 / PDF。纯客户端，不经过服务端。
  2. P2：docx 导出（与 F13 的导入桥接共用转换库）、大文档服务端导出。
- **怎么做**：
  1. Markdown：遍历 ProseMirror JSON，映射标题、列表、引用、代码块、表格、任务项、链接。
  2. HTML：取 `editor.getHTML()`，内联一份最小打印样式，避免依赖页面 CSS。
  3. PDF：独立打印样式表 + `window.print()`；分页避免截断表格行。
  4. 文件名：`房间标题-短码-YYYYMMDD.ext`，清理路径分隔符。
  5. 观察者可以导出；历史回放只导出当前快照，不导出"回放视图"。
- **验收**：
  - 标题、列表、代码块、表格、任务项、链接往返可读。
  - 中文与 emoji 不乱码；HTML 导出不包含脚本，避免 XSS。
  - 3000 字以上文档导出不阻塞主线程超过 200ms（可放到 `requestIdleCallback`）。
- **坑**：
  - 不要用 `innerHTML` 直接拼未转义内容。
  - 任务项与表格是 TipTap 扩展节点，Markdown 映射需要显式处理。
  - 导出期间不要修改 Y.Doc；只读快照，避免把导出操作记进历史。

---

## 7. 关键实现路径（代码级要点）

### 7.1 服务端单端口启动顺序

```text
1. gen-cert.ts -> 生成本机 IP SAN 证书（首次运行）
2. https.createServer({key, cert}, requestHandler)
3. requestHandler 按 url 分流：
     /api/*       -> JSON 接口
     /collab      -> hocuspocus.requestHandler(req, res)
     其他          -> 静态文件（vite build 产物）
4. server.on('upgrade') 分流：
     /signaling   -> signalingWss.handleUpgrade(...)
     其他          -> hocuspocus.httpServer.emit('upgrade', ...)
5. server.listen(8443, '0.0.0.0')
6. discovery.start()   <- UDP 广播
7. 打印二维码与所有可用地址
```

### 7.2 客户端启动顺序

```text
1. 解析 URL：?room=<code> 或 /r/<code>
2. new Y.Doc()
3. new IndexeddbPersistence(room, doc)   <- 先挂本地，保证离线可用
4. provider = createProvider(mode, doc, ...)
5. new Editor({ extensions: [StarterKit({undoRedo:false}), Collaboration({document:doc}), CollaborationCaret({provider, user})] })
6. 订阅 provider.status / synced -> 更新 UI
7. 注册 Service Worker（仅 HTTPS 生效）
```

**顺序很重要**：IndexedDB 必须在 provider 之前挂载，否则首屏可能空白等网络。

### 7.3 重连策略（reconnect() 实现要点）

| 场景 | ws 模式 | p2p 模式 |
| --- | --- | --- |
| 网络短暂中断 | provider 自动重试（maxAttempts: 0 无限） | 自动重连信令与对端 |
| 服务端重启 | **自动重试会卡死，必须销毁重建** | 无需处理，自动恢复 |
| 从 p2p 切回 ws | 新建 provider | 销毁 p2p provider |

实现：reconnect() 内对 ws 做 old.destroy() 后再 newAdapter(sameDoc)，对 p2p 检查 webrtcConns 是否为空再决定是否重建。

### 7.4 UI 状态机

```text
connecting --synced--> online --断网--> reconnecting --恢复--> online
    |                                   |
    └------------失败-------------------> offline（提供"手动重连"按钮）
```

---

## 8. 团队分工（按实测工作量校准）

| 成员 | 角色 | 核心职责 | 交付物 |
| --- | --- | --- | --- |
| A | 协同核心与编辑器 | Provider 抽象层、TipTap 绑定、远程光标、在线列表、状态机、y-indexeddb、冲突与重连测试 | packages/shared、client/src/editor、client/src/collab |
| B | 传输与服务器 | **单端口 TLS 服务**、Hocuspocus 挂载、**自建 wss 信令**、UDP 广播、短码房间、PWA 配置、证书工具 | packages/server、scripts/ |
| C | 存储、界面与交付 | 页面布局与 UI、WebDAV 客户端与设置页、流量面板、版本回放（可选）、本地 WebDAV 演示环境、报告/视频/PPT | client/src/ui、client/src/storage |

**若实现 F14/F15（收集表/选课）的额外分工**：F15 的权威裁决服务归 B（服务端串行与落盘），F14 的数据结构与虚拟列表归 A，选课 UI 与名额公示归 C。**注意 F15 不是纯 CRDT 任务，排期时不要按"加个表"估工**。

**关键变化**：原分工低估了传输层。B 的交付不是"跑起 Hocuspocus 默认端口"，而是 **HTTPS + 端口复用 + 自建 wss 信令 + 证书工具**这一整套。建议把"TLS 与端口复用"单列为第 2 周独立交付物。

### 8.1 协作规则

1. 第 1 周全员一起完成 §10 的验收清单，任一硬项不通过则集体换方案。
2. 第 2 周前冻结 packages/shared 的 CollabProvider 接口与 createProvider 签名。
3. 每人独立分支，每周合 dev；第 9 周冻结功能只修 bug。
4. 每周 30 分钟同步会，卡点当场定支援人。
5. 保底顺序：P0 > F5/F7 > F8/F9 > P2，第 7 周 F8/F9 未通即砍。

---

## 9. 进度计划（10 周）

| 周 | A | B | C | 里程碑 |
| --- | --- | --- | --- | --- |
| 1 | 跑通 TipTap+Yjs+Hocuspocus | **HTTPS + 证书 + 单端口复用跑通**，实测两台机器 | 定页面结构与视觉 | §10 验收清单全绿 |
| 2 | 冻结抽象层接口，接 Editor | Hocuspocus 挂载 + wss 信令 + 短码 | 页面骨架 | 局域网 HTTPS 协同跑通 |
| 3 | 工具栏 + 实时同步 | 房间 API + UDP 广播 | 编辑页 UI | 核心编辑闭环 |
| 4 | 远程光标 + 在线列表 + 状态机 | 发现联调 + 降级路径 | 在线面板 + 设置页 | **P0 完成** |
| 5 | y-indexeddb 离线持久化 | PWA 配置 + 离线壳验证 | 流量面板 | 离线可用 |
| 6 | 断网重连与合并测试 | P2P 模式 + 信令 + 空 ICE 配置 | WebDAV 设置页 + 备份 | 离线重连可演示 |
| 7 | 冲突边界 + 重连策略打磨 | **退场演示**（等待 synced 再关服务） | WebDAV 拉取 + CORS 联调 | P2P/WebDAV 定型或砍 |
| 8 | 联调 | 联调 + 性能检查 | 版本回放（可选）+ 报告 | 功能冻结 |
| 9 | 修 bug | 修 bug | 报告、视频、PPT、**全流程彩排** | 交付物就绪 |
| 10 | 答辩 | 答辩 | 答辩 | 结题 |

---

## 10. 第 1 周可行性验收清单（硬门槛）

任一未通过，需在周会上决策是否调整路线：

- [ ] 两台设备（不同浏览器**进程**）经局域网 HTTPS 打开页面
- [ ] 同一文档双向实时同步，延迟肉眼无感（实测约 15ms）
- [ ] 远程光标与在线列表正确显示（含颜色与名字）
- [ ] collaboration-carets__caret 样式生效（v3 class 名）
- [ ] Service Worker 注册成功（证书被系统信任后）
- [ ] 关闭 Web 服务后刷新页面仍能加载（PWA 壳）
- [ ] 断网写入 -> 恢复网络 -> 双向合并成功
- [ ] 两端切 P2P -> **等待已同步** -> 关闭信令 -> 仍可互编
- [ ] 新节点在信令关闭后无法加入（符合预期）
- [ ] WebDAV 备份 PUT 返回 2xx（已配置 CORS 的服务）
- [ ] 流量面板显示单字约 20-30 字节
- [ ] 收集表：20 人并发填写，全员在 200ms 内看到一致内容
- [ ] 选课：容量 10、50 人并发抢，最终恰好 10 人成功且无超额（服务端裁决）
- [ ] 选课：同一学生重复提交仅记 1 次
- [ ] 方案 B：50 人并发连接，全部同步完成（实测 173ms 内）
- [ ] 方案 B：多房间并行隔离正确（20 房间 × 10 人）
- [ ] 方案 A：8 人全连接，单点写入 300ms 内全员可见

---

## 11. 演示脚本（约 6 分钟）

> 与实测约束严格对齐，顺序不可调换。

1. **打开即用**：两台设备扫码进入同一房间，展示房间列表与在线用户（F5/F6）。
2. **实时协同**：同时编辑，展示双方光标与富文本格式（F1/F2/F3）。
3. **增量带宽**：打开流量面板，输入一个字，展示 20-30 字节（F11）。
4. **断网续写**：拔掉一台的网络，继续写，面板显示"重连中"；恢复后内容自动合并（F7/F4）。
5. **P2P 退场**（核心亮点）：
   - 两端切到 P2P 模式；
   - **等待状态灯出现"已同步"**（关键，§5.3）；
   - 关闭信令服务；
   - 继续互编，展示同步仍然正常；
   - 新开一个页面，展示无法加入（说明"新节点需要信令"）。
6. **存储自主**：配置 WebDAV -> 备份 -> 网盘查看文件 -> 另一设备拉取恢复（F9）。
7. **页面存活**：关闭 Web 服务，刷新已打开的页面仍能加载（PWA）。

### 11.1 双方案演示切换

在演示开始时用一张对照表说明两套方案（§0.1），然后按场景选择：

- **方案 A 演示**（2-3 台设备）：用 `npm run serve:p2p` 启动，只跑信令；演示 P2P 直连与"关服务器协作继续"。
- **方案 B 演示**（全班）：用 `npm run serve:full` 启动完整服务；演示大规模并发、收集表、选课裁决。

两者的前端产物完全相同，可在同一台机器上先后启动，直观体现"同一份代码，两种形态"。

### 11.2 业务形态演示（若已实现 F14/F15）

8. **收集表**：全员同时填写一张表，各自行实时出现，展示他人正在填写的单元格高亮。
9. **选课名额**（体现架构取舍）：
   - 展示课程容量 10，全班同时点选课；
   - 结果恰好 10 人成功，其余收到"已满"；
   - 讲解要点：**名额由服务端串行裁决，CRDT 只负责展示**，因为并发选课在纯 CRDT 下会超额（可现场说明实测数据）。

---

## 12. 风险登记

| 风险 | 等级 | 触发条件 | 应对 |
| --- | --- | --- | --- |
| 证书未受信任导致 SW 失败 | 高 | 现场未导入根证书 | 演示前统一导入；备用 --ignore-certificate-errors |
| HTTPS 未就绪 | 高 | 第 1 周未打通 | 退化为纯 HTTP，砍掉 PWA 演示与 P2P 加密，明确告知 |
| 校园网 AP 隔离 | 高 | 客户端之间无法直连 | 主线走 WebSocket；P2P 仅作增强 |
| Hocuspocus 客户端不自动重连 | 中 | 服务端重启 | 实现 reconnect() 销毁重建（§5.3） |
| 退场演示时机错误 | 中 | 未等 synced 就关服务 | 演示脚本强制等"已同步"指示 |
| WebDAV CORS 配不通 | 中 | 用第三方网盘 | 用本地 Docker WebDAV；仍不行则标记实验性 |
| UDP 广播被隔离 | 中 | 网络设备过滤广播 | 降级为扫码 / 手动短码 |
| Node 版本不一致 | 中 | 队友用 Node 20 | .nvmrc + engines 校验，统一 Node 22 |
| TipTap v2 参考项目误导 | 中 | 照抄 v2 代码 | §5.9 三条差异提前同步给全员 |
| 同标签页误判 P2P 成功 | 中 | 测试方式错误 | 强制用两个独立浏览器实例测试 |
| 用 CRDT 做名额导致超额 | 高 | 选课/投票直接写 Y.Map 计数 | 名额走服务端串行裁决，CRDT 只存展示数据（§4.5.2） |
| P2P 人数过多建连过慢 | 中 | 课堂 20+ 人用 P2P | 超过 8 人切 ws；10 人 P2P 实测需 25 秒建连（§4.5.7） |
| 收集表过大首屏卡顿 | 中 | 单文档超过 3000 行 | 按片分文档 + 虚拟列表（§4.5.6） |

---

## 13. 附录

### 13.1 实测环境

- OS：Windows 11
- Node：22.19.0
- 浏览器：Microsoft Edge（Chromium），Playwright 驱动
- 网络：单机多网卡，含 <局域网IP> / <局域网IP> / <局域网IP>

### 13.2 命令备忘

```bash
# 生成证书（自动枚举本机 IP 写入 SAN）
node scripts/gen-cert.ts

# 信任证书（Windows，演示机需执行）
certutil -user -addstore Root packages/server/certs/cert.pem

# 启动（单端口）
npm run dev:server     # https://0.0.0.0:8443

# 测试 P2P 必须用两个独立浏览器实例，不能是同浏览器的两个标签页
```

### 13.3 与原始交接文档的差异摘要

| 项 | 原文档 | 本文档 |
| --- | --- | --- |
| HTTPS | 列为"中等风险，可选" | **提升为前置必做**，并给出信任证书的具体步骤 |
| 信令 | 用 y-webrtc 官方服务 | **必须自建 wss 中继**（官方无 TLS） |
| 局域网发现 | 浏览器 UDP | **服务端 UDP + 房间 API + 扫码** |
| P2P 退场 | 关闭服务器即可 | **必须在 synced 之后**，且用独立浏览器实例验证 |
| 服务端重启 | 未提及 | Hocuspocus 需**销毁重建 provider** |
| STUN | 未提及 | **清空 ICE 服务器**以做到真正无公网依赖 |
| Node 版本 | 未提及 | **>= 22** |
| TipTap | 未提版本差异 | v2->v3 三处破坏性差异 |
| 语言 | 未明确 | **全栈 TypeScript**，含理由与版本锁定 |
| 握手流程 | 未描述 | 新增 §4.4，含实测报文序列与拓扑差异 |
| 大规模 | 未涉及 | 新增 §4.5，含实测容量基线、CRDT 边界、三层架构 |
| 选课/收集表 | 未涉及 | 新增 F14/F15；**名额必须服务端裁决**，CRDT 不能保证 |
| 交付形态 | 单一形态 | **明确两套方案**：A(P2P 小规模) / B(单机服务端大规模)，同一代码库 |
| 容量数据 | 无 | §4.6.2 实测：单机 500 并发 / P2P 20 节点，含内存与延迟 |
