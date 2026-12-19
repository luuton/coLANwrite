/** 构建前端后运行 npm run test:editor，使用临时测试证书。 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Locator, type Page } from 'playwright-core'
import { DIST } from './startup-guard.ts'

// 服务端在导入时读取配置。测试房间只存放在临时目录，不启动局域网广播。
const dataDir = mkdtempSync(join(tmpdir(), 'colanwrite-editor-'))
process.env['COLANWRITE_DATA_DIR'] = dataDir
const { startStack } = await import('../packages/server/src/stack.ts')
const browsers: Browser[] = []
const pageErrors: string[] = []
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
  page.on('pageerror', error => pageErrors.push(error.message))
  page.setDefaultTimeout(8000)
  await page.goto(url)
  await page.getByLabel('我的显示名').fill(name)
  return page
}

const cell = (page: Page, row: number, col: number) =>
  page.locator(`${editor} table tr`).nth(row).locator('td, th').nth(col)
const metric = (page: Page) => page.locator('.traffic-panel .metric-value').first()

/** 链接文字可能被远端光标标签或 ProseMirror 的 widget/separator 污染；克隆并剥离后再取真实文字。 */
async function linkText(link: Locator): Promise<string> {
  return link.evaluate(el => {
    const copy = el.cloneNode(true) as HTMLElement
    copy.querySelectorAll('[class*=collaboration], .ProseMirror-widget, .ProseMirror-separator')
      .forEach(node => node.remove())
    return copy.textContent ?? ''
  })
}

async function updateBytes(page: Page): Promise<number> {
  const smallUpdate = metric(page).filter({ hasText: /^\d+ B$/ })
  await smallUpdate.waitFor({ state: 'attached' })
  const bytes = parseInt(await smallUpdate.innerText(), 10)
  assert.ok(bytes > 0)
  return bytes
}

// 刷新离线乙端以断开已有的 WebSocket，保证操作基于同一旧版本，避免顺序写入冒充并发。
async function concurrent(a: Page, b: Page, edit: (page: Page, who: string) => Promise<void>): Promise<void> {
  await b.waitForFunction(async () => !!(await navigator.serviceWorker.getRegistration())?.active)
  await b.context().setOffline(true)
  try {
    await b.reload()
    await b.locator('.traffic-panel .persistence-note.is-ready').waitFor({ state: 'attached' })
    await Promise.all([edit(a, '甲'), edit(b, '乙')])
  } finally {
    await b.context().setOffline(false)
  }
  await ready(b)
}

async function checkConcurrentTables(a: Page, b: Page): Promise<void> {
  await a.locator(editor).click()
  await a.keyboard.insertText('共同记录')
  await b.locator(`${editor} p`).filter({ hasText: '共同记录' }).waitFor()
  await concurrent(a, b, async (page, who) => {
    await page.locator(`${editor} p`).filter({ hasText: '共同记录' }).click()
    await page.keyboard.press('End')
    await button(page, '插入表格').click()
    await cell(page, 0, 0).click()
    await page.keyboard.insertText(who + '表')
    assert.equal(await page.locator(`${editor} table`).count(), 1)
  })
  const orders = await Promise.all([a, b].map(async page => {
    const tables = page.locator(`${editor} table`)
    for (const name of ['甲表', '乙表']) await tables.filter({ hasText: name }).waitFor()
    assert.equal(await tables.count(), 2)
    for (const table of await tables.all()) {
      const widths = await table.evaluate(el => Array.from((el as HTMLTableElement).rows, row => row.cells.length))
      assert.deepEqual(widths, [3, 3, 3])
    }
    return tables.first().evaluate(el => el.textContent?.includes('甲表'))
  }))
  assert.equal(orders[0], orders[1])
  console.log('通过：两端同时插入表格，合并后顺序和行列结构一致')
}

