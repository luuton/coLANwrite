# 开源致谢

感谢以下开源项目。coLANwrite 以 [MIT](../LICENSE) 发布，项目使用的开源组件以 npm 依赖方式引入，未修改其源码，也未将其源码复制进本仓库。以下列出主要直接依赖的版本、许可证与用途，供使用、审计和再分发时参考；传递依赖未逐一列出，它们同样受各自许可证约束，完整依赖树以 `package.json`、`package-lock.json` 与各包内的许可文件为准。

## 1. 使用说明

- 下表所有组件均以 npm 依赖方式使用，**未修改其源码**，也未将其源码复制进本仓库。
- 版本来自根目录与 `packages/client`、`packages/shared`、`packages/server` 的 `package.json`；带 `^` 的版本为声明范围，实际安装版本以 `package-lock.json` 为准（当前锁定版本与下表一致）。
- 浏览器端解析与生成库（`read-excel-file`、`mammoth`、`docx`、`fflate` 等）在需要时动态加载，由构建工具打包为本地静态资源，不从公网 CDN 加载；导入解析不发起远程请求。
- `packages/mcp` 除工作区内的 `@colanwrite/shared` 外没有第三方运行依赖。

## 2. 核心运行依赖（含 Excel / Word 组件）

下表按用途分类，合并列出运行与功能相关的直接依赖（含此前的 Excel/Word 组件）：

| 分类 | 组件 | 版本 | 许可证 | 用途 | 项目地址 |
| --- | --- | --- | --- | --- | --- |
| 表格 / Word | fflate | 0.8.4 | MIT | ZIP 预检/解压；`.xlsx` 导入链路与测试夹具（`read-excel-file` / `docx` 也依赖 ZIP 处理） | https://github.com/101arrowz/fflate |
| 表格 / Word | read-excel-file | 9.3.29 | MIT | 浏览器端解析 `.xlsx`（按需加载 `read-excel-file/browser`） | https://gitlab.com/catamphetamine/read-excel-file |
| 表格 / Word | mammoth | 1.13.1 | BSD-2-Clause | 将 Word `.docx` 转为 HTML，再经白名单转换为编辑文档 | https://github.com/mwilliamson/mammoth.js |
| 表格 / Word | docx | 9.17.0 | MIT | 在浏览器端生成真正的 Word `.docx` | https://github.com/dolanmiu/docx |
| 协同 / CRDT | Yjs | 13.6.33 | MIT | CRDT 协作数据模型与同步 | https://github.com/yjs/yjs |
| 协同 / CRDT | y-webrtc | 10.3.0 | MIT | P2P WebRTC 连接（含信令客户端） | https://github.com/yjs/y-webrtc |
| 协同 / CRDT | y-indexeddb | ^9.0.12 | MIT | 浏览器本地离线缓存与恢复 | https://github.com/yjs/y-indexeddb |
| 协同 / CRDT | @hocuspocus/provider / @hocuspocus/server | 4.9.0 | MIT | 服务器模式 WebSocket 协同 provider 与服务端 | https://github.com/ueberdosis/hocuspocus |
| 编辑器 / 前端 | TipTap 系列：`@tiptap/core`、`@tiptap/react`、`@tiptap/starter-kit`、`@tiptap/extension-*`、`@tiptap/pm`、`@tiptap/y-tiptap` | ^3.35.0（部分固定 3.35.0；`@tiptap/y-tiptap` 3.3.1） | MIT | 富文本编辑器及其协作/表格/任务列表/高亮/占位等扩展 | https://github.com/ueberdosis/tiptap |
| 编辑器 / 前端 | marked | ^18.4.2 | MIT | Markdown 词法解析（文档导入） | https://github.com/markedjs/marked |
| 编辑器 / 前端 | highlight.js | ^11.12.0 | BSD-3-Clause | 代码块语法高亮着色 | https://github.com/highlightjs/highlight.js |
| 编辑器 / 前端 | lowlight | ^3.3.0 | MIT | 基于 highlight.js 的轻量语法高亮接口 | https://github.com/wooorm/lowlight |
| 编辑器 / 前端 | React / React DOM | 19.3.1 | MIT | 前端界面渲染 | https://github.com/react/react |
| 通信 / 证书 | ws | ^8.23.1（server 固定 8.23.1） | MIT | 服务端/测试 WebSocket 传输 | https://github.com/websockets/ws |
| 通信 / 证书 | node-forge | 1.4.4 | BSD-3-Clause OR GPL-2.0 | 本地 CA / 服务器证书生成与加密辅助（项目按 BSD-3-Clause 使用） | https://github.com/digitalbazaar/forge |
| 通信 / 证书 | uqr | 0.1.3 | MIT | 生成邀请二维码 SVG | https://github.com/unjs/uqr |
| Android 壳 | @capacitor/core | ^9.2.0 | MIT | Android 包装壳运行时桥接 | https://github.com/ionic-team/capacitor |

