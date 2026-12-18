import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clampFollowPositions, readPeerCursor } from '../src/ui/followView.ts'

const posA = { type: null, tname: 'default', item: [1, 2], assoc: 0 }
const posB = { type: null, tname: 'default', item: [1, 4], assoc: 0 }
const selection = { anchor: posA, head: posB }

test('优先使用聚焦中的 cursor，并标记 focused', () => {
  const state = {
    cursor: selection,
    lastSelection: {
      default: { anchor: posB, head: posB, time: 1, focused: true },
    },
  }
  assert.deepEqual(readPeerCursor(state, 'default'), {
    anchor: posA,
    head: posB,
    focused: true,
  })
})

test('失焦后 cursor 为空时回退到 lastSelection 根字段', () => {
  const state = {
    cursor: null,
    lastSelection: {
      default: { anchor: posA, head: posB, time: 123, focused: false },
    },
  }
  assert.deepEqual(readPeerCursor(state, 'default'), {
    anchor: posA,
    head: posB,
    focused: false,
  })
})

test('lastSelection 只接受当前根字段名，且不沿原型链取属性', () => {
  const entry = { anchor: posA, head: posB, time: 1, focused: false }
  const state = {
    cursor: null,
    lastSelection: {
      other: entry,
      default: entry,
    },
  }
  assert.equal(readPeerCursor(state, 'other2'), null)
  assert.equal(readPeerCursor(state, null), null)
  assert.equal(readPeerCursor(state, undefined), null)
  assert.deepEqual(readPeerCursor(state, 'other'), { anchor: posA, head: posB, focused: false })
  // 原型上的 toString 不应被当作最后一次选区
  assert.equal(readPeerCursor({ cursor: null, lastSelection: {} }, 'toString'), null)
})

test('非法形状安静地返回 null（不抛异常）', () => {
  assert.equal(readPeerCursor(null, 'default'), null)
  assert.equal(readPeerCursor(undefined, 'default'), null)
  assert.equal(readPeerCursor('cursor', 'default'), null)
  assert.equal(readPeerCursor([], 'default'), null)
  assert.equal(readPeerCursor({}, 'default'), null)
  assert.equal(readPeerCursor({ cursor: { anchor: posA } }, 'default'), null)
  assert.equal(readPeerCursor({ cursor: { anchor: [], head: posB } }, 'default'), null)
  assert.equal(readPeerCursor({ cursor: 'bad', lastSelection: null }, 'default'), null)
  assert.equal(readPeerCursor({ lastSelection: [] }, 'default'), null)
  assert.equal(
    readPeerCursor({ cursor: null, lastSelection: { default: { anchor: posA, head: 'x' } } }, 'default'),
    null
  )
})

test('lastSelection.focused 只认显式 true', () => {
  const state = {
    cursor: null,
    lastSelection: {
      default: { anchor: posA, head: posA, time: 1 },
    },
  }
  assert.deepEqual(readPeerCursor(state, 'default'), {
    anchor: posA,
    head: posA,
    focused: false,
  })
})

test('位置裁剪到文档范围，并归一化 from/to', () => {
  assert.deepEqual(clampFollowPositions(90, 120, 100), {
    anchor: 90,
    head: 99,
    from: 90,
    to: 99,
  })
  // 反向选区（anchor > head）仍给出正向区间
  assert.deepEqual(clampFollowPositions(80, 30, 200), {
    anchor: 80,
    head: 30,
    from: 30,
    to: 80,
  })
  // 负值裁剪到 0，折叠光标 from === to
  assert.deepEqual(clampFollowPositions(-5, -2, 50), {
    anchor: 0,
    head: 0,
    from: 0,
    to: 0,
  })
  // 空文档 / 极小文档
  assert.deepEqual(clampFollowPositions(10, 10, 0), {
    anchor: 0,
    head: 0,
    from: 0,
    to: 0,
  })
})

test('非有限数字不产生跟随位置', () => {
  assert.equal(clampFollowPositions(Number.NaN, 10, 100), null)
  assert.equal(clampFollowPositions(10, Number.POSITIVE_INFINITY, 100), null)
  assert.equal(clampFollowPositions(10, 10, Number.NaN), null)
})