async function checkCellContent(a: Page, b: Page): Promise<void> {
  await concurrent(a, b, async (page, who) => {
    await cell(page, 1, 1).click()
    // 标记不与光标显示名重复。
    await page.keyboard.insertText(who === '甲' ? '春' : '秋')
  })
  const values = await Promise.all([a, b].map(async page => {
    const target = cell(page, 1, 1)
    await target.filter({ hasText: '春' }).filter({ hasText: '秋' }).waitFor()
    return target.evaluate(el => {
      const copy = el.cloneNode(true) as HTMLElement
      copy.querySelectorAll('[class*=collaboration], .ProseMirror-widget').forEach(node => node.remove())
      return copy.textContent ?? ''
    })
  }))
  assert.match(values[0]!, /^(春秋|秋春)$/)
  assert.equal(values[0], values[1])
  await cell(a, 2, 0).click()
  await a.keyboard.insertText('上')
  await cell(b, 2, 0).filter({ hasText: '上' }).waitFor()
  const bytes = await updateBytes(a)
  await a.keyboard.press('Shift+Enter')
  await a.keyboard.insertText('下')
  await cell(a, 2, 2).click()
  await button(a, '无序列表').click()
  await a.keyboard.insertText('主项')
  await a.keyboard.press('Enter')
  await a.keyboard.press('Tab')
  await a.keyboard.insertText('子项')
  for (const page of [a, b]) {
    await cell(page, 2, 0).filter({ hasText: '下' }).locator('p > br:not(.ProseMirror-trailingBreak)')
      .waitFor({ state: 'attached' })
    await cell(page, 2, 2).locator('ul li ul li').filter({ hasText: '子项' }).waitFor()
  }
  console.log(`通过：同格并发合并、格内换行和嵌套列表；单元格输入一个汉字的 CRDT 增量 ${bytes} B`)
}

async function checkTable(a: Page, b: Page): Promise<void> {
  // 每一步都核对两端完整矩阵，避免只检查总格数时漏掉缺列、串格或重复内容。
  async function grid(rows: number, cols: number, left = '', right = ''): Promise<void> {
    const expected = Array.from({ length: rows }, () => Array<string>(cols).fill(''))
    expected[1]![0] = left
    expected[2]![1] = right
    await Promise.all([a, b].map(page => page.waitForFunction(({ editor, expected }) => {
      const tables = document.querySelectorAll<HTMLTableElement>(`${editor} table`)
      if (tables.length !== 1) return false
      const table = tables[0]!.cloneNode(true) as HTMLTableElement
      table.querySelectorAll('[class*=collaboration], .ProseMirror-widget, .ProseMirror-separator')
        .forEach(node => node.remove())
      const actual = Array.from(table.rows, row => Array.from(row.cells, td => td.textContent))
      return JSON.stringify(actual) === JSON.stringify(expected)
    }, { editor, expected })))
  }

  await a.locator(editor).click()
  await button(a, '插入表格').click()
  await grid(3, 3)
  assert.ok(await button(a, '插入表格').isDisabled())
  assert.ok(await button(a, '合并单元格').isDisabled())
  await cell(a, 1, 0).dragTo(cell(a, 1, 1))
  await button(a, '合并单元格').click()
  for (const page of [a, b]) await page.locator(`${editor} td[colspan="2"]`).waitFor()
  await button(a, '拆分单元格').click()
  await grid(3, 3)
  for (const tag of ['td', 'th']) {
    await button(a, '切换表头行').click()
    for (const page of [a, b]) await page.locator(`${editor} tr:first-child > ${tag}`).nth(2).waitFor()
  }
  console.log('通过：表格选区工具、合并和拆分单元格、切换表头')
  await cell(a, 2, 2).click()
  await button(a, '下方插入行').click()
  await grid(4, 3)
  await cell(a, 3, 2).click()
  await button(a, '右侧插入列').click()
  await grid(4, 4)

  // 重载使甲的撤销栈从空开始，避免 Yjs 把刚才的结构操作和输入合并为一次撤销。
  await a.reload()
  await ready(a)
  await grid(4, 4)
  await Promise.all([cell(a, 1, 0).click(), cell(b, 2, 1).click()])
  await Promise.all([a.keyboard.insertText('甲编辑'), b.keyboard.insertText('乙编辑')])
  await grid(4, 4, '甲编辑', '乙编辑')
  await button(a, '撤销').click()
  await grid(4, 4, '', '乙编辑')
  await button(a, '重做').click()
  await grid(4, 4, '甲编辑', '乙编辑')
  await b.reload()
  await ready(b)
  await grid(4, 4, '甲编辑', '乙编辑')
  console.log('通过：表格插入、行列扩展、不同单元格并发输入、独立撤销重做和刷新恢复')

  await cell(a, 3, 3).click()
  await button(a, '删除行').click()
  await grid(3, 4, '甲编辑', '乙编辑')
  await cell(a, 2, 3).click()
  await button(a, '删除列').click()
  await grid(3, 3, '甲编辑', '乙编辑')
  await checkCellContent(a, b)
  await cell(a, 2, 2).click()
  await button(a, '删除表格').click()
  await Promise.all([a, b].map(page => page.locator(`${editor} table`).waitFor({ state: 'detached' })))
  await button(a, '删除表格').waitFor({ state: 'hidden' })
  assert.ok(await button(a, '插入表格').isEnabled())
  console.log('通过：删除行、列和整张表，另一端保持同步')
}

