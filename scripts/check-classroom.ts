/** 先构建前端，再运行 npm run test:classroom。两个测试域名仅在本次浏览器进程内解析到回环地址。 */
import assert from 'node:assert/strict'
import { createHash, X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { ensureTlsMaterial } from '../packages/server/src/tls.ts'
import { DIST } from './startup-guard.ts'

const frontendHost = 'classroom-front.test'
const backendHost = 'classroom-server.test'
const dataDir = mkdtempSync(join(tmpdir(), 'colanwrite-classroom-'))
const certDir = join(dataDir, 'certs')
process.env['COLANWRITE_DATA_DIR'] = dataDir
delete process.env['LOG_FILE']
const { startStack } = await import('../packages/server/src/stack.ts')
type Stack = Awaited<ReturnType<typeof startStack>>

const editor = '.colanwrite-editor.ProseMirror[contenteditable="true"]'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const ready = (page: Page) => page.locator('.sync-chip.is-synced').waitFor({ timeout: 15000 })

function origin(host: string, stack: Stack) {
  const address = stack.server.address()
  assert.ok(address && typeof address !== 'string')
  return `https://${host}:${address.port}`
}

async function append(page: Page, text: string) {
  await page.locator(editor).focus()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText(text)
}

async function content(page: Page, expected: string[]) {
  // 远程光标及显示名不属于正文。检查每段都出现一次，并比较三端的完整字符顺序。
  const handle = await page.waitForFunction(({ selector, parts }) => {
    const copy = document.querySelector(selector)?.cloneNode(true) as HTMLElement | undefined
    if (!copy) return false
    copy.querySelectorAll('[class*=collaboration], .ProseMirror-widget, .ProseMirror-separator')
      .forEach(node => node.remove())
    const text = copy.textContent ?? ''
    return parts.every(part => text.includes(part)) && text
  }, { selector: editor, parts: expected })
  const text = await handle.jsonValue()
  await handle.dispose()
  assert.ok(text)
  for (const part of expected) assert.equal(text.split(part).length, 2, `正文中应仅有一份${part}`)
  return text
}

async function agree(pages: Page[], parts: string[]) {
  const [first, ...others] = await Promise.all(pages.map(page => content(page, parts)))
  assert.ok(first)
  for (const other of others) assert.equal(other, first)
  return first
}

async function exercise(browser: Browser, frontend: string, backend: string) {
  const errors: string[] = []
  const lobby = new URL(frontend)
  lobby.searchParams.set('server', backend)
  lobby.searchParams.set('mode', 'ws')
  // 每一端都有单独的 IndexedDB、Service Worker 和 BroadcastChannel。
  const enter = async (name: string, mobile = false) => {
    const page = await browser.newPage(mobile
      ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
      : {})
    page.setDefaultTimeout(12000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(lobby.href)
    await page.getByLabel('我的显示名').fill(name)
    return page
  }
  const [a, b, mobile] = await Promise.all([enter('教师甲'), enter('同学乙'), enter('同学丙', true)])
  const pages = [a, b, mobile]
  assert.equal(new Set(pages.map(page => page.context())).size, 3)
  assert.equal(await mobile.evaluate(() => window.innerWidth), 390)
  const connected = new Set<Page>()
  for (const page of pages) page.on('websocket', socket => {
    const target = new URL(socket.url())
    if (target.origin === backend.replace('https:', 'wss:') && target.pathname === '/collab') connected.add(page)
  })
  await button(a, '新建房间').click()
  await button(a, '创建房间').click()
  await ready(a)
  await button(a, '邀请').click()
  const dialog = a.getByRole('dialog')
  const invitation = new URL(await dialog.getByLabel('邀请链接').inputValue())
  const room = invitation.searchParams.get('room')
  assert.ok(room && room === new URL(a.url()).searchParams.get('room'))
  assert.equal(invitation.origin, frontend)
  assert.equal(invitation.searchParams.get('server'), backend)
  assert.equal(invitation.searchParams.get('mode'), 'ws')
  await dialog.getByAltText('加入房间二维码').evaluate(el => (el as HTMLImageElement).decode())
  await button(a, '关闭').click()
  await Promise.all([b, mobile].map(page => page.goto(invitation.href)))
  await Promise.all(pages.map(ready))
  assert.equal(connected.size, 3)

  const online = (count: number) => a.waitForFunction(async ({ backend, room, count }) => {
    const response = await fetch(backend + '/api/rooms', { cache: 'no-store' })
    const { rooms } = await response.json() as { rooms: Array<{ code: string; users: number }> }
    return rooms.find(r => r.code === room)?.users === count
  }, { backend, room, count }, { polling: 150 })
  await online(3)
  console.log('通过跨源邀请、二维码生成及三端 WSS 同步，服务端确认 3 个独立连接。')

  const initial = ['【教师记录】', '【学生笔记】', '【手机补充】']
  await Promise.all(pages.map((page, index) => append(page, initial[index]!)))
  const before = await agree(pages, initial)
  console.log('通过三端同时编辑，完整正文次序一致。')

  // 离线重载会断开原有 WebSocket，确保离线写入只来自本机缓存。
  await mobile.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration())?.active)
  const desktopNotes = ['【在线甲续写】', '【在线乙续写】']
  const offlineNote = '【离线丙续写】'
  await mobile.context().setOffline(true)
  try {
    await mobile.reload()
    await online(2)
    assert.equal(await content(mobile, initial), before)
    await Promise.all([append(a, desktopNotes[0]!), append(b, desktopNotes[1]!), append(mobile, offlineNote)])
    const desktop = await agree([a, b], [...initial, ...desktopNotes])
    const local = await content(mobile, [...initial, offlineNote])
    assert.ok(!desktop.includes(offlineNote))
    assert.ok(desktopNotes.every(note => !local.includes(note)))
  } finally {
    await mobile.context().setOffline(false)
  }
  await ready(mobile)
  await online(3)
  const all = [...initial, ...desktopNotes, offlineNote]
  const merged = await agree(pages, all)
  console.log('通过手机视口离线重载、两侧独立续写与自动重连合并。')
  await Promise.all(pages.map(page => page.reload()))
  await Promise.all(pages.map(ready))
  await online(3)
  assert.equal(await agree(pages, all), merged)
  // 全新会话没有历史缓存，再从服务端取一次合并后的正文。
  const fresh = await browser.newPage()
  fresh.setDefaultTimeout(12000)
  fresh.on('pageerror', error => errors.push(error.message))
  await fresh.goto(invitation.href)
  await ready(fresh)
  assert.equal(await content(fresh, all), merged)
  assert.deepEqual(errors, [])
  console.log('通过三端刷新和全新会话复核，六段修改均仅出现一次。')
}

