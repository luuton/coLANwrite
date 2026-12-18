# 部署前端到 Cloudflare Pages

> 本文只讲**前端静态站**的部署，同时包含 Cloudflare 要填的配置、环境变量、本地命令对照、路径表与验证流程。
> 协同服务（`/collab`、`/signaling`、`/enroll-ws`、`/api`）仍需另找一台机器运行，见文末「后端怎么办」。

---

## 一、为什么这样切分

Cloudflare 免费版适合托管静态资源，不适合跑协同服务：

| 需求 | Cloudflare Pages | 说明 |
| --- | --- | --- |
| 静态文件 | ✅ 免费不限流量 | 页面壳、JS、CSS、PWA |
| HTTPS 真证书 | ✅ 自动签发 | 解决自签名证书的摩擦 |
| 长时间 WebSocket | ⚠️ 有限制 | 心跳计入请求数，易撞额度 |
| 常驻内存状态机 | ❌ 不支持 | Passive/On-demand 模型 |

所以：**页面交给 Cloudflare，协同交给自己的服务器。**

---

## 二、部署步骤

### 1. 连接仓库

Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** → **Connect to Git**

选择仓库（如 `luuton/coLANwrite`），然后在构建设置里填：

| 字段 | 值 |
| --- | --- |
| Production branch | `master` |
| Framework preset | `None`（不要选 Vite，预设的构建命令不对） |
| **Build command** | `npm run build:client` |
| **Build output directory** | `packages/client/dist` |
| **Root directory** | （留空，**必须是仓库根**） |

三处**必须精确一致**（Build command、Build output directory、Root directory），其余可忽略。

#### Root directory 为什么留空

`packages/client/package.json` 依赖了 `@colanwrite/shared`，它是 npm workspace 成员。
只在 `packages/client` 目录构建时，npm 找不到这个包，会报：

```text
Cannot find module '@colanwrite/shared'
```

留空表示「在仓库根安装依赖」，workspace 才会被正确链接。

#### Build command 为什么不是 `cd packages/client && npm run build`

那样会跳过 workspace 安装步骤。`npm run build:client` 内部是
`npm run build -w @colanwrite/client`，`-w` 会带上 workspace 上下文。

### 2. 环境变量

#### 构建时（Cloudflare 环境变量）

**一个都不需要。**

前端代码里没有任何 `import.meta.env` 的使用，后端地址是**运行时**通过 URL 参数或界面设置的，不参与构建。

只有一个可选项：

| 变量 | 值 | 何时需要 |
| --- | --- | --- |
| `NODE_VERSION` | `22.19.0` | 仅当 Cloudflare 用了低于 22.6 的版本导致构建失败 |

仓库根已有 `.node-version`（内容 `22.19.0`），Cloudflare 会自动读取，通常不用手动设。

#### 运行时（就是 URL 参数，不叫环境变量）

| 参数 | 示例 | 作用 |
| --- | --- | --- |
| `server` | `?server=<局域网IP>:8443` | 指定协同服务地址 |
| `mode` | `?mode=p2p` | 协作模式，`ws` 或 `p2p` |
| `room` | `?room=ABC234` | 直接进入某个房间 |

组合使用：

```text
https://<项目>.pages.dev/?server=<局域网IP>:8443&mode=ws&room=ABC234
```

`server` 也可以省掉——在界面左侧「服务」面板点「设置」，在「服务地址」里填一次，会存进浏览器 localStorage（`colanwrite:backend`）。

### 3. 触发构建

推送 `master` 即自动构建。首次部署完成后会得到一个 `*.pages.dev` 域名。

---

## 三、构建输出与限制（以实际构建为准）

以下数字来自 v0.4.0 本地按 Cloudflare 命令（`npm ci` + `npm run build:client`）构建的产物；
不同版本与依赖会导致体积/文件数变化，**以构建输出为准**：

| 项 | 值（v0.4.0 当前） | Cloudflare 限制 | 是否通过 |
| --- | --- | --- | --- |
| 产物总大小 | 约 11.4 MiB | — | ✅ |
| 文件数 | 19 | 20,000 | ✅ |
| 最大单文件 | 约 6.3 MiB（`.js.map`） | 25 MB | ✅ |

构建耗时取决于 Cloudflare 机器、缓存与依赖下载速度，以实际构建日志为准。

**关于 sourcemap**：最大那个文件是 `.js.map`。生产环境可以关掉以减小体积，
但当前远未触及限制，保留有助于线上排查问题。

---

## 四、本地命令对照与路径

### 构建

```bash
npm install          # 首次
npm run build:client # 或 npm run build（同义）
```

产物在 `packages/client/dist`（v0.4.0 当前约 11.4 MiB / 19 个文件，以构建输出为准）。

### 预览生产构建

```bash
npm run preview:client
# → http://localhost:4173/
```

这是**构建产物**的预览，不是开发服务器。用它验证的才是 Cloudflare 上会跑的东西。

> `localhost` 被视为安全上下文，所以此环境下 Service Worker 正常工作。
> 换成局域网 IP（如 `http://<局域网IP>:4173`）会失去安全上下文，PWA 失效。

### 开发（热更新）

```bash
npm run dev:client
# → http://localhost:5173/
# /api、/collab、/signaling、/enroll-ws 代理到 https://127.0.0.1:8443
```

### 起协同后端

```bash
npm run cert        # 首次，生成 TLS 证书
npm run dev:full    # 单端口 8443，页面 + 协同 + 信令 + API
```

### 路径对照表