async function checkLinks(a: Page, b: Page): Promise<void> {
  const text = '课设文档'
  const input = a.getByLabel('链接地址')
  const save = button(a, '保存链接')
  async function setLink(url: string): Promise<void> {
    await input.fill(url)
    await save.click()
    await input.waitFor({ state: 'hidden' })
    await Promise.all([a, b].map(page =>
      page.locator(`${editor} a[href="${url}"]`).filter({ hasText: text }).waitFor()))
  }

  await a.locator(editor).click()
  await a.keyboard.press('Control+End')
  await a.keyboard.insertText(text)
  await a.keyboard.press('Shift+Home')
  await button(a, '设置链接').click()
  await input.fill('javascript:void(0)')
  await save.click()
  await a.getByRole('dialog').getByRole('alert').waitFor()
  assert.equal(await input.getAttribute('aria-invalid'), 'true')
  for (const page of [a, b]) assert.equal(await page.locator(`${editor} a`).count(), 0)
  const first = 'https://example.org/draft'
  const second = 'https://example.org/final'
  await setLink(first)

  // 将光标放回链接内部，验证只放置光标也能编辑及移除整个链接。
  for (const url of [first, second]) {
    await a.keyboard.press('End')
    await a.keyboard.press('ArrowLeft')
    await button(a, '设置链接').click()
    assert.equal(await input.inputValue(), url)
    if (url === first) await setLink(second)
    else await button(a, '移除链接').click()
  }
  for (const page of [a, b]) {
    await page.locator(`${editor} a`).waitFor({ state: 'detached' })
    await page.locator(`${editor} p`).filter({ hasText: text }).waitFor()
  }
  await a.keyboard.press('Control+End')
  await a.keyboard.press('Enter')
  await button(a, '设置链接').click()
  await input.fill(second)
  await save.click()
  await a.locator(`${editor}:focus`).waitFor()
  await a.keyboard.insertText('后续文字')
  for (const page of [a, b]) {
    await page.locator(`${editor} p`).filter({ hasText: '后续文字' }).waitFor()
    const link = page.locator(`${editor} a[href="${second}"]`)
    assert.equal(await linkText(link), second)
  }
  console.log('通过：拒绝 javascript: 地址、修改和移除链接、无选区插入网址并继续输入纯文本')
}

async function checkReadOnlyToolbar(page: Page): Promise<void> {
  // 页面底色是本机偏好，回放和观察时仍可调整。所有文档编辑按钮都必须禁用。
  const enabled = await page.locator('.toolbar button:enabled').evaluateAll(buttons =>
    buttons.map(button => button.getAttribute('aria-label')))
  assert.deepEqual(enabled, ['页面底色'])
  const paper = () => page.locator('.editor-pane').evaluate(el => getComputedStyle(el).getPropertyValue('--paper'))
  const before = await paper()
  await button(page, '页面底色').click()
  await page.locator('.page-theme-palette .swatch:not(.is-active)').first().click()
  assert.notEqual(await paper(), before)
}

