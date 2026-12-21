/** 先构建前端，再运行 npm run test:comments。 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { DIST } from './startup-guard.ts'

const dataDir = mkdtempSync(join(tmpdir(), 'colanwrite-comments-'))
process.env['COLANWRITE_DATA_DIR'] = dataDir
const { startStack } = await import('../packages/server/src/stack.ts')
const browsers: Browser[] = []
const errors: string[] = []
const editor = '.colanwrite-editor.ProseMirror'
const mark = '.inline-comment-mark'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const ready = (page: Page) => page.locator('.sync-chip.is-synced').waitFor({ timeout: 15000 })

async function launch(url: string, name: string): Promise<Page> {
  const executablePath = process.env['BROWSER_PATH']
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'msedge' })
  browsers.push(browser)
  const page = await browser.newPage({ ignoreHTTPSErrors: true })
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(8000)
  await page.goto(url)
  await page.getByLabel('我的显示名').fill(name)
  return page
}

async function checkMark(page: Page) {
  await page.locator(mark).first().waitFor()
  // 两端的光标小部件可能将标记拆成多个片段。
  const text = await page.locator(mark).evaluateAll(nodes => nodes.map(node => {
    const copy = node.cloneNode(true) as Element
    copy.querySelectorAll('[class*=collaboration], .ProseMirror-widget').forEach(child => child.remove())
    return copy.textContent
  }).join(''))
  assert.equal(text, '原文')
}

async function checkReadOnly(page: Page) {
  await page.locator(editor + '[contenteditable="false"]').waitFor()
  if (!await page.locator('.inline-comments-panel').count()) await button(page, '评论').click()
  await page.getByText('只读模式下可以查看评论和定位原文。').waitFor()
  await page.getByText('我来补充', { exact: true }).waitFor()
  await button(page, '定位原文').click()
  assert.equal(await page.locator('.inline-comments-panel textarea').count(), 0)
  for (const name of ['回复', '解决', '重新打开', '发表评论', '发送回复']) {
    assert.equal(await button(page, name).count(), 0)
  }
}

async function exercise(url: string) {
  const a = await launch(url, '编辑甲')
  const b = await launch(url, '编辑乙')
  await button(a, '新建房间').click()
  await button(a, '创建房间').click()
  await ready(a)
  await b.goto(a.url())
  await ready(b)
  await a.locator(editor).click()
  await a.keyboard.insertText('甲原文乙' + '后续正文'.repeat(400))
  await a.keyboard.press('Control+Home')
  await a.keyboard.press('ArrowRight')
  await a.keyboard.press('Shift+ArrowRight')
  await a.keyboard.press('Shift+ArrowRight')
  await button(a, '评论').click()
  await a.locator('.inline-comment-composer .inline-comment-quote').filter({ hasText: '原文' }).waitFor()
  await a.getByLabel('评论内容').fill('<em>请补充</em>')
  await button(a, '发表评论').click()
  await checkMark(a)
  await checkMark(b)
  await b.locator(mark).first().click()
  await b.getByText('<em>请补充</em>', { exact: true }).waitFor()
  await b.locator('.inline-comment-message strong').filter({ hasText: '编辑甲' }).waitFor()
  await b.setViewportSize({ width: 390, height: 844 })
  await button(b, '回复').click()
  await b.getByLabel('回复内容').fill('我来补充')
  await button(b, '发送回复').click()
  await a.getByText('我来补充', { exact: true }).waitFor()
  await a.locator('.inline-comment-message strong').filter({ hasText: '编辑乙' }).waitFor()
  assert.ok(await b.locator('.inline-comments-panel').evaluate(node =>
    node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().right <= innerWidth))
  console.log('通过：选区评论、双端高亮、纯文字展示和窄屏回复')

  // 长文档的中心可能被窄屏底栏遮住，直接聚焦正文并用键盘移到开头。
  await b.locator(editor).focus()
  await b.keyboard.press('Control+Home')
  await b.keyboard.insertText('追加')
  await a.locator(editor).filter({ hasText: '追加' }).waitFor()
  await checkMark(a)
  await a.locator('.editor-scroll').evaluate(node => { node.scrollTop = node.scrollHeight })
  assert.ok(await a.locator('.editor-scroll').evaluate(node => node.scrollTop > 100))
  await button(a, '定位原文').click()
  await a.locator(mark + '.is-active').first().waitFor()
  assert.ok(await a.locator('.editor-scroll').evaluate(node => node.scrollTop < 100))
  await button(a, '解决').click()
  for (const page of [a, b]) {
    await page.locator(mark).waitFor({ state: 'detached' })
    await page.locator('.inline-comment-thread').waitFor({ state: 'detached' })
  }
  await b.getByLabel('显示已解决').check()
  await button(b, '重新打开').click()
  await checkMark(a)
  await checkMark(b)
  console.log('通过：远端插入后定位、解决、重新打开')

  await b.locator(editor).focus()
  await b.keyboard.press('Control+End')
  await b.keyboard.insertText('终')
  await a.locator(editor).filter({ hasText: '终' }).waitFor()
  await a.locator(editor).focus()
  await a.keyboard.press('Control+End')
  await a.keyboard.press('Shift+ArrowLeft')
  await a.locator('.inline-comment-composer .inline-comment-quote').filter({ hasText: '终' }).waitFor()
  await a.getByLabel('评论内容').fill('这条不能发送到其他位置')
  await b.keyboard.press('Backspace')
  await a.locator(editor).filter({ hasNotText: '终' }).waitFor()
  await button(a, '发表评论').click()
  await a.getByText('选中的原文已删除，请复制草稿后重新选择文字。').waitFor()
  assert.equal(await a.getByLabel('评论内容').inputValue(), '这条不能发送到其他位置')
  assert.equal(await a.locator('.inline-comment-thread').count(), 1)
  await a.locator('.inline-comment-composer').getByRole('button', { name: '取消' }).click()
  console.log('通过：写草稿时原文被对方删除，阻止误发且保留草稿')

  await button(a, '回放').click()
  await checkReadOnly(a)
  await button(a, '收起').click()
  await a.locator(editor + '[contenteditable="true"]').waitFor()
  await button(a, '回复').waitFor()
  const observer = new URL(a.url())
  observer.searchParams.set('observe', '1')
  await b.goto(observer.href)
  await ready(b)
  await checkReadOnly(b)
  await checkMark(b)
  console.log('通过：回放和观察者只能查看、定位，退出回放后恢复评论权限')

  await a.locator(editor).focus()
  await a.keyboard.press('Control+a')
  await a.keyboard.press('Backspace')
  for (const page of [a, b]) {
    await page.getByText('原文已删除或无法定位').waitFor()
    await page.locator(mark).waitFor({ state: 'detached' })
    assert.equal(await page.locator('.inline-comment-thread .inline-comment-quote').textContent(), '原文')
    assert.equal(await page.locator('.inline-comment-message').count(), 2)
  }
  assert.deepEqual(errors, [], '页面出现未处理的异常')
  console.log('通过：删除原文后摘录和讨论仍保留')
}

let stack: Awaited<ReturnType<typeof startStack>> | undefined
try {
  const log = console.log
  try {
    console.log = () => {} // 不打印测试服务临时管理员令牌
    stack = await startStack({ port: 0, staticDir: DIST, certDir: join(dataDir, 'certs') })
  } finally { console.log = log }
  const address = stack.server.address()
  assert.ok(address && typeof address !== 'string')
  await exercise(`https://localhost:${address.port}/`)
} finally {
  await Promise.allSettled(browsers.map(browser => browser.close()))
  await stack?.close()
  rmSync(dataDir, { recursive: true, force: true })
}
