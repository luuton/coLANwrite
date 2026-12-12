import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeEditorLink } from '../src/editor/link.ts'

test('链接保留 HTTP、HTTPS、mailto 的路径和参数，裸域名默认使用 HTTPS', () => {
  assert.equal(normalizeEditorLink(' HTTP://192.0.2.5:8443/a?q=1#b '), 'http://192.0.2.5:8443/a?q=1#b')
  assert.equal(normalizeEditorLink('https://example.org/文档'), 'https://example.org/%E6%96%87%E6%A1%A3')
  assert.equal(normalizeEditorLink('mailto:me@example.org?subject=test'), 'mailto:me@example.org?subject=test')
  assert.equal(normalizeEditorLink('example.org/page'), 'https://example.org/page')
  assert.equal(normalizeEditorLink('localhost:8443'), 'https://localhost:8443/')
})

test('链接拒绝危险或未支持的协议、混淆字符和无效地址', () => {
  for (const href of [
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', 'vbscript:msgbox(1)',
    'data:text/html,test', 'file:///tmp/a', 'ftp://example.org', 'tel:123', '//example.org',
    'https://name:pass@example.org', 'https://', 'https:///foo', 'http://example.org:65536',
    'https://example.org\\@other.test', 'mailto:', 'mailto:not-an-address', 'word', '  ', '',
  ]) {
    assert.equal(normalizeEditorLink(href), null, href)
  }
})
