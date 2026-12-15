import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PAGE_THEMES, isPageThemeId, pageThemeValue,
} from '../src/ui/pageTheme.ts'

test('页面底色四个选项齐全且颜色合法', () => {
  assert.deepEqual(PAGE_THEMES.map((t) => t.id), ['white', 'warm', 'green', 'gray'])
  for (const theme of PAGE_THEMES) {
    assert.match(theme.value, /^#[0-9a-f]{6}$/, `${theme.id} 颜色格式`)
  }
})

test('默认与非法值回落到白色', () => {
  assert.equal(pageThemeValue('white'), '#ffffff')
  assert.equal(pageThemeValue('green'), '#e6f4ea')
})

test('isPageThemeId 只认四个已知值', () => {
  for (const id of ['white', 'warm', 'green', 'gray']) assert.equal(isPageThemeId(id), true)
  for (const id of ['', 'dark', 'WHITE', null, undefined, 0]) assert.equal(isPageThemeId(id), false)
})
