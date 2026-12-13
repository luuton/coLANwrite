import { test } from 'node:test'
import assert from 'node:assert/strict'
import { altFromUrl, normalizeImageUrl, stripInlineImages } from '../src/editor/image.ts'
import { toMarkdown } from '../src/ui/export/markdown.ts'

test('只接受 http(s) 绝对地址', () => {
  assert.equal(normalizeImageUrl('https://example.com/a.png'), 'https://example.com/a.png')
  assert.equal(normalizeImageUrl('http://example.com/a.png'), 'http://example.com/a.png')
  assert.equal(normalizeImageUrl('  https://example.com/a.png  '), 'https://example.com/a.png')
})

test('内嵌与非法协议一律拒绝', () => {
  const rejected = [
    'data:image/png;base64,iVBORw0KGgo=',
    'blob:https://example.com/1234',
    'javascript:alert(1)',
    'file:///C:/a.png',
    'ftp://example.com/a.png',
    '/relative/a.png',
    'a.png',
    '',
    '   ',
  ]
  for (const input of rejected) {
    assert.equal(normalizeImageUrl(input), null, `应拒绝：${input}`)
  }
})

test('alt 留空时从 URL 末段推断，去掉扩展名与编码', () => {
  assert.equal(altFromUrl('https://example.com/采样曲线.png'), '采样曲线')
  assert.equal(altFromUrl('https://example.com/path/a%20b.jpg'), 'a b')
  assert.equal(altFromUrl('https://example.com/'), '图片')
  assert.equal(altFromUrl('不是地址'), '图片')
})

test('粘贴 HTML 时剥掉内嵌图片，保留外链图片与其余内容', () => {
  const html = '<p>正文</p><img src="data:image/png;base64,AAAA"><img src="https://example.com/ok.png"><p>结尾</p>'
  const cleaned = stripInlineImages(html)
  assert.doesNotMatch(cleaned, /data:image/)
  assert.match(cleaned, /https:\/\/example\.com\/ok\.png/)
  assert.match(cleaned, /正文/)
  assert.match(cleaned, /结尾/)
})

test('Markdown 导出图片为 ![alt](src)，并跳过非法地址', () => {
  const doc = {
    type: 'doc',
    content: [
      { type: 'image', attrs: { src: 'https://example.com/a.png', alt: '采样曲线' } },
      { type: 'image', attrs: { src: 'data:image/png;base64,AAAA', alt: '内嵌' } },
      { type: 'paragraph', content: [{ type: 'text', text: '正文' }] },
    ],
  }
  const md = toMarkdown(doc)
  assert.match(md, /!\[采样曲线\]\(https:\/\/example\.com\/a\.png\)/)
  assert.doesNotMatch(md, /base64/)
  assert.match(md, /正文/)
})

test('alt 里的方括号会转义，不破坏链接语法', () => {
  const doc = {
    type: 'doc',
    content: [{ type: 'image', attrs: { src: 'https://example.com/a.png', alt: '图[1]' } }],
  }
  assert.match(toMarkdown(doc), /!\[图\\\[1\\\]\]/)
})