async function checkTasks(a: Page, b: Page): Promise<void> {
  const task = `${editor} ul[data-type="taskList"] > li[data-checked]`
  const nested = `${task} ul[data-type="taskList"] > li[data-checked]`
  const checkbox = (page: Page) => page.locator(`${task} > label input[type="checkbox"]`).first()
  const checked = (page: Page) => page.locator(`${task}[data-checked="true"] > label input:checked`).waitFor()
  await a.keyboard.press('Control+End')
  await a.keyboard.press('Enter')
  await button(a, '任务列表').click()
  await a.keyboard.insertText('完成报告')
  await a.keyboard.press('Enter')
  await a.keyboard.press('Tab')
  await a.keyboard.insertText('补充截图')
  await a.locator(`${nested} p`).waitFor()
  await button(a, '减少任务缩进').click()
  await a.locator(nested).waitFor({ state: 'detached' })
  await button(a, '缩进任务').click()
  for (const page of [a, b]) {
    await page.locator(`${nested} p`).filter({ hasText: '补充截图' }).waitFor()
    assert.equal(await page.locator(task).count(), 2)
    assert.equal(await checkbox(page).isChecked(), false)
  }
  const note = '任务说明'.repeat(128)
  await b.locator(`${task} p`).first().click()
  await b.keyboard.press('End')
  await b.keyboard.insertText(note)
  await a.locator(`${task} p`).filter({ hasText: note }).waitFor()
  await metric(b).filter({ hasText: / KB$/ }).waitFor()
  await checkbox(b).check()
  await Promise.all([checked(a), checked(b)])
  const bytes = await updateBytes(b)
  assert.ok(bytes < Buffer.byteLength(note))
  console.log(`通过：任务创建、层级调整和勾选同步；${Buffer.byteLength(note)} B 说明的任务勾选增量为 ${bytes} B`)

  await button(a, '回放').click()
  await a.locator(`${editor}[contenteditable="false"]`).waitFor()
  await checkReadOnlyToolbar(a)
  assert.ok(await checkbox(a).isDisabled())
  await button(a, '收起').click()
  await a.locator(`${editor}[contenteditable="true"]`).waitFor()
  assert.ok(await button(a, '任务列表').isEnabled())
  await checkbox(a).uncheck()
  await b.locator(`${task}[data-checked="false"] > label input`).nth(1).waitFor()
  await checkbox(a).check()
  await checked(b)
  console.log('通过：回放时仅可调整本机页面底色，任务只读，收起后恢复编辑及同步')

  const observer = new URL(a.url())
  observer.searchParams.set('observe', '1')
  await b.goto(observer.href)
  await ready(b)
  await b.locator('.editor-readonly-banner').waitFor()
  assert.equal(await b.locator(editor).getAttribute('contenteditable'), 'false')
  for (const name of ['插入表格', '设置链接', '任务列表']) assert.ok(await button(b, name).isDisabled())
  await checkReadOnlyToolbar(b)
  await checked(b)
  assert.ok(await checkbox(b).isDisabled())
  // 对禁用的原生控件发起点击，并在收到下一次远端编辑后核对两端状态。
  await checkbox(b).evaluate(el => (el as HTMLInputElement).click())
  assert.ok(await checkbox(b).isChecked())
  await a.locator(`${nested} p`).click()
  await a.keyboard.press('End')
  await a.keyboard.insertText('已完成')
  await b.locator(`${nested} p`).filter({ hasText: '已完成' }).waitFor()
  await a.keyboard.press('Enter')
  await a.keyboard.insertText('核对文案')
  const added = b.locator(nested).filter({ hasText: '核对文案' })
  await added.waitFor()
  assert.ok(await added.locator('input[type=checkbox]').isDisabled())
  for (const page of [a, b]) assert.ok(await checkbox(page).isChecked())
  console.log('通过：观察者只能调整本机页面底色，点击任务不写入，继续接收编辑者更新')
}

