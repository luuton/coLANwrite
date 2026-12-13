# 部署前端到 Cloudflare Pages

> 本文只讲**前端静态站**的部署。协同服务（`/collab`、`/signaling`、`/api`）
> 仍需另找一台机器运行，见文末「后端怎么办」。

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

选择 `luuton/coLANwrite`，然后在构建设置里填：

| 字段 | 值 |
| --- | --- |
| Production branch | `master` |
| Framework preset | `None`（不要选 Vite，预设的构建命令不对） |
| Build command | `npm run build:client` |
| Build output directory | `packages/client/dist` |
| Root directory | （留空，**必须是仓库根**） |

**Root directory 留空很重要**：`@colanwrite/shared` 是 npm workspace 依赖，
只在 `packages/client` 里构建会找不到它。必须在根目录安装依赖，再构建子包。

### 2. 环境变量（可选）

| 变量 | 值 | 用途 |
| --- | --- | --- |
| `NODE_VERSION` | `22.19.0` | 与本地一致。仓库里已有 `.node-version`，通常不需要再设 |

### 3. 触发构建

推送 `master` 即自动构建。首次部署完成后会得到一个 `*.pages.dev` 域名。

---

## 三、实测确认过的构建参数

以下数字来自在全新克隆中执行 Cloudflare 会跑的命令（`npm ci` + `npm run build:client`）：

| 项 | 值 | Cloudflare 限制 | 是否通过 |
| --- | --- | --- | --- |
| 构建耗时 | ~1 秒（安装依赖约 1 分钟） | 20 分钟 | ✅ |
| 产物总大小 | 5.2 MB | — | ✅ |
| 文件数 | 13 | 20,000 | ✅ |
| 最大单文件 | 4.0 MB（`.js.map`） | 25 MB | ✅ |

**关于 sourcemap**：最大那个 4MB 文件是 `.js.map`。生产环境可以关掉以减小体积，
但当前远未触及限制，保留有助于线上排查问题。

---

## 四、部署后必须做的一件事：指定后端地址

Cloudflare 只提供页面，页面不知道你的协同服务在哪。有两种方式：

### 方式一：URL 参数（临时试用）

```
https://你的项目.pages.dev/?server=<局域网IP>:8443
```

### 方式二：界面设置（推荐，会记住）

打开页面 → 左侧「服务端」面板 → 填入地址 → 保存并重连。
地址保存在浏览器 localStorage，下次自动使用。

**地址格式**：

| 后端位置 | 填什么 |
| --- | --- |
| 局域网机器 | `<局域网IP>:8443` |
| 公网服务器（有域名） | `https://你的域名` |
| 公网服务器（直接 IP） | `https://1.2.3.4:8443` |

程序会自动补协议、去掉多余路径。

---

## 五、两个必须知道的限制

### 1. HTTPS 页面只能连 HTTPS 后端

浏览器禁止 HTTPS 页面发起 `ws://` 连接（混合内容）。
如果后端只有 HTTP，前端会连不上，且**浏览器不会给出明确错误**。

所以后端必须是 HTTPS。局域网自签名证书可以，但见下一条。

### 2. 自签名证书仍需用户手动信任一次

Cloudflare 的真证书只覆盖**页面本身**。当页面去连
`wss://<局域网IP>:8443` 时，浏览器检查的是**那台机器**的证书。
自签名证书会触发警告，WebSocket 连接被拒绝。

**规避方法**：让用户先访问一次 `https://<局域网IP>:8443/`，
点过证书警告后再回来。这一步无法跳过，除非给后端也配真证书
（需要域名指向内网 IP，运维成本较高）。

> 如果后端是公网服务器 + Let's Encrypt 证书，则完全没有这个问题。

---

## 六、后端怎么办

| 场景 | 后端位置 | 注意事项 |
| --- | --- | --- |
| 演示（同处一室） | 局域网某台机器 | 自签名证书需手动信任一次 |
| 远程访问 | 云服务器 | 建议配域名 + Let's Encrypt |
| 不想跑后端 | — | 页面能看，但无法协作 |

启动后端（页面已在 Cloudflare，不需要再提供静态页）：

```bash
npm run dev:backend
```

它会打印所有后端地址，把其中一个填进前端「服务端」面板即可。
如果还想从同一台机器打开页面，用 `npm run dev:full`。

---

## 七、常见问题

| 现象 | 原因 | 解决 |
| --- | --- | --- |
| 构建失败 `Cannot find module '@colanwrite/shared'` | Root directory 填成了 `packages/client` | 改为留空 |
| 构建失败 `tsc not found` 之类 | 依赖没装 | 确认 Build command 是 `npm run build:client`（不是 `cd packages/client && npm run build`） |
| 页面能开但连不上后端 | 后端地址未设置 | 用「服务端」面板填写 |
| 填了地址仍连不上 | HTTPS 页面填了 http 地址 | 改用 https，或让后端上证书 |
| 页面显示「离线能力：需 HTTPS + 可信证书」 | 后端证书未被信任 | 先访问一次后端地址并接受证书 |
| 修改后页面没更新 | Service Worker 缓存 | 硬刷新（Ctrl+Shift+R），或用无痕窗口 |

---

## 八、验证部署是否成功

1. 打开 `https://你的项目.pages.dev/`，应能看到首页
2. 左侧「离线能力」显示 **页面已缓存，可离线打开**
3. 左侧「服务端」显示当前后端地址（未设置时显示同源）
4. 填入后端地址后，「加入房间」按钮变为可用
5. 创建房间后，「状态」应显示 **已连接 / 已同步**

第 5 步成功，说明整条链路（静态站 → 跨源 API → 跨源 WSS）都通了。
