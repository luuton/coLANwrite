import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { OwnedFeature } from '@colanwrite/shared/ownedFeatures'
import {
  filterOwnedFeatures, getSelectedOwnedFeatures, toggleOwnedFeatureSelection,
  toggleVisibleOwnedFeatureSelection,
} from '../src/ui/ownedFeatureList.ts'

const items: OwnedFeature[] = [
  { id: 'ABC234', title: '数据结构', token: 'token-a', createdAt: 1 },
  { id: 'DEF567', title: '算法设计', token: 'token-b', createdAt: 2 },
  { id: 'GHI890', title: 'Data Structures', token: 'token-c', createdAt: 3 },
]

test('owned feature filtering matches title or short code case-insensitively', () => {
  assert.deepEqual(filterOwnedFeatures(items, '  abc '), [items[0]])
  assert.deepEqual(filterOwnedFeatures(items, '算法'), [items[1]])
  assert.deepEqual(filterOwnedFeatures(items, 'DATA'), [items[2]])
  assert.deepEqual(filterOwnedFeatures(items, 'missing'), [])
  assert.deepEqual(filterOwnedFeatures(items, '  '), items)
})

test('owned feature selection toggles individual items without mutating previous selection', () => {
  const previous = new Set(['ABC234'])
  const next = toggleOwnedFeatureSelection(previous, 'DEF567')
  assert.deepEqual([...previous], ['ABC234'])
  assert.deepEqual([...next], ['ABC234', 'DEF567'])
  assert.deepEqual([...toggleOwnedFeatureSelection(next, 'ABC234')], ['DEF567'])
})

test('select all affects visible items only, preserving hidden selections', () => {
  const visible = [items[0]!, items[1]!]
  const selected = new Set(['GHI890'])
  const allVisible = toggleVisibleOwnedFeatureSelection(selected, visible)
  assert.deepEqual([...allVisible], ['GHI890', 'ABC234', 'DEF567'])
  assert.deepEqual([...toggleVisibleOwnedFeatureSelection(allVisible, visible)], ['GHI890'])
  assert.deepEqual([...toggleVisibleOwnedFeatureSelection(selected, [])], ['GHI890'])
  assert.deepEqual(getSelectedOwnedFeatures(visible, allVisible), visible)
})