async function checkLayout(a: Page, b: Page): Promise<void> {
  await a.locator(editor).click()
  await button(a, '一级标题').click()
  await a.keyboard.insertText('课设联调计划')
  await a.keyboard.press('Enter')
  await a.keyboard.insertText('项目仓库')
  await a.keyboard.press('Shift+Home')
  await button(a, '设置链接').click()
  await a.getByLabel('链接地址').fill('https://github.com/luuton/coLANwrite')
  await button(a, '保存链接').click()
  await a.locator(`${editor}:focus`).waitFor()
  await a.keyboard.press('End')
  await a.keyboard.press('Enter')
  await a.keyboard.press('Enter')
  await button(a, '任务列表').click()
  await a.keyboard.insertText('整理演示提纲')
  await a.keyboard.press('Enter')
  await a.keyboard.insertText('准备双端演示')
  await a.keyboard.press('Enter')
  await a.keyboard.press('Tab')
  await a.keyboard.insertText('补充手机截图')
  await a.locator(`${editor} input[type=checkbox]`).first().check()
  await a.locator(`${editor} > p`).nth(1).click()
  await button(a, '插入表格').click()
  const cells = ['功能', '负责人', '演示内容', '表格', '甲', '合并拆分', '任务', '乙', '勾选同步']
  for (const [index, text] of cells.entries()) {
    await cell(a, Math.floor(index / 3), index % 3).click()
    await a.keyboard.insertText(text)
  }
  await cell(b, 2, 2).filter({ hasText: '勾选同步' }).waitFor()
  await b.reload()
  await ready(b)
  await b.locator(`${editor} a`).filter({ hasText: '项目仓库' }).waitFor()
  await b.locator(`${editor} input:checked`).waitFor()
  await cell(b, 2, 2).filter({ hasText: '勾选同步' }).waitFor()

  const dir = process.env['EDITOR_SCREENSHOT_DIR']
  if (dir) mkdirSync(dir, { recursive: true })
  for (const width of [1366, 390]) {
    await a.setViewportSize({ width, height: width === 390 ? 844 : 900 })
    const overflow = await a.evaluate(() => ['html', '.toolbar', '.editor-scroll'].flatMap(selector => {
      const el = document.querySelector(selector)!
      return el.scrollWidth > el.clientWidth ? [`${selector} ${el.scrollWidth} > ${el.clientWidth}`] : []
    }))
    const tasks = await a.locator(`${editor} li[data-checked]`).evaluateAll(items => items.map(item => {
      const box = item.querySelector('input')!.getBoundingClientRect()
      const text = item.querySelector('p')!.getBoundingClientRect()
      return { left: box.left, inline: box.top < text.bottom && box.bottom > text.top }
    }))
    assert.equal(tasks.length, 3)
    assert.ok(tasks.every(task => task.inline), '任务复选框应和正文在同一行')
    assert.ok(tasks[2]!.left > tasks[1]!.left, '子任务应向右缩进')
    if (dir) {
      // 保持 390px 的宽度，额外显示最后一行子任务。
      if (width === 390) await a.setViewportSize({ width, height: 960 })
      const suffix = width === 390 ? '-mobile' : ''
      await a.screenshot({ path: join(dir, `colanwrite-phase2-editor${suffix}.png`), fullPage: true })
    }
    assert.deepEqual(overflow, [], `${width}px 存在横向溢出 ${overflow.join('，')}`)
  }
  console.log('通过：表格、任务和链接共同恢复，桌面及 390px 页面和工具栏无横向溢出')
}

