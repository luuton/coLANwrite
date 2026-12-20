import { readFileSync } from 'node:fs'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'

// 开发页面与正式页面使用相同的 API 和 WebSocket 路径。
// 仅转发给本机的开发服务，生产构建仍然直接连接所选服务端。
const localBackend = {
  target: 'https://127.0.0.1:8443',
  changeOrigin: true,
  secure: false,
}

const pkg = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8')
) as { version: string }

export default defineConfig({
  define: {
    // 版本号只在构建时注入，运行时无需再请求 package.json
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [
    react(),
    VitePWA({
      // 提示式更新：新版本等待用户确认后再刷新，避免编辑房间时被自动重载打断
      registerType: 'prompt',
      // 让 SW 在开发时也能启用，方便验证离线行为
      devOptions: { enabled: false },
      includeAssets: ['icons/icon.svg'],

      manifest: {
        name: 'coLANwrite 局域网协作文档',
        short_name: 'coLANwrite',
        description: '局域网内实时协作，不依赖公网，数据留在自己的设备上',
        theme_color: '#6256e9',
        background_color: '#f6f7fc',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        lang: 'zh-CN',
        icons: [
          {
            src: '/icons/icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },

      workbox: {
        // 预缓存构建产物，使页面本身可以离线打开
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],

        // 关键：离线回退。任意导航请求在离线时都返回缓存的 index.html，
        // 这样 /?room=ABC123 这类带查询串的地址也能从壳启动。
        navigateFallback: 'index.html',

        // 绝不能缓存的路径：
        //  - /api/*       房间与状态接口，必须实时
        //  - /collab      协同 WebSocket 的升级请求（HTTP 探测时不该被劫持）
        //  - /signaling   信令 WebSocket
        //  - /enroll-ws   F15 名额报名广播 WebSocket（不是页面 /enroll）
        navigateFallbackDenylist: [/^\/api\//, /^\/collab/, /^\/signaling/, /^\/enroll-ws/],

        // 这些请求一律不经过 SW 缓存逻辑
        runtimeCaching: [
          {
            // 文档数据不走 HTTP（走 WebSocket），这里只兜住可能的 HTTP 探测
            urlPattern: /\/api\/.*/i,
            handler: 'NetworkOnly',
          },
        ],

        cleanupOutdatedCaches: true,
        sourcemap: true,
      },
    }),
  ],

  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/api': localBackend,
      '/collab': { ...localBackend, ws: true },
      '/signaling': { ...localBackend, ws: true },
      '/enroll-ws': { ...localBackend, ws: true },
    },
  },

  build: {
    outDir: 'dist',
    sourcemap: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          // 不递归携带依赖：否则 @tiptap 会把首屏共用的 yjs/lib0/react 也卷进编辑器 vendor，
          // 反而让入口静态依赖整个编辑器 chunk。这里只圈定编辑器独有的包。
          includeDependenciesRecursively: false,
          groups: [
            // 编辑器内核体积大且只在文档房间按需加载，按包拆成多个异步 vendor，
            // 避免 DocWorkspace 单个 chunk 超过 500 KB。
            {
              name: 'tiptap-vendor',
              // use-sync-external-store 与 lib0 的这几个模块只被 @tiptap/react / y-tiptap 用到，
              // 归入同一组，避免它们留在 DocWorkspace 里反向被 vendor 依赖形成循环 chunk。
              test: /[\\/]node_modules[\\/](@tiptap[\\/]|fast-equals[\\/]|linkifyjs[\\/]|use-sync-external-store[\\/]|lib0[\\/](hash|diff|eventloop))/,
            },
            {
              name: 'prosemirror-vendor',
              test: /[\\/]node_modules[\\/](prosemirror-[^\\/]+|orderedmap[\\/]|rope-sequence[\\/]|w3c-keyname[\\/])/,
            },
            {
              name: 'highlight-vendor',
              test: /[\\/]node_modules[\\/](highlight\.js[\\/]|lowlight[\\/])/,
            },
          ],
        },
      },
    },
  },
})
