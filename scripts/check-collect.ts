/** 构建后运行 npm run test:collect，使用隔离的创建者和填写者浏览器上下文。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser } from 'playwright-core'
import { collectShardDocName } from '@colanwrite/shared/collect'
import { DIST } from './startup-guard.ts'

const dir = mkdtempSync(join(tmpdir(), 'colanwrite-check-collect-'))
process.env['COLANWRITE_DATA_DIR'] = dir
const { startStack } = await import('../packages/server/src/stack.ts')
const { readCollectRows } = await import('../packages/server/src/collect-rows.ts')
let stack: Awaited<ReturnType<typeof startStack>> | undefined
let browser: Browser | undefined

try {
  const log = console.log
  try {
    console.log = () => {} // 不记录临时管理令牌
    stack = await startStack({ port: 0, staticDir: DIST, signaling: false, tls: false })
  } finally { console.log = log }
  const address = stack.server.address()
  assert.ok(address && typeof address !== 'string')
  const executablePath = process.env['BROWSER_PATH']
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'msedge' })
  const owner = await browser.newPage()
  // 让 Playwright 能准确拦截一次响应，模拟请求已到达服务端但回执丢失。
  const filler = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } })
  const errors: string[] = []
  for (const page of [owner, filler]) {
    page.setDefaultTimeout(10_000)
    page.on('pageerror', error => errors.push(error.message))
  }
  await owner.goto(`http://127.0.0.1:${address.port}/collect`)
  await owner.getByRole('link', { name: '＋ 新建收集表' }).click()
  await owner.waitForURL('**/collect/new')
  await owner.locator('.collect-builder-title input').fill('报名测试')
  await owner.getByRole('button', { name: '创建收集表', exact: true }).click()
  await owner.locator('.collect-live.is-ok').waitFor()
  const id = new URL(owner.url()).searchParams.get('form')
  assert.ok(id)
  const shard = collectShardDocName(id, 0)
  const file = join(dir, shard + '.ydoc')
  await filler.goto(owner.url())
  const name = filler.locator('#fill-c1')
  const submit = filler.getByRole('button', { name: '提交填写' })
  const alert = filler.locator('.collect-fill-form [role=alert]')
  const success = filler.getByRole('heading', { name: '提交成功' })
  const rows = owner.locator('.collect-table-row')
  const diskNames = () => readCollectRows(shard).map(row => row.cells['c1'])
  await name.fill('甲')
  assert.equal(await filler.locator('.collect-workspace').count(), 0)

  // 已加载的空分片在首次写盘时遇到同名目录，必须显示错误并保留答案。
  mkdirSync(file)
  try {
    await submit.click()
    await alert.filter({ hasText: '暂时无法保存' }).waitFor()
    assert.equal(await name.inputValue(), '甲')
    assert.equal(await success.count(), 0)
    assert.equal(await rows.count(), 0)
  } finally { rmdirSync(file) }

  async function loseReceipt() {
    await filler.route(`**/api/forms/${id}/responses`, async route => {
      const response = await route.fetch()
      assert.equal(response.status(), 201)
      await route.abort()
    }, { times: 1 })
    await submit.click()
    await alert.waitFor()
  }
  await loseReceipt()
  await rows.first().waitFor()
  assert.deepEqual(diskNames(), ['甲'])
  await submit.click()
  await success.waitFor()
  assert.deepEqual(diskNames(), ['甲'])
  assert.equal(await rows.count(), 1)

  await filler.getByRole('button', { name: '再填一份' }).click()
  await name.fill('乙')
  await loseReceipt()
  await name.fill('丙')
  await submit.click()
  await success.waitFor()
  await rows.nth(2).waitFor()
  await owner.locator('.collect-summary-head').filter({ hasText: '共 3 行' }).waitFor()
  assert.deepEqual(diskNames(), ['甲', '乙', '丙'])

  // 已确认的 HTTP 写入不会压掉创建者之后通过 WebSocket 发来的修改。
  await rows.first().getByLabel('姓名').fill('甲改')
  const deadline = Date.now() + 5000
  while (diskNames()[0] !== '甲改' && Date.now() < deadline) await delay(50)
  assert.deepEqual(diskNames(), ['甲改', '乙', '丙'])
  assert.deepEqual(errors, [])
  console.log('收集表双端回归通过，覆盖保存失败、回执丢失、原样重试、修改后提交和创建者在线编辑。')
} finally {
  await browser?.close()
  await stack?.close()
  rmSync(dir, { recursive: true, force: true })
}
