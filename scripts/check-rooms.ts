/** 构建前端后运行 npm run test:rooms，使用临时测试证书。 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { DIST } from './startup-guard.ts'

// 在服务端模块读取配置之前指定独立目录。全程不启动 UDP 广播。
const dataDir = mkdtempSync(join(tmpdir(), 'colanwrite-rooms-'))
process.env['COLANWRITE_DATA_DIR'] = dataDir
const { startStack } = await import('../packages/server/src/stack.ts')
const browsers: Browser[] = []
const editor = '.colanwrite-editor.ProseMirror'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const ready = (page: Page) => page.locator('.sync-chip.is-synced').waitFor({ timeout: 15000 })

async function launch(url: string, name: string): Promise<Page> {
  const executablePath = process.env['BROWSER_PATH']
  // 开发证书是自签名的，Playwright 的独立配置不继承系统信任链，测试里显式忽略。
  const options = { args: ['--ignore-certificate-errors'] }
  const browser = await chromium.launch(executablePath ? { executablePath, ...options } : { channel: 'msedge', ...options })
  browsers.push(browser)
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  await page.goto(url)
  await page.getByLabel('我的显示名').fill(name)
  return page
}

async function append(page: Page, text: string): Promise<void> {
  await page.locator(editor).click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText(text)
}

async function contains(page: Page, text: string): Promise<void> {
  await page.waitForFunction(([selector, fragment]) => {
    const copy = document.querySelector(selector!)?.cloneNode(true) as HTMLElement | undefined
    copy?.querySelectorAll('[class*=collaboration], .ProseMirror-widget, .ProseMirror-separator')
      .forEach(node => node.remove())
    return copy?.textContent?.includes(fragment!)
  }, [editor, text])
}

async function enterPassword(page: Page, password: string): Promise<void> {
  await page.getByLabel('房间口令').fill(password)
  await button(page, '加入').click()
}

async function checkObserver(writer: Page, observer: Page): Promise<void> {
  await ready(observer)
  await observer.locator('.editor-readonly-banner').waitFor()
  assert.equal(new URL(observer.url()).searchParams.get('observe'), '1')
  assert.equal(await observer.locator(editor).getAttribute('contenteditable'), 'false')
  // 页面底色只保存在本机，观察者仍可调整；所有写入文档的控件必须禁用。
  const enabled = observer.locator('.toolbar :is(button, select):enabled')
  assert.deepEqual(await enabled.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))), ['页面底色'])
  // 要从另一端核对，单看观察者自身的身份牌发现不了光标扩展覆盖用户状态的问题。
  await writer.locator('.peer-item:not(.is-self) .readonly-chip').filter({ hasText: '观察者' }).waitFor()
}

async function exercise(url: string, stopServer: () => Promise<void>): Promise<void> {
  const a = await launch(url, '演示甲')
  const b = await launch(url, '演示乙')
  await button(a, '新建房间').click()
  await button(a, '创建房间').click()
  await ready(a)
  const room = await a.locator('.room-code').innerText()
  // 模拟从静态站打开带过期服务地址的邀请。保留房间和身份，手动修改后应立即生效。
  const broken = new URL(url)
  broken.searchParams.set('room', room)
  broken.searchParams.set('server', 'https://localhost:1')
  broken.searchParams.set('mode', 'ws')
  broken.searchParams.set('observe', '1')
  await b.goto(broken.href)
  // Hocuspocus 首次连接失败后会短暂进入"连接中"再回"已离线"。记录这次抖动：
  // 检测结果必须保留，ServerCheck 不能在期间被卸载后重置回初始状态。
  await b.locator('.status-badge').waitFor()
  await b.evaluate(() => {
    const badge = document.querySelector('.status-badge')
    if (!badge) throw new Error('status-badge 不存在')
    ;(window as unknown as { __sawConnecting?: boolean }).__sawConnecting = false
    new MutationObserver(() => {
      if (badge.classList.contains('phase-connecting')) (window as unknown as { __sawConnecting?: boolean }).__sawConnecting = true
    }).observe(badge, { attributes: true, attributeFilter: ['class'] })
  })
  await button(b, '检测连接').click()
  const probe = b.getByRole('link', { name: '在新窗口检查服务' })
  await probe.waitFor()
  assert.equal(await probe.getAttribute('href'), 'https://localhost:1/api/health')
  await b.waitForFunction(() => (window as unknown as { __sawConnecting?: boolean }).__sawConnecting === true)
  await b.locator('.status-badge.phase-offline').waitFor()
  await probe.waitFor()
  assert.equal(await probe.getAttribute('href'), 'https://localhost:1/api/health')
  await b.locator('.server-check [role="status"]').filter({ hasText: '当前页面无法访问服务' }).waitFor()
  await b.getByRole('region', { name: '服务地址' }).getByRole('button', { name: '设置', exact: true }).click()
  // 同源地址会自动清掉 server。用同一服务的另一回环地址，覆盖跨源保存与恢复同源。
  const alternate = new URL(url)
  alternate.hostname = '127.0.0.1'
  const settings = b.getByRole('dialog', { name: '服务地址', exact: true })
  await settings.getByLabel('服务地址').fill(alternate.origin)
  await settings.getByRole('button', { name: '保存并重新加载' }).click()
  await b.getByRole('dialog', { name: '保存服务地址并重新加载？' })
    .getByRole('button', { name: '保存并重新加载' }).click()
  await b.waitForURL(href => href.searchParams.get('server') === alternate.origin)
  await checkObserver(a, b)
  assert.equal(new URL(b.url()).searchParams.get('server'), alternate.origin)
  await b.getByRole('region', { name: '服务地址' }).getByRole('button', { name: '设置', exact: true }).click()
  await button(b, '恢复同源').click()
  await b.getByRole('dialog', { name: '恢复同源并重新加载？' })
    .getByRole('button', { name: '恢复并重新加载' }).click()
  await b.waitForURL(href => !href.searchParams.has('server'))
  await checkObserver(a, b)
  console.log('通过：检测失效服务地址、修改邀请中的后端、恢复同源并保留身份')
  await b.goto(url + 'r/' + room)
  await ready(b)
  await append(a, '共同草稿')
  await contains(b, '共同草稿')
  await b.locator('.collaboration-carets__label').filter({ hasText: '演示甲' }).first().waitFor({ state: 'attached' })
  await b.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration())?.active)
  await b.context().setOffline(true)
  try {
    await b.reload()
    await contains(b, '共同草稿')
    await append(b, '离线续写')
    await append(a, '在线续写')
    assert.ok(!(await a.locator(editor).innerText()).includes('离线续写'))
    assert.ok(!(await b.locator(editor).innerText()).includes('在线续写'))
  } finally {
    await b.context().setOffline(false)
  }
  await Promise.all([contains(a, '离线续写'), contains(b, '在线续写')])
  console.log('通过：公开房直达、远程光标、离线刷新和双向合并')

  await button(b, '离开').click()
  await b.getByLabel('以观察者身份加入').check()
  await b.getByLabel('房间短码').fill(room)
  await button(b, '加入').click()
  await checkObserver(a, b)
  await append(a, '观察者可见')
  await contains(b, '观察者可见')
  await b.locator('.collaboration-carets__label').filter({ hasText: '演示甲' }).first().waitFor({ state: 'attached' })
  await b.reload()
  await checkObserver(a, b)
  await b.context().setOffline(true)
  try {
    await button(b, '手动重连').click()
  } finally {
    await b.context().setOffline(false)
  }
  await checkObserver(a, b)
  await b.locator('.peer-item:not(.is-self)').filter({ hasText: '演示甲' }).waitFor()
  await append(a, '重连后更新')
  await contains(b, '重连后更新')
  await b.locator('.collaboration-carets__label').filter({ hasText: '演示甲' }).first().waitFor({ state: 'attached' })
  console.log('通过：大厅选择观察者、双端标识、工具栏禁用、刷新和手动重连保留身份')

  await Promise.all([a, b].map(page => button(page, '离开').click()))
  const publicRoom = a.locator('.room-row').filter({ hasText: room })
  await publicRoom.locator('.room-close').click()
  await a.getByRole('dialog').locator('.dialog-confirm').click()
  await publicRoom.waitFor({ state: 'detached' })
  await b.goto(url + '?room=' + room)
  await b.getByRole('alert').filter({ hasText: '已关闭' }).waitFor()
  await button(b, '返回房间列表').click()
  await b.getByLabel('房间短码').waitFor()
  console.log('通过：关闭房间后，旧链接提示已关闭并可返回大厅')

  // 服务端踢出回归：Hocuspocus 只发 CLOSE 协议消息、不断开 WebSocket，
  // 客户端必须自己识别并切到"已关闭"，不能继续显示"已连接/已同步"。
  await button(a, '新建房间').click()
  await button(a, '创建房间').click()
  await ready(a)
  const kickRoom = await a.locator('.room-code').innerText()
  await b.goto(url + '?room=' + kickRoom)
  await ready(b)
  const kicked = await a.evaluate(async ({ room, key }) => {
    const list = JSON.parse(localStorage.getItem(key) ?? '[]') as Array<{ code: string; token: string }>
    const token = list.find((r) => r.code === room)?.token ?? ''
    const res = await fetch('/api/rooms/' + room + '/close', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ownerToken: token }),
    })
    return { status: res.status, body: await res.json() as { kicked?: number } }
  }, { room: kickRoom, key: 'colanwrite:ownedRooms' })
  assert.equal(kicked.status, 200)
  assert.ok((kicked.body.kicked ?? 0) >= 1)
  await a.getByText('该房间已关闭').waitFor()
  await b.getByText('该房间已关闭').waitFor()
  assert.equal(await a.locator(editor).count(), 0)
  await button(a, '返回房间列表').click()
  await button(b, '返回房间列表').click()
  await a.getByLabel('房间短码').waitFor()
  console.log('通过：在线成员被服务端踢出后立即显示已关闭')
  // 口令本身也可以以观察者标记开头。
  const password = 'ro:' + crypto.randomUUID().slice(0, 16)
  // 加入与新建使用独立口令，防止把上次尝试加入的口令带到新房间。
  await a.getByLabel('房间口令').fill('unrelated-join-password')
  await button(a, '新建房间').click()
  const createSecret = a.getByRole('dialog').getByLabel('新房间口令')
  assert.equal(await createSecret.inputValue(), '')
  await createSecret.fill(password)
  await button(a, '创建房间').click()
  await ready(a)
  await append(a, '口令房草稿')
  await button(a, '邀请').click()
  const dialog = a.getByRole('dialog')
  const host = dialog.getByLabel('局域网地址')
  await host.waitFor()
  // 无网卡的测试机器用保留的示例地址检查生成过程，不向它发请求。
  if (await host.evaluate(el => el.tagName === 'INPUT')) await host.fill('192.0.2.7')
  const invitation = new URL(await dialog.getByLabel('邀请链接').inputValue())
  assert.notEqual(invitation.hostname, 'localhost')
  assert.equal(invitation.searchParams.get('room'), new URL(a.url()).searchParams.get('room'))
  assert.equal(invitation.searchParams.get('server'), invitation.origin)
  assert.ok(!invitation.href.includes(password))
  assert.equal(invitation.searchParams.has('observe'), false)
  await dialog.getByLabel('邀请对方以观察者身份加入').check()
  const observeLink = new URL(await dialog.getByLabel('邀请链接').inputValue())
  assert.equal(observeLink.searchParams.get('observe'), '1')
  assert.ok(!observeLink.href.includes(password))
  await dialog.getByAltText('加入房间二维码').evaluate(el => (el as HTMLImageElement).decode())
  await button(a, '关闭').click()
  // 本机回归只访问受信任的 localhost，不修改系统证书或访问局域网地址。
  observeLink.searchParams.set('server', new URL(url).origin)
  await b.goto(url + observeLink.search)
  console.log('正在验证错误口令，预期服务端记录一次拒绝。')
  await enterPassword(b, '输入有误')
  await b.getByRole('alert').filter({ hasText: '口令' }).waitFor()
  assert.equal(await b.locator('.sync-chip').count(), 0)
  await enterPassword(b, password)
  await checkObserver(a, b)
  await contains(b, '口令房草稿')
  await b.reload()
  await enterPassword(b, password)
  await checkObserver(a, b)
  await Promise.all([a, b].map(page => button(page, 'P2P 直连').click()))
  await Promise.all([a, b].map(page => page.locator('.status-mode').filter({ hasText: 'P2P' }).waitFor()))
  await checkObserver(a, b)
  await ready(a)
  await append(a, '直连旁听')
  await contains(b, '直连旁听')
  await Promise.all([a, b].map(page => button(page, '服务器模式').click()))
  await Promise.all([a, b].map(page => page.locator('.status-mode').filter({ hasText: '服务器模式' }).waitFor()))
  await checkObserver(a, b)
  await ready(a)
  console.log('通过：口令房观察者邀请、输错重试、补填口令、切换 P2P 再切回')
  await button(b, '离开').click()
  await b.getByLabel('房间短码').waitFor()
  assert.equal(new URL(b.url()).searchParams.has('observe'), false)
  await b.goto(a.url())
  await enterPassword(b, password)
  await ready(b)
  assert.equal(await b.locator(editor).getAttribute('contenteditable'), 'true')
  await append(b, '重新加入')
  await contains(a, '重新加入')
  for (const page of [a, b]) {
    assert.ok(!page.url().includes(password))
    assert.ok(await page.evaluate(pw => !JSON.stringify([localStorage, sessionStorage]).includes(pw), password))
  }
  console.log('通过：邀请二维码、口令提示、错误重试、刷新后重新认证')

  await b.context().setOffline(true)
  try {
    await b.reload()
    await contains(b, '重新加入')
    await append(b, '待认证的离线修改')
    await append(a, '另一端在线修改')
    await contains(b, '待认证的离线修改')
  } finally {
    await b.context().setOffline(false)
  }
  await enterPassword(b, password)
  await ready(b)
  await contains(b, '另一端在线修改')
  await contains(a, '待认证的离线修改')
  console.log('通过：口令房离线续写，重连后重新认证并合并')

  await button(a, 'P2P 直连').click()
  // P2P 尚未发现对端时，状态栏会等待 8 秒才允许重填，需额外留出渲染时间。
  await button(a, '重新输入口令').waitFor({ timeout: 15000 })
  assert.equal(await a.locator('.sync-chip.is-synced').count(), 0)
  await button(a, '重新输入口令').click()
  await enterPassword(a, password)
  await button(b, 'P2P 直连').click()
  await Promise.all([a, b].map(async page => {
    await page.locator('.status-mode').filter({ hasText: 'P2P' }).waitFor()
    await ready(page)
  }))
  await append(a, '直连已建立')
  await contains(b, '直连已建立')
  await stopServer()
  await append(a, '停服后甲')
  await contains(b, '停服后甲')
  await append(b, '停服后乙')
  await contains(a, '停服后乙')
  console.log('通过：切换到 P2P、服务退出、停服后双方继续编辑')
  await b.reload()
  await enterPassword(b, password)
  await contains(b, '停服后乙')
  console.log('通过：P2P 口令房停服后从本机缓存重新打开')
}

let stack: Awaited<ReturnType<typeof startStack>> | undefined
try {
  const log = console.log
  try {
    console.log = () => {} // 测试日志不记录临时管理员令牌
    stack = await startStack({ port: 0, staticDir: DIST, certDir: join(dataDir, 'certs') })
  } finally { console.log = log }
  const address = stack.server.address()
  assert.ok(address && typeof address !== 'string')
  await exercise(`https://localhost:${address.port}/`, stack.close)
} finally {
  await Promise.allSettled(browsers.map(b => b.close()))
  await stack?.close()
  rmSync(dataDir, { recursive: true, force: true })
}