## 3. 构建、测试与开发工具

| 组件 | 版本 | 许可证 | 用途 | 项目地址 |
| --- | --- | --- | --- | --- |
| Vite | ^8.3.8 | MIT | 前端开发服务器与生产构建 | https://github.com/vitejs/vite |
| @vitejs/plugin-react | ^6.3.0 | MIT | Vite React 插件 | https://github.com/vitejs/vite-plugin-react |
| vite-plugin-pwa | ^2.0.0 | MIT | PWA 清单与 Service Worker 构建 | https://github.com/vite-pwa/vite-plugin-pwa |
| TypeScript | ^5.9.3（server 5.9.3） | Apache-2.0 | 类型检查与编译 | https://github.com/microsoft/TypeScript |
| playwright-core | 1.65.1 | Apache-2.0 | 双浏览器回归与端到端测试 | https://github.com/microsoft/playwright |
| Capacitor 工具链：`@capacitor/cli`、`@capacitor/android`、`@capacitor/assets` | ^9.2.0 / ^9.2.0 / ^4.0.0 | MIT | Android 构建与资源生成 | https://github.com/ionic-team/capacitor |
| `@types/*` 类型声明包 | 见 `package.json` | MIT | TypeScript 类型声明 | 各包 npm 页面 |

以上开发工具不随浏览器端功能代码运行；发布产物时仍建议在分发材料中保留其许可声明。

## 4. 许可证文本与再分发注意事项

1. **许可证文本随包分发**：上述 npm 包在 `node_modules/<包名>/` 内附带各自的 `LICENSE` / `LICENSE.md` / `NOTICE` 等文件；请勿删除或篡改这些文件。
2. **源码再分发**：从仓库安装依赖时，第三方源码由 npm 安装，不在本仓库内；若将来把依赖源码或单文件打包产物一并分发，必须同时附带对应许可证与版权声明。
3. **二进制 / 便携包 / 静态构建产物**：发布便携包、安装包、Docker 镜像或静态站构建产物时，应在分发材料中保留所有随附第三方组件的版权与许可声明。可在发行包中附带本文件及 `node_modules` 中相关许可证副本。
4. **常见许可证义务**：
   - MIT：保留版权声明与许可声明（包含在副本或实质部分中）。
   - BSD-2-Clause / BSD-3-Clause：保留版权声明、许可条款与免责声明；BSD-3-Clause 不得未经许可用作者名称为衍生品背书。
   - Apache-2.0：保留许可证与 NOTICE（如有），并标明修改（本项目未修改这些依赖）。
   - `node-forge` 为 `BSD-3-Clause OR GPL-2.0` 双许可；本项目按 BSD-3-Clause 使用。
5. **传递依赖**：`package-lock.json` 中的间接依赖（如 `lib0`、`jszip`、`@xmldom/xmldom`、`saxen` 等）适用其各自许可证；正式发布前建议运行许可证扫描并核对完整清单。
6. 本文件仅为工程说明，不构成法律意见；有合规疑问请咨询专业人员并核对各组件包内最新许可证文本。
