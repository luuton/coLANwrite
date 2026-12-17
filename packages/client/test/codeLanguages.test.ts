import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CODE_LANGUAGES, isKnownLanguage, lowlight } from '../src/editor/codeLanguages.ts'

test('登记的语言 id 唯一，且低亮实例真的认识它们', () => {
  const ids = CODE_LANGUAGES.map((language) => language.id)
  assert.equal(new Set(ids).size, ids.length, '语言 id 不应重复')
  for (const id of ids) {
    assert.equal(lowlight.registered(id), true, `低亮未注册 ${id}`)
  }
})

test('isKnownLanguage 只认已登记语言', () => {
  assert.equal(isKnownLanguage('python'), true)
  assert.equal(isKnownLanguage('cpp'), true)
  assert.equal(isKnownLanguage(''), false)
  assert.equal(isKnownLanguage(null), false)
  assert.equal(isKnownLanguage(undefined), false)
  assert.equal(isKnownLanguage('brainfuck'), false, '未登记语言按纯文本处理')
})

test('纯文本不猜语言：highlightAuto 不产生任何 token', () => {
  const result = lowlight.highlightAuto('def add(a, b):\n    return a + b') as unknown as {
    value?: unknown[]
    children?: unknown[]
  }
  assert.deepEqual(result.value ?? result.children, [], '自动检测应被关闭')
})