| 用途 | 路径 |
| --- | --- |
| Cloudflare 输出目录 | `packages/client/dist` |
| 本地预览访问 | `http://localhost:4173/` |
| 开发服务器 | `http://localhost:5173/` |
| 后端默认端口 | `8443` |
| 构建配置 | `packages/client/vite.config.ts` |
| PWA 产物 | `dist/sw.js`、`dist/manifest.webmanifest` |
| 证书目录 | `packages/server/certs/`（已 gitignore） |

### 最小验证流程（本地模拟 Cloudflare）

```bash
npm ci                       # 模拟 Cloudflare 的安装
npm run build:client         # 模拟 Cloudflare 的构建
npm run preview:client       # 用产物起本地服务
```

然后打开 `http://localhost:4173/`，应该看到：

1. 首页正常渲染
2. 左侧「离线能力」显示 **页面已缓存，可离线打开**
3. 左侧「服务」面板可点「设置」填写服务地址

这三条都正常，说明部署到 Cloudflare 后不会有意外。

---

## 五、部署后必须做的一件事：指定后端地址

Cloudflare 只提供页面，页面不知道你的协同服务在哪。有两种方式：

### 方式一：URL 参数（临时试用）

```text
https://<项目>.pages.dev/?server=<局域网IP>:8443
```

### 方式二：界面设置（推荐，会记住）

打开页面 → 左侧「服务」面板 → 点「设置」→ 在「服务地址」填入地址 → 保存并重连。
地址保存在浏览器 localStorage，下次自动使用。

**地址格式**：

| 后端位置 | 填什么 |
| --- | --- |
| 局域网机器 | `<局域网IP>:8443` |
| 公网服务器（有域名） | `https://<域名>` |
| 公网服务器（直接 IP） | `https://<服务器公网IP>:8443` |

程序会自动补协议、去掉多余路径。

---

## 六、两个必须知道的限制

### 1. HTTPS 页面只能连 HTTPS 后端

浏览器禁止 HTTPS 页面发起 `ws://` 连接（混合内容）。
如果后端只有 HTTP，前端会连不上，且**浏览器不会给出明确错误**。

所以后端必须是 HTTPS。局域网自签名证书可以，但见下一条。

### 2. 自签名证书仍需用户手动信任一次

Cloudflare 的真证书只覆盖**页面本身**。当页面去连
`wss://<局域网IP>:8443` 时，浏览器检查的是**那台机器**的证书。
自签名证书会触发警告，WebSocket 连接被拒绝。

**规避方法**：在「服务」面板点「打开服务地址（信任证书）」，或在「设置」里点「打开服务地址（检查证书）」，
先在新窗口访问一次 `https://<局域网IP>:8443/api/health` 并接受证书，再回来保存/重连。
这一步无法跳过，除非给后端也配真证书（需要域名指向内网 IP，运维成本较高）。

> 如果后端是公网服务器 + Let's Encrypt 证书，则完全没有这个问题。

---

## 七、后端怎么办

| 场景 | 后端位置 | 注意事项 |
| --- | --- | --- |
| 演示（同处一室） | 局域网某台机器 | 自签名证书需手动信任一次 |
| 远程访问 | 云服务器 | 建议配域名 + Let's Encrypt |
| 不想跑后端 | — | 页面能看，但无法协作 |

启动后端（页面已在 Cloudflare，不需要再提供静态页）：

```bash
npm run dev:backend
```

它会打印所有后端地址，把其中一个填进前端「服务」面板的「服务地址」设置即可。
如果还想从同一台机器打开页面，用 `npm run dev:full`。

---

## 八、常见问题

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| 构建失败 `Cannot find module '@colanwrite/shared'` | Root directory 填成了 `packages/client` | 改为留空 |
| 构建失败 `tsc not found` 之类 | 依赖没装 | 确认 Build command 是 `npm run build:client`（不是 `cd packages/client && npm run build`） |
| 页面能开但连不上后端 | 后端地址未设置 | 用「服务」面板的「设置」填写服务地址 |
| 填了地址仍连不上 | HTTPS 页面填了 http 地址，或后端证书未被信任 | 改用 https，并按「打开服务地址（信任证书）/（检查证书）」在新窗口接受证书；或给后端配受信任证书 |
| 「离线能力」显示「需要安全连接（HTTPS）才能启用离线缓存」 | 当前页面不是 HTTPS 安全上下文（或页面证书未被信任） | 用 Cloudflare 的 HTTPS 页面打开；本地预览用 `http://localhost:4173/` |
| 「离线能力」显示「此浏览器不支持离线缓存」 | 浏览器不支持 Service Worker | 换用支持 PWA 的浏览器；不影响在线协作 |
| 「离线能力」显示「离线缓存启用失败」 | Service Worker 注册失败（常见于证书不受信任或浏览器策略） | 检查页面证书与浏览器设置，或刷新重试 |
| 修改后页面没更新 | Service Worker 缓存 | 硬刷新（Ctrl+Shift+R），或点页面上的「有新版本，点击刷新」，或用无痕窗口 |

> 说明：「离线能力」面板反映的是**当前页面**能否离线缓存，与后端证书是否被信任无关。后端证书不受信只会导致连接/同步失败。

---

## 九、验证部署是否成功

1. 打开 `https://<项目>.pages.dev/`，应能看到首页
2. 左侧「离线能力」显示 **页面已缓存，可离线打开**
3. 左侧「服务」显示当前服务地址（未设置时显示「与当前页面相同」/当前页面地址）
4. 填入服务地址后，「加入房间」按钮变为可用
5. 创建房间后，「状态」应显示 **已连接 / 已同步**

第 5 步成功，说明整条链路（静态站 → 跨源 API → 跨源 WSS）都通了。
