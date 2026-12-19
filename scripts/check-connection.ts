/** npm run test:connection。真实关闭 /collab 的升级连接，保持 HTTP 健康接口可用。 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { chromium, type Browser, type Page } from 'playwright-core'
import { DIST } from './startup-guard.ts'

const dir = mkdtempSync(join(tmpdir(), 'colanwrite-connection-'))
process.env['COLANWRITE_DATA_DIR'] = dir
delete process.env['ADMIN_TOKEN']
delete process.env['LOG_FILE']
const { startStack } = await import('../packages/server/src/stack.ts')
type Stack = Awaited<ReturnType<typeof startStack>>
const host = '127.0.0.1'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const ready = (page: Page) => page.locator('.sync-chip.is-synced').waitFor({ timeout: 15000 })
function port(stack: Stack) {
  const address = stack.server.address()
  assert.ok(address && typeof address !== 'string')
  assert.equal(address.address, host)
  return address.port
}

async function exercise(browser: Browser, app: Stack, untrusted: Stack) {
  const base = 'http://' + host + ':' + port(app)
  const tls = 'https://' + host + ':' + port(untrusted)
  const channels = new Set<Duplex>()
  let blocked = false
  app.server.prependListener('upgrade', (request, socket) => {
    if (request.url?.split('?')[0] !== '/collab') return
    if (blocked) return socket.destroy()
    channels.add(socket)
    socket.once('close', () => channels.delete(socket))
  })
  const errors: string[] = []
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  page.on('pageerror', e => errors.push(e.message))
  page.setDefaultTimeout(12000)
  await page.goto(base)
  await page.getByLabel('我的显示名').fill('联调甲')
  await button(page, '新建房间').click()
  await button(page, '创建房间').click()
  await ready(page)
  const room = new URL(page.url()).searchParams.get('room')
  assert.ok(room)
  assert.ok(channels.size > 0)
  blocked = true
  for (const socket of channels) socket.destroy()
  const check = page.locator('.server-check')
  await button(page, '检测连接').click()
  await check.getByText('服务接口 · 通过').waitFor()
  await check.getByText('协作通道 · 失败').waitFor()
  assert.ok((await check.innerText()).includes('/collab'))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const diagnostic = check.getByRole('link', { name: '查看完整诊断' })
  assert.equal(await diagnostic.getAttribute('target'), '_blank')
  const diagnosticUrl = new URL((await diagnostic.getAttribute('href'))!, base)
  assert.equal(diagnosticUrl.pathname, '/status')
  assert.deepEqual([...diagnosticUrl.searchParams.keys()], ['mode'])
  await button(page, '离开').click()
  await page.getByRole('dialog', { name: '离开当前房间？' }).waitFor()
  await button(page, '取消').click()
  await page.locator('.app-title').click()
  await page.getByRole('dialog', { name: '返回主页？' }).waitFor()
  await button(page, '取消').click()
  console.log('通过 HTTP 正常但协作握手失败、窄屏展示和断线后的离开提醒。')

  const report = await browser.newPage()
  report.setDefaultTimeout(12000)
  report.on('pageerror', e => errors.push(e.message))
  diagnosticUrl.searchParams.set('room', room)
  diagnosticUrl.searchParams.set('token', 'test-private-value')
  diagnosticUrl.hash = 'hidden-data'
  await report.goto(diagnosticUrl.href)
  await report.locator('.status-summary.is-fail').filter({ hasText: '/collab' }).waitFor()
  const summary = await report.getByLabel('诊断报告').inputValue()
  assert.match(summary, /服务接口 通过/)
  assert.match(summary, /协作通道 失败/)
  for (const value of [host, room, 'test-private-value', 'hidden-data', 'http://']) {
    assert.ok(!summary.includes(value), '诊断报告包含不应复制的链接信息')
  }
  blocked = false
  await ready(page)
  assert.equal(await check.count(), 0)
  await button(report, '重新检测').click()
  await report.getByText('协作通道握手成功', { exact: true }).waitFor()
  assert.equal(await report.locator('.status-summary.is-fail').count(), 0)
  assert.equal(new URL(page.url()).searchParams.get('room'), room)
  console.log('通过诊断报告脱敏、原会话自动重连和重新检测。')

  // 独立临时证书没有加入系统信任。页面仍可加载，但浏览器必须拒绝后端。
  const broken = new URL(page.url())
  broken.searchParams.set('server', tls)
  await page.goto(broken.href)
  await Promise.all([
    page.waitForEvent('requestfailed', {
      predicate: request => request.url() === tls + '/api/health' && !!request.failure()?.errorText.includes('CERT'),
    }),
    button(page, '检测连接').click(),
  ])
  await check.getByText('服务接口 · 失败').waitFor()
  await check.getByText('协作通道 · 失败').waitFor()
  const link = check.getByRole('link', { name: '在新窗口检查服务' })
  assert.equal(await link.getAttribute('href'), tls + '/api/health')
  const full = new URL((await check.getByRole('link', { name: '查看完整诊断' }).getAttribute('href'))!, base)
  assert.deepEqual(Object.fromEntries(full.searchParams), { mode: 'ws', server: tls })
  assert.deepEqual(errors, [])
  console.log('通过跨源临时证书不受信任时的离线提示、检查链接和后端保留。')
}

let browser: Browser | undefined
let app: Stack | undefined
let untrusted: Stack | undefined
try {
  const log = console.log
  try {
    console.log = () => {} // 不输出临时服务的管理凭证
    app = await startStack({ host, port: 0, staticDir: DIST, tls: false, signaling: false })
    untrusted = await startStack({
      host, port: 0, certDir: join(dir, 'certs'), collab: false, signaling: false, api: false,
    })
  } finally { console.log = log }
  const executablePath = process.env['BROWSER_PATH']
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'msedge' })
  await exercise(browser, app, untrusted)
} finally {
  await browser?.close()
  await Promise.all([app?.close(), untrusted?.close()])
  rmSync(dir, { recursive: true, force: true })
}