async function checkFollow(a: Page, b: Page): Promise<void> {
  for (const page of [a, b]) await page.setViewportSize({ width: 1366, height: 900 })
  await a.locator(editor).click()
  await a.keyboard.press('Control+End')
  for (let index = 1; index <= 30; index++) {
    await a.keyboard.press('Enter')
    await a.keyboard.insertText(`跟随测试段落 ${index}`)
  }
  await b.locator(`${editor} p`).filter({ hasText: '跟随测试段落 30' }).waitFor()
  await b.locator('.editor-scroll').evaluate(el => { el.scrollTop = 0 })

  const followButton = b.locator('.presence-panel .peer-follow-btn').filter({ hasText: '编辑甲' })
  await followButton.click()
  assert.equal(await followButton.getAttribute('aria-pressed'), 'true')
  await b.locator('.editor-follow-banner').filter({ hasText: '正在跟随 编辑甲 的视口' }).waitFor()

  const scrollTop = (page: Page) => page.locator('.editor-scroll').evaluate(el => el.scrollTop)
  await a.locator(`${editor} p`).last().click()
  await b.waitForFunction(() => (document.querySelector('.editor-scroll')?.scrollTop ?? 0) > 100)
  assert.ok(await scrollTop(b) > 100, '乙应跟随甲的远端光标滚到文档后部')

  await a.locator(`${editor} p`).first().click()
  await b.waitForFunction(() => (document.querySelector('.editor-scroll')?.scrollTop ?? 1) < 20)
  assert.ok(await scrollTop(b) < 20, '甲回到文档开头后乙的视口应跟随滚回')

  await b.keyboard.press('Escape')
  await b.locator('.editor-follow-banner').waitFor({ state: 'detached' })
  assert.equal(await b.locator('.presence-panel .peer-follow-btn[aria-pressed="true"]').count(), 0)
  console.log('通过：乙点击在线协作者开启跟随，甲移动光标时乙视口跟随，Esc 退出')
}

async function checkP2P(a: Page, b: Page): Promise<void> {
  for (const page of [a, b]) {
    await button(page, 'P2P 直连').click()
    await page.locator('.status-mode').filter({ hasText: 'P2P' }).waitFor()
  }
  await Promise.all([ready(a), ready(b)])
  await cell(a, 2, 2).click()
  await a.keyboard.press('End')
  await a.keyboard.insertText('已核对')
  await cell(b, 2, 2).filter({ hasText: '勾选同步已核对' }).waitFor()
  const subtask = `${editor} li[data-checked] li[data-checked]`
  await b.locator(`${subtask} input[type=checkbox]`).check()
  await a.locator(`${subtask}[data-checked="true"] input:checked`).waitFor()
  for (const page of [a, b]) await page.locator(`${editor} a`).filter({ hasText: '项目仓库' }).waitFor()
  console.log('通过：切换至 P2P 后链接保留，甲修改表格、乙勾选子任务，双向同步')
}

async function exercise(url: string): Promise<void> {
  const a = await launch(url, '编辑甲')
  const b = await launch(url, '编辑乙')
  async function newRoom(): Promise<void> {
    await button(a, '新建房间').click()
    await button(a, '创建房间').click()
    await ready(a)
    await b.goto(a.url())
    await ready(b)
  }
  await newRoom()
  await checkConcurrentTables(a, b)
  await a.goto(url)
  await newRoom()
  await checkTable(a, b)
  await checkLinks(a, b)
  await checkTasks(a, b)
  await a.goto(url)
  await newRoom()
  await checkLayout(a, b)
  await checkFollow(a, b)
  await checkP2P(a, b)
  assert.deepEqual(pageErrors, [], '页面出现未处理的异常')
}

let stack: Awaited<ReturnType<typeof startStack>> | undefined
try {
  const log = console.log
  try {
    console.log = () => {} // 不记录临时管理员令牌
    stack = await startStack({ port: 0, staticDir: DIST, certDir: join(dataDir, 'certs') })
  } finally { console.log = log }
  const address = stack.server.address()
  assert.ok(address && typeof address !== 'string')
  await exercise(`https://localhost:${address.port}/`)
} finally {
  await Promise.allSettled(browsers.map(b => b.close()))
  await stack?.close()
  rmSync(dataDir, { recursive: true, force: true })
}
