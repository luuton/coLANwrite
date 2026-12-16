import type { Editor } from '@tiptap/react'

/**
 * 查找命中项的滚动定位。
 *
 * 为什么不用 ProseMirror 的 `tr.scrollIntoView()` / TipTap 的 scrollIntoView 命令：
 * prosemirror-view 的 scrollToSelection() 第一行是
 *   `if (!startDOM || !this.domSel.active) ;`
 * 编辑器 DOM 没有焦点时会直接跳过。而查找框始终保持焦点，所以那条路永远不会滚。
 * 这里改用 view.coordsAtPos 拿到命中项的视口坐标，自己算滚动量。
 */

/** 可视区上下边距：命中项不贴着容器边缘停 */
export const SCROLL_PADDING = 24

export interface ScrollTopInput {
  /** 命中项在视口中的上沿（getBoundingClientRect 口径） */
  targetTop: number
  /** 命中项在视口中的下沿 */
  targetBottom: number
  /** 滚动容器的可视上沿 */
  containerTop: number
  /** 滚动容器的可视下沿 */
  containerBottom: number
  /** 当前滚动位置 */
  scrollTop: number
  /** 上下留白，默认 SCROLL_PADDING */
  padding?: number
}

/**
 * 计算新的 scrollTop；命中项已完整落在可视区（含留白）内时返回 null（不滚动）。
 *
 * - 不可见时把命中项滚到容器纵向中部；
 * - 命中项比可视区还高时对齐到可视区顶部；
 * - 结果不小于 0；是否超过最大滚动值由浏览器自动截断。
 */
export function computeScrollTop(input: ScrollTopInput): number | null {
  const { targetTop, targetBottom, containerTop, containerBottom, scrollTop } = input
  const padding = input.padding ?? SCROLL_PADDING
  const visibleTop = containerTop + padding
  const visibleBottom = containerBottom - padding

  if (targetTop >= visibleTop && targetBottom <= visibleBottom) return null

  const targetHeight = targetBottom - targetTop
  const visibleHeight = Math.max(0, visibleBottom - visibleTop)

  let next: number
  if (targetHeight > visibleHeight) {
    // 命中比可视区还高：让它的开头对齐到可视区顶部
    next = scrollTop + (targetTop - visibleTop)
  } else {
    // 居中：目标中心对齐容器中心
    const targetCenter = (targetTop + targetBottom) / 2
    const containerCenter = (containerTop + containerBottom) / 2
    next = scrollTop + (targetCenter - containerCenter)
  }
  return Math.max(0, next)
}

/**
 * 把文档区间 [from, to) 滚动到可视区内（仅当它不完全可见时才滚）。
 *
 * 纵向按 computeScrollTop 处理；横向（宽表格 / 超长代码行）若越界也一并调整。
 * 全程不改选区、不抢焦点。
 */
export function scrollRangeIntoView(editor: Editor, from: number, to: number): void {
  if (editor.isDestroyed) return
  const view = editor.view
  const scroller = view.dom.closest('.editor-scroll') as HTMLElement | null
  if (!scroller) return

  try {
    const lastPos = Math.max(from, to - 1)
    const start = view.coordsAtPos(from)
    const end = view.coordsAtPos(lastPos)
    if (!start || !end) return
    const rect = scroller.getBoundingClientRect()

    const top = Math.min(start.top, end.top)
    const bottom = Math.max(start.bottom, end.bottom)
    const nextTop = computeScrollTop({
      targetTop: top,
      targetBottom: bottom,
      containerTop: rect.top,
      containerBottom: rect.bottom,
      scrollTop: scroller.scrollTop,
    })
    // 即时跳：连续按 Enter 不会出现滚动动画排队
    if (nextTop !== null) scroller.scrollTop = nextTop

    // 横向：命中在当前可见列之外才调整
    const left = Math.min(start.left, end.left)
    const right = Math.max(start.right, end.right)
    const visibleLeft = rect.left + SCROLL_PADDING
    const visibleRight = rect.right - SCROLL_PADDING
    if (left < visibleLeft) scroller.scrollLeft -= visibleLeft - left
    else if (right > visibleRight) scroller.scrollLeft += right - visibleRight
  } catch {
    // 极端布局下 coordsAtPos 可能拿不到坐标（如节点未挂载），忽略即可
  }
}
