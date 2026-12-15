# 技术决策记录

本文件记录经过实测验证的关键决策，避免后续重复踩坑。完整论证见 [project.md](../project.md)。

## ADR-001：全栈 TypeScript

**决策**：前端、服务端、脚本统一使用 TypeScript。

**理由**：Yjs、y-protocols、TipTap、Hocuspocus、y-webrtc 均为 TS 原生实现，协同协议是私有二进制格式。
换语言意味着重写 YATA 算法与感知协议，不可行。

## ADR-002：抽象层 createProvider(mode)

**决策**：全部协作逻辑经由 `packages/shared/src/createProvider.ts`，UI 不直接接触底层 provider。

**理由**：两套 provider 的事件名与语义不同（Hocuspocus 的 status 是字符串枚举，
y-webrtc 的是布尔值），必须在适配器里归一化，否则切换模式时 UI 全面崩坏。

## ADR-003：证书必须被系统信任

**决策**：首次运行自动生成本地 CA（`ca.pem`）与由它签发的服务器证书；服务器证书 SAN 覆盖
本机所有 IPv4、`localhost`、`127.0.0.1`、主机名与 `PUBLIC_HOST`，并要求人工把 CA 导入信任库一次。
换 IP 时自动用同一 CA 重签服务器证书（运行期间也会热替换），客户端无需重新导入。

**理由**：实测确认——HTTPS 下若证书未被信任，`crypto.subtle` 可用但 **Service Worker 注册抛 SecurityError**，
PWA 离线能力完全失效。这是项目"服务器退场"叙事的前提，不能省。
校园网 DHCP 会让 IP 每次启动变化，如果每次重签都换一张自签名证书，就必须反复导入信任；
使用固定本地 CA 后，只需信任一次，之后 IP 变化对证书而言是透明的。

## ADR-004：自建 wss 信令

**决策**：不用 y-webrtc 官方 `bin/server.js`，自建 `packages/server/src/signaling.ts`。

**理由**：官方实现内部写死 `http.createServer`，无 TLS 选项。
而 HTTPS 页面禁止连接 `ws://`（混合内容），因此必须提供 `wss://`。
自建量为四种消息（subscribe/unsubscribe/publish/ping），成本低、可控。

## ADR-005：P2P 清空 STUN

**决策**：`peerOpts: { config: { iceServers: [] } }`。

**理由**：simple-peer 默认访问 `stun.l.google.com` 与 `stun.twilio.com`，
与"不依赖公网"目标冲突，且在无外网环境会拖慢建连。
实测确认局域网内清空 ICE 服务器后仍可直连（host candidate 足够）。

## ADR-006：P2P 测试必须用独立浏览器进程

**决策**：验收与测试一律用独立浏览器进程，不接受"同浏览器多标签"的结果。

**理由**：同浏览器的标签页通过 BroadcastChannel 直接通信，绕开 WebRTC。
表现为 `bcConns > 0` 且 `webrtcConns === 0`，会造成"P2P 成功"的假象。

## ADR-007：提供显式 reconnect()

**决策**：`CollabProvider.reconnect()` 为必需接口，实现为销毁重建。

**理由**：自动重连行为不可依赖。实测矩阵：

| 环境 | 服务端重启后自动恢复 |
| --- | --- |
| 浏览器 + wss | 通常可以 |
| 浏览器 + ws | 可以 |
| Node ws + 自签名 wss | **可能永久卡死** |
| Node ws + 明文 ws | 可以 |

由于存在卡死路径，接口上提供确定性的恢复手段，UI 在长时间 reconnecting 时自动兜底。

## ADR-008：名额类业务不走 CRDT

**决策**：选课、投票等有配额约束的功能，由服务端串行裁决，CRDT 只存展示数据。

**理由**：实测确认。容量为 1 时两人并发选课：
- `Y.Array` 追加 → 2 条记录（超额）
- `Y.Map` 学号为 key → 2 个 key（超额）
- `Y.Map` 计数器 +1 → 计数=1、名单=2（账实不符）

第三种最危险：双方本地都收到"成功"，合并后规则被静默破坏，且无法撤回已发出的提示。

## ADR-009：局域网发现放服务端

**决策**：服务端用 `dgram` 广播自身信息，客户端通过 `/api/rooms` 或扫码加入。

**理由**：浏览器没有任何 UDP / mDNS API，
"打开页面自动发现同网段用户"在纯前端不可能实现。原方案不可行，已替换。

## ADR-010：单端口复用

**决策**：一个 HTTPS 端口同时承载静态页、`/collab`、`/signaling`、`/api`。

**理由**：部署只需一个端口、一张证书，演示时少一个失败点。
Hocuspocus 内部自建 http 服务且无 https 选项，
解法是把它绑在内网回环随机端口，由外层 TLS 服务转发 `request` 与 `upgrade`。
实测确认两种模式在同一端口下均可正常工作。
