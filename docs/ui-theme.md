# 界面、主题与响应式布局

> 最后核对：2026-12-22，v0.5.0（dev）。本文说明前端视觉令牌、暗色模式、移动端触控与可访问性的现行约定。

## 1. 主题与暗色模式

- 主题状态挂在 `<html data-theme="light|dark">`，同时设置 `color-scheme` 与 `meta[name="theme-color"]`。
- 主题模块在 `packages/client/src/ui/theme.ts`：
  - 未手动选择时跟随系统 `prefers-color-scheme`；
  - 手动切换写入 `localStorage` 的 `colanwrite:theme`（`light` / `dark`），并监听系统配色与跨标签页 `storage` 事件；
  - `useTheme()` 基于 `useSyncExternalStore`，切换按钮为 `ui/ThemeToggle.tsx`，已加入大厅、工作区、指南、连接诊断与管理页页头。
- `packages/client/index.html` 在首屏渲染前执行内联脚本，提前应用 `data-theme` 与 `theme-color`，避免刷新时闪白。
- **文档纸张在暗色模式下保持浅色**：`.editor-pane` 内固定一套 `--paper-*` 令牌（正文、辅助文字、边框、代码底色、选区、高亮），编辑区正文始终使用纸张令牌；不要把应用外壳的暗色令牌直接用于文档内容。

## 2. 样式结构与语义令牌

- 入口 `packages/client/src/main.tsx` 按固定顺序导入 `ui/styles/` 模块（`base.css` → 各页面模块 → `touch.css` 最后）。
- 浅色与暗色令牌都定义在 `ui/styles/base.css`：`:root` 为浅色，`html[data-theme="dark"]` 只覆盖语义令牌（背景、表面、边框、文字、主色、状态色、阴影等）。
- 页面与组件样式应使用语义变量（如 `--surface`、`--border`、`--text-muted`、`--primary-ink`、`--danger-ink`、`--paper-text`），避免散落原始十六进制色值；需要新颜色时先在 `base.css` 同时补充浅色与暗色令牌。
- 页面级覆盖分别在 `ui/workbench.css`、`ui/workspace.css`、`ui/management.css`、`ui/reference.css` 等工作台/业务样式文件中，基础与共享规则仍以 `styles/` 为准。

## 3. 响应式与触控

- 桌面工作区为三栏结构；移动端大厅、收集表管理与选课管理共用 `ui/WorkbenchShell.tsx` 的抽屉导航（`desk-drawer` + `desk-menu`），文档/表格工作区保持内部滚动并在窄屏下压缩工具栏。页面壳使用动态视口单位与安全区内边距。
- 工作台、`/collect` 与 `/enroll/admin` 共用同一左侧 `desk-rail`：桌面端可收起为 72px 图标栏，状态保存在 `localStorage` 的 `colanwrite:desk-rail-collapsed`；折叠按钮提供 `aria-expanded` / `aria-controls`，图标项保留 `aria-label` 与 `title`，折叠过渡遵循 `prefers-reduced-motion`。管理页复用同一「新建房间」创建流程（`/?new=1`），内容区使用紧凑页内标题栏，不再重复全局品牌导航。
- 触控热区集中在 `ui/styles/touch.css`，以 `@media (max-width: 900px), (pointer: coarse)` 覆盖主要按钮、导航、表单、对话框、页脚链接、错误/诊断折叠项等，目标尺寸不小于 44×44px。
- 输入控件在该媒体条件下统一 `min-height: 44px`，移动输入字号 16px 以避免 iOS 自动放大；复选框/单选框视觉保持 20px，通过透明边框扩展为 44px 热区。
- `touch.css` 最后加载，因此新增移动端触控覆盖优先放到该文件，避免被旧模块规则覆盖。

## 4. 可访问性约定

- 文档与电子表格工作区提供 `sr-only` 页级 `<h1>`；管理后台分区使用 `role="tablist"` / `role="tab"` / `role="tabpanel"`，支持键盘切换与 hash 深链。
- 交互元素统一 `:focus-visible` 轮廓；表单错误通过 `aria-describedby` 关联并在提交失败时聚焦首个错误；图标按钮提供可访问名称。
- 文本对比度按 AA（正文 ≥ 4.5:1、大字号 ≥ 3:1）校验；正文信息字号不低于 12px；`prefers-reduced-motion: reduce` 下禁用动画与平滑滚动。
- 主题相关单元测试在 `packages/client/test/theme.test.ts`；移动端/暗色视觉审计可作为 UI 改动的补充验证（见 `docs/README.md` 的功能参考）。

## 5. 修改时注意

- 改颜色优先改令牌而不是单个选择器；暗色下检查新令牌对比度。
- 改文档内容样式时检查 `.editor-pane` 的 `--paper-*` 是否仍覆盖到位。
- 改完至少运行 `npm run typecheck`、`npm test`、`npm run build:client`；涉及移动端/弹窗时补查 390×844 与暗色模式。
