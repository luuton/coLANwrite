import { test } from 'node:test'
import assert from 'node:assert/strict'
import { computeScrollTop, SCROLL_PADDING } from '../src/ui/findScroll.ts'

// 约定：容器可视区 0..600，留白 24 → 可见带 24..576
const base = { containerTop: 0, containerBottom: 600, scrollTop: 0 }

test('完整可见 → 不滚动（返回 null）', () => {
  assert.equal(computeScrollTop({ ...base, targetTop: 200, targetBottom: 220 }), null)
  // 恰好贴在留白边界上也算可见
  assert.equal(computeScrollTop({ ...base, targetTop: SCROLL_PADDING, targetBottom: 576 }), null)
})

test('在下方不可见 → 滚到纵向居中', () => {
  // 目标中心 710，容器中心 300 → 向下滚 410
  assert.equal(computeScrollTop({ ...base, targetTop: 700, targetBottom: 720 }), 410)
})

test('在上方不可见 → 滚回居中', () => {
  // 坐标都是视口坐标：目标在容器上沿之外（-30..-10），中心 -20，容器中心 300
  // scrollTop=1000 时向上滚 320 → 680
  assert.equal(computeScrollTop({ ...base, scrollTop: 1000, targetTop: -30, targetBottom: -10 }), 680)
})

test('只露出一半也算不可见', () => {
  // 上沿在可见区内、下沿超出 → 仍要滚
  assert.equal(computeScrollTop({ ...base, targetTop: 500, targetBottom: 640 }), 270)
  // 差 1px 就贴边 → 也要滚
  assert.notEqual(computeScrollTop({ ...base, targetTop: 23, targetBottom: 40 }), null)
})

test('命中项比可视区还高 → 对齐顶部', () => {
  // 高度 800 > 552：让上沿落到 visibleTop=24 → 向下滚 76
  assert.equal(computeScrollTop({ ...base, targetTop: 100, targetBottom: 900 }), 76)
})

test('结果不小于 0', () => {
  // 目标在容器上方且当前已在顶部 → 截断为 0
  assert.equal(computeScrollTop({ ...base, scrollTop: 0, targetTop: 5, targetBottom: 20 }), 0)
})