let browser: Browser | undefined
let front: Stack | undefined
let back: Stack | undefined
try {
  await ensureTlsMaterial({ dir: certDir, targets: { dns: [frontendHost, backendHost], ips: [] } })
  const log = console.log
  try {
    console.log = () => {} // 不记录临时管理员令牌
    back = await startStack({ host: '127.0.0.1', port: 0, certDir, autoCert: false, signaling: false })
    front = await startStack({
      host: '127.0.0.1', port: 0, certDir, autoCert: false, staticDir: DIST, api: false, collab: false, signaling: false,
    })
  } finally { console.log = log }
  // 仅在隔离测试进程中放行本次临时证书的公钥，不修改系统信任。
  const cert = new X509Certificate(readFileSync(join(certDir, 'cert.pem')))
  const spki = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
  const executablePath = process.env['BROWSER_PATH']
  browser = await chromium.launch({
    ...(executablePath ? { executablePath } : { channel: 'msedge' }),
    args: [
      '--no-proxy-server',
      `--host-resolver-rules=MAP ${frontendHost} 127.0.0.1, MAP ${backendHost} 127.0.0.1`,
      `--ignore-certificate-errors-spki-list=${spki}`,
    ],
  })
  await exercise(browser, origin(frontendHost, front), origin(backendHost, back))
} finally {
  try {
    await browser?.close()
  } finally {
    await Promise.all([front?.close(), back?.close()])
    rmSync(dataDir, { recursive: true, force: true })
  }
}
