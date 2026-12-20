/** 构建前端后运行 npm run test:sheet，使用两个独立浏览器上下文。 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { DIST } from './startup-guard.ts'

const dir = mkdtempSync(join(tmpdir(), 'colanwrite-sheet-'))
process.env['COLANWRITE_DATA_DIR'] = dir
const { startStack } = await import('../packages/server/src/stack.ts')
let stack: Awaited<ReturnType<typeof startStack>> | undefined
let browser: Browser | undefined
const errors: string[] = []
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const bar = (page: Page) => page.getByLabel('单元格内容或公式')
const cell = (page: Page, coords: string) => page.locator('td[data-cell="' + coords + '"]')
const list = (page: Page) => page.getByLabel('C1 下拉选项')
async function ready(page: Page) {
  await page.locator('.sync-chip.is-synced').waitFor({ timeout: 15000 })
  await cell(page, '0:0').waitFor()
}
async function edit(page: Page, coords: string, value: string) {
  await cell(page, coords).click()
  await bar(page).fill(value)
  await bar(page).press('Enter')
}
async function expectSum(page: Page, value: string) {
  await cell(page, '0:1').getByText(value, { exact: true }).waitFor()
  assert.equal(await cell(page, '0:1').getAttribute('title'), '=SUM(A1:A2)')
}

try {
  const log = console.log
  try {
    console.log = () => {}
    stack = await startStack({ port: 0, staticDir: DIST, tls: false, signaling: false })
  } finally { console.log = log }
  const address = stack.server.address()
  assert.ok(address && typeof address !== 'string')
  const executablePath = process.env['BROWSER_PATH']
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'msedge' })
  const open = async (name: string) => {
    const page = await browser!.newPage()
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('http://127.0.0.1:' + address.port)
    await page.getByLabel('我的显示名').fill(name)
    return page
  }
  const a = await open('表格甲')
  const b = await open('表格乙')
  await button(a, '新建房间').click()
  await a.locator('.template-card', { hasText: '电子表格' }).click()
  await button(a, '创建电子表格').click()
  await ready(a)
  await b.goto(a.url())
  await ready(b)
  await edit(a, '0:0', '1')
  await edit(a, '1:0', '2')
  await edit(a, '0:1', '=SUM(A1:A2)')
  await expectSum(b, '3')
  await edit(b, '1:0', '4')
  await expectSum(a, '5')
  await cell(a, '0:2').click()
  await button(a, '数据验证').click()
  await a.getByLabel('结束行').fill('2')
  await a.locator('.sheet-rule-editor textarea').fill('通过\n退回')
  await button(a, '应用').click()
  await list(b).selectOption('通过')
  await a.locator('td[data-cell="0:2"] option:checked').filter({ hasText: '通过' }).waitFor({ state: 'attached' })
  assert.equal(await list(a).inputValue(), '通过')
  assert.equal(await a.getByLabel('C3 下拉选项').count(), 0)
  await a.reload()
  await ready(a)
  await expectSum(a, '5')
  assert.equal(await list(a).inputValue(), '通过')
  const observer = new URL(a.url())
  observer.searchParams.set('observe', '1')
  await b.goto(observer.href)
  await ready(b)
  await expectSum(b, '5')
  assert.ok(await list(b).isDisabled())
  assert.ok(await button(b, '数据验证').isDisabled())
  assert.ok(!await bar(b).isEditable())
  assert.deepEqual(errors, [])
  console.log('通过双端公式重算、下拉规则与选值同步、刷新恢复和观察者只读。')
} finally {
  await browser?.close()
  await stack?.close()
  rmSync(dir, { recursive: true, force: true })
}
