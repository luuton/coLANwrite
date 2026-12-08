# Cloudflare Pages 配置速查

> 本文只列**要填的值**。原理与踩坑见 [deploy-cloudflare.md](./deploy-cloudflare.md)。

---

## 一、构建配置（Cloudflare 页面里填）

| 字段 | 值 |
| --- | --- |
| Production branch | `master` |
| Framework preset | `None` |
| **Build command** | `npm run build:client` |
| **Build output directory** | `packages/client/dist` |
| **Root directory** | （留空） |

三处**必须精确一致**，其余可忽略。

### Root directory 为什么留空

`packages/client/package.json` 里依赖了 `@colanwrite/shared`，它是 npm workspace 成员。
只在 `packages/client` 目录构建时，npm 找不到这个包，会报：

```
Cannot find module '@colanwrite/shared'
```

留空表示「在仓库根安装依赖」，workspace 才会被正确链接。

### Build command 为什么不是 `cd packages/client && npm run build`

那样会跳过 workspace 安装步骤。`npm run build:client` 内部是
`npm run build -w @colanwrite/client`，`-w` 会带上 workspace 上下文。

---

## 二、环境变量

### 构建时（Cloudflare 环境变量）

**一个都不需要。**

前端代码里没有任何 `import.meta.env` 的使用（已核查 `packages/client/src`），
后端地址是**运行时**通过 URL 参数或界面设置的，不参与构建。

只有一个可选项：

| 变量 | 值 | 何时需要 |
| --- | --- | --- |
| `NODE_VERSION` | `22.19.0` | 仅当 Cloudflare 用了低于 22.6 的版本导致构建失败 |

仓库根已有 `.node-version`（内容 `22.19.0`），Cloudflare 会自动读取，通常不用手动设。

### 运行时（就是 URL 参数，不叫环境变量）

| 参数 | 示例 | 作用 |
| --- | --- | --- |
| `server` | `?server=192.168.1.104:8443` | 指定协同服务地址 |
| `mode` | `?mode=p2p` | 协作模式，`ws` 或 `p2p` |
| `room` | `?room=ABC234` | 直接进入某个房间 |

组合使用：

```
https://你的项目.pages.dev/?server=192.168.1.104:8443&mode=ws&room=ABC234
```

`server` 也可以省掉——在界面「服务端」面板填一次，会存进 localStorage。

---

## 三、本地命令对照

### 构建

```bash
npm install          # 首次
npm run build:client # 或 npm run build（同义）
```

产物在 `packages/client/dist`（5.2 MB / 13 个文件）。

### 预览生产构建

```bash
npm run preview:client
# → http://localhost:4173/
```

这是**构建产物**的预览，不是开发服务器。用它验证的才是 Cloudflare 上会跑的东西。

> `localhost` 被视为安全上下文，所以此环境下 Service Worker 正常工作。
> 换成局域网 IP（如 `http://192.168.1.104:4173`）会失去安全上下文，PWA 失效。

### 开发（热更新）

```bash
npm run dev:client
# → http://localhost:5173/
# /api 自动代理到 https://127.0.0.1:8443
```

### 起协同后端

```bash
npm run cert        # 首次，生成 TLS 证书
npm run dev:full    # 单端口 8443，页面 + 协同 + 信令 + API
```

---

## 四、路径对照表

| 用途 | 路径 |
| --- | --- |
| Cloudflare 输出目录 | `packages/client/dist` |
| 本地预览访问 | `http://localhost:4173/` |
| 开发服务器 | `http://localhost:5173/` |
| 后端默认端口 | `8443` |
| 构建配置 | `packages/client/vite.config.ts` |
| PWA 产物 | `dist/sw.js`、`dist/manifest.webmanifest` |
| 证书目录 | `packages/server/certs/`（已 gitignore） |

---

## 五、最小验证流程

```bash
npm ci                       # 模拟 Cloudflare 的安装
npm run build:client         # 模拟 Cloudflare 的构建
npm run preview:client       # 用产物起本地服务
```

然后打开 `http://localhost:4173/`，应该看到：

1. 首页正常渲染
2. 左侧「离线能力」显示 **页面已缓存，可离线打开**
3. 左侧「服务端」面板可填写地址

这三条都正常，说明部署到 Cloudflare 后不会有意外。
