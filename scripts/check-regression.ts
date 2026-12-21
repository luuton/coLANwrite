/**
 * 回归冒烟（文档主链路 + 队友新增入口）。
 *
 * 运行前先构建前端：npm run build:client
 * 然后：npm run test:regression
 *
 * 脚本自起服务：随机端口 + 临时数据目录（不碰 packages/server/data），
 * 跑完自动关闭浏览器与服务并删除临时目录。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { DIST } from './startup-guard.ts'

const log = console.log
console.log = () => {} // 不把临时管理员令牌写进输出

const dataDir = mkdtempSync(join(tmpdir(), 'colanwrite-regression-'))
process.env['COLANWRITE_DATA_DIR'] = dataDir
const { startStack } = await import('../packages/server/src/stack.ts')

if (!existsSync(DIST)) {
  console.log = log
  console.error('缺少构建产物 dist：请先执行 npm run build:client')
  process.exit(1)
}

let stack: Awaited<ReturnType<typeof startStack>> | undefined
const browsers: Browser[] = []
const pageErrors: string[] = []

const editor = '.colanwrite-editor.ProseMirror'

function attachErrorHook(page: Page, label: string): void {
  page.on('pageerror', (error) => pageErrors.push(`[${label}] ${error.message}`))
}

async function newPage(name: string): Promise<Page> {
  const executablePath = process.env['BROWSER_PATH']
  const options = { args: ['--ignore-certificate-errors'] }
  const browser = await chromium.launch(executablePath ? { executablePath, ...options } : { channel: 'msedge', ...options })
  browsers.push(browser)
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 } })
  page.setDefaultTimeout(15000)
  attachErrorHook(page, name)
  return page
}

async function lobby(page: Page, url: string, name: string): Promise<void> {
  await page.goto(url)
  await page.getByLabel('我的显示名').fill(name)
}

const synced = (page: Page) => page.locator('.sync-chip.is-synced').waitFor({ timeout: 25000 })
const bodyText = (page: Page) => page.evaluate((sel: string) => document.querySelector(sel)?.textContent ?? '', editor)

async function createDocumentRoom(page: Page, url: string, name: string, templateText = '空白'): Promise<string> {
  await lobby(page, url, name)
  await page.getByRole('button', { name: '新建房间', exact: true }).click()
  await page.getByRole('dialog').waitFor()
  await page.locator('.template-card', { hasText: templateText }).click()
  await page.getByRole('button', { name: '创建房间', exact: true }).click()
  await synced(page)
  return page.locator('.room-code').innerText()
}

async function checkWorkbench(page: Page, room: string): Promise<void> {
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const query = page.getByLabel('搜索房间')
  const type = page.getByLabel('筛选房间类型')
  const rows = page.locator('.room-list .room-item')
  await rows.filter({ hasText: room }).waitFor()
  await query.fill(room.toLowerCase())
  assert.equal(await rows.count(), 1)
  await type.selectOption('sheet')
  await page.getByText('没有匹配的房间').waitFor()
  await type.selectOption('doc')
  await query.fill('回归甲')
  assert.ok(await rows.count() > 0)

  await page.setViewportSize({ width: 390, height: 844 })
  await button('打开导航').click()
  await button('我创建的').click()
  await page.getByText('还没有创建房间').waitFor()
  assert.equal(await query.inputValue(), '')
  assert.equal(await type.inputValue(), 'all')
  await button('打开导航').click()
  await button('工作台').click()
  await rows.filter({ hasText: room }).waitFor()
  await button('打开导航').click()
  await button('服务设置').click()
  await page.getByRole('dialog', { name: '服务地址' }).waitFor()
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: /^电子表格/ }).click()
  const dialog = page.getByRole('dialog', { name: '新建房间或应用' })
  const backdrop = await page.locator('.dialog-backdrop').evaluate(el => {
    const style = getComputedStyle(el)
    return { filter: style.backdropFilter, animation: style.animationName, color: style.backgroundColor }
  })
  assert.equal(backdrop.filter, 'none', '弹窗遮罩不应对整个工作区做实时模糊')
  assert.equal(backdrop.animation, 'none', '开窗动画应仅作用在弹窗本身')
  assert.notEqual(backdrop.color, 'rgba(0, 0, 0, 0)', '保留遮罩以区分弹窗与背景')
  const selected = dialog.getByRole('radio', { checked: true })
  assert.match(await selected.innerText(), /电子表格/)
  const secret = dialog.getByLabel('新房间口令')
  await secret.fill('1234567')
  await button('创建电子表格').click()
  await dialog.getByRole('alert').waitFor()
  assert.equal(await secret.inputValue(), '1234567')
  assert.equal(await secret.evaluate(input => input === document.activeElement), true)
  assert.match(await selected.innerText(), /电子表格/)
  await secret.fill('')
  await button('取消').click()
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '手机工作台不应横向溢出')
  await page.setViewportSize({ width: 1366, height: 900 })
  log('工作台搜索、类型筛选、移动导航、应用快捷入口及口令校验通过')
}

async function main(url: string): Promise<void> {
  const page = await newPage('回归甲')

  // ---------- 1. 新建选择器：模板 + 三种应用工具 ----------
  await lobby(page, url, '回归甲')
  await page.getByRole('button', { name: '新建房间', exact: true }).click()
  await page.getByRole('dialog').waitFor()
  const cards = (await page.locator('.template-card .template-name').allInnerTexts()).map((t) => t.trim())
  log('① 新建选择器选项:', JSON.stringify(cards))
  for (const name of ['空白', '会议纪要', '收集表', '选课系统', '电子表格']) {
    assert.ok(cards.includes(name), `新建选择器缺少「${name}」`)
  }
  await page.getByRole('button', { name: '取消', exact: true }).click()

  // ---------- 2. 空白文档：编辑 + 字数 ----------
  const room = await createDocumentRoom(page, url, '回归甲')
  log('② 空白房间:', room)
  await page.locator(editor).click()
  await page.keyboard.insertText('回归测试 hello world')
  await page.waitForTimeout(500)
  const countText = (await page.locator('.editor-count').innerText()).trim()
  log('   字数:', countText)
  assert.match(countText, /^\d+ 字$/)
  assert.notEqual(countText, '0 字')

  // ---------- 3. 斜杠命令：/ 弹出菜单 → 标题 2 ----------
  await page.keyboard.press('Enter')
  await page.keyboard.type('/')
  await page.locator('.slash-menu').waitFor()
  const optionCount = await page.locator('.slash-menu-item').count()
  log('③ 斜杠菜单项数:', optionCount)
  assert.ok(optionCount >= 8, '斜杠菜单应至少列出常用块')
  await page.locator('.slash-menu-item', { hasText: '标题 2' }).click()
  await page.keyboard.insertText('回归章节')
  await page.waitForTimeout(400)
  const slashInfo = await page.evaluate((sel) => ({
    h2: Array.from(document.querySelectorAll(sel + ' h2')).map((n) => n.textContent),
    outline: Array.from(document.querySelectorAll('.outline-panel .outline-text')).map((n) => n.textContent),
  }), editor)
  log('   斜杠插入结果:', JSON.stringify(slashInfo))
  assert.ok(slashInfo.h2.includes('回归章节'), '应生成 H2')
  assert.ok(slashInfo.outline.includes('回归章节'), '大纲应同步收录')

  // ---------- 4. 查找替换 ----------
  await page.keyboard.press('Enter')
  await page.keyboard.insertText('findme findme 查找替换')
  await page.waitForTimeout(300)
  await page.keyboard.press('Control+f')
  await page.locator('.find-bar').waitFor()
  await page.getByLabel('查找内容').fill('findme')
  await page.waitForTimeout(250)
  const findCount = (await page.locator('.find-count').innerText()).trim()
  log('④ 查找 findme:', findCount)
  assert.equal(findCount, '1 / 2')
  await page.getByLabel('查找内容').press('Escape')
  assert.equal(await page.locator('.find-bar').count(), 0)

  // ---------- 5. 导入 Markdown（插入到光标处，替换选区/光标位置） ----------
  const md = '## 导入标题\n\n导入正文 **加粗**\n\n- [x] 已完成项'
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: /导入 Markdown/ }).click(),
  ])
  await chooser.setFiles({ name: 'regression.md', mimeType: 'text/markdown', buffer: Buffer.from(md, 'utf8') })
  await page.locator('.export-note').waitFor({ timeout: 10000 })
  await page.waitForTimeout(400)
  const imported = await page.evaluate((sel) => {
    const root = document.querySelector(sel) as HTMLElement
    return {
      h2: Array.from(root.querySelectorAll('h2')).map((n) => n.textContent),
      task: Array.from(root.querySelectorAll('ul[data-type="taskList"] li')).map((n) => n.getAttribute('data-checked')),
      note: (document.querySelector('.export-note')?.textContent ?? '').trim(),
      panelTitle: (document.querySelector('.export-panel h2')?.textContent ?? '').trim(),
    }
  }, editor)
  log('⑤ 导入结果:', JSON.stringify({ h2: imported.h2, task: imported.task, panel: imported.panelTitle }))
  assert.equal(imported.panelTitle, '导入 / 导出')
  assert.ok(imported.h2.includes('导入标题'))
  assert.deepEqual(imported.task, ['true'])
  assert.match(imported.note, /已导入/)

  // ---------- 6. 历史回放 + 收起 ----------
  await page.getByRole('button', { name: '回放', exact: true }).click()
  await page.locator('.history-slider').waitFor()
  log('⑥ 历史回放已打开')
  await page.getByRole('button', { name: '收起', exact: true }).click()
  await page.waitForTimeout(200)

  // ---------- 7. 模板房间：会议纪要 + 第二端加入 + 跟随视角 ----------
  await createDocumentRoom(page, url, '回归甲', '会议纪要')
  const templateText = await bodyText(page)
  assert.match(templateText, /会议纪要/)
  assert.ok((await page.locator(`${editor} ul[data-type="taskList"] li`).count()) >= 3, '模板应有任务项')
  log('⑦ 会议纪要模板 OK')

  const peer = await newPage('回归乙')
  await lobby(peer, url, '回归乙')
  const roomCode = await page.locator('.room-code').innerText()
  await checkWorkbench(peer, roomCode)
  await peer.getByLabel('房间短码').fill(roomCode)
  await peer.getByRole('button', { name: '加入', exact: true }).click()
  await synced(peer)
  await page.waitForTimeout(600)
  // 跟随按钮出现在在线列表里，点击后显示「跟随中」
  const followBtn = page.locator('.peer-follow-btn').first()
  await followBtn.waitFor()
  await followBtn.click()
  await page.locator('.follow-chip').waitFor({ timeout: 5000 })
  log('⑧ 跟随视角：点击后出现「跟随中」')

  // ---------- 8. WebDAV 云备份面板存在 ----------
  assert.ok(await page.locator('.backup-panel').count() > 0, '应有云备份面板')
  assert.ok((await page.locator('.backup-panel').innerText()).includes('云备份'))
  log('⑨ 云备份面板存在')

  // ---------- 9. 收集表：新建流程打开配置页并创建 ----------
  await lobby(page, url, '回归甲')
  await page.getByRole('button', { name: '新建房间', exact: true }).click()
  await page.getByRole('dialog').waitFor()
  await page.locator('.template-card', { hasText: '收集表' }).click()
  await page.getByRole('button', { name: '下一步：配置收集表', exact: true }).click()
  await page.locator('.collect-builder').waitFor()
  assert.equal(new URL(page.url()).pathname, '/collect/new', '新建收集表应位于 /collect/new')
  assert.ok((await page.locator('.collect-builder').innerText()).includes('新建收集表'))
  await page.getByPlaceholder('例如：周五社团活动报名').fill('回归收集表')
  const colInputs = page.getByLabel(/^第 \d+ 列标题$/)
  const colCount = await colInputs.count()
  for (let i = 0; i < colCount; i += 1) await colInputs.nth(i).fill(`列${i + 1}`)
  await page.getByRole('button', { name: '创建收集表', exact: true }).click()
  await page.locator('.collect-workspace').waitFor({ timeout: 20000 })
  await page.waitForURL(/\/collect\?form=/, { timeout: 10000 })
  assert.equal(new URL(page.url()).pathname, '/collect')
  assert.equal(new URL(page.url()).searchParams.get('new'), null)
  assert.equal(new URL(page.url()).searchParams.get('title'), null)
  await page.getByRole('button', { name: '← 收集表列表' }).click()
  await page.waitForURL((current) => new URL(current).pathname === '/collect' && !new URL(current).searchParams.has('form'), { timeout: 10000 })
  await page.locator('.collect-landing').waitFor()
  log(`⑩ 收集表创建成功（默认 ${colCount} 列）`)

  // ---------- 10b. 大厅房间列表：显示本机创建的收集表，点击直达管理页 ----------
  await lobby(page, url, '回归甲')
  const collectRow = page.locator('.room-list .room-item', { hasText: '回归收集表' })
  await collectRow.waitFor({ timeout: 10000 })
  const collectRowText = await collectRow.innerText()
  assert.match(collectRowText, /收集表/)
  await collectRow.click()
  await page.waitForURL(/\/collect\?form=/, { timeout: 10000 })
  await page.locator('.collect-workspace').waitFor({ timeout: 20000 })
  log('⑩b 大厅房间列表显示收集表，点击直达管理页')

  // ---------- 10c. 大厅房间列表：删除收集表（二次确认） ----------
  await lobby(page, url, '回归甲')
  const collectToDelete = page.locator('.room-row', { hasText: '回归收集表' })
  await collectToDelete.waitFor({ timeout: 10000 })
  await collectToDelete.getByRole('button', { name: /删除收集表/ }).click()
  await page.getByRole('dialog').waitFor()
  await page.getByRole('dialog').getByRole('button', { name: '删除收集表', exact: true }).click()
  await page.getByRole('dialog').waitFor({ state: 'detached' })
  await collectToDelete.waitFor({ state: 'detached', timeout: 5000 })
  log('⑩c 大厅房间列表可删除收集表')

  // ---------- 10. 选课系统：新建后进入独立管理后台 ----------
  await lobby(page, url, '回归甲')
  await page.getByRole('button', { name: '新建房间', exact: true }).click()
  await page.getByRole('dialog').waitFor()
  await page.locator('.template-card', { hasText: '选课系统' }).click()
  await page.getByRole('button', { name: '创建选课系统', exact: true }).click()
  await page.waitForURL(/\/enroll\/admin\?system=/, { timeout: 20000 })
  await page.locator('.enroll-admin-page').waitFor()
  assert.match(await page.locator('.enroll-admin-page').innerText(), /管理后台/)
  const enrollSystemId = new URL(page.url()).searchParams.get('system')!
  log('⑪ 选课系统管理后台打开成功')

  // ---------- 11b. 学生选课/退课 → 管理后台自动同步名单（不点刷新） ----------
  await page.getByRole('tab', { name: '添加课程', exact: true }).click()
  await page.locator('#admin-new-course-id').fill('cs101')
  await page.locator('#admin-new-course-title').fill('分布式系统')
  await page.locator('#admin-new-course-capacity').fill('5')
  await page.getByRole('button', { name: '添加课程', exact: true }).click()
  await page.getByRole('tab', { name: '课程与名单', exact: true }).click()
  await page.locator('.enroll-card', { hasText: '分布式系统' }).waitFor()
  await page.getByRole('tab', { name: '选课时间', exact: true }).click()
  await page.getByRole('button', { name: '手动开始选课', exact: true }).click()
  await page.getByRole('dialog').waitFor()
  await page.getByRole('dialog').getByRole('button', { name: '开始选课', exact: true }).click()
  await page.getByRole('dialog').waitFor({ state: 'detached' })
  await page.getByRole('tab', { name: '课程与名单', exact: true }).click()

  const student = await newPage('回归学生')
  await student.goto(`${url}enroll?system=${enrollSystemId}`)
  await student.locator('#enroll-student-id').waitFor()
  await student.locator('#enroll-student-id').fill('2026001')
  await student.getByRole('button', { name: '验证身份', exact: true }).click()
  await student.locator('.enroll-identity-status').waitFor()
  await student.locator('.enroll-card', { hasText: '分布式系统' })
    .getByRole('button', { name: '选课', exact: true }).click()
  await page.locator('.enroll-roster-list li', { hasText: '2026001' }).waitFor({ timeout: 6000 })
  await student.getByRole('button', { name: '退课', exact: true }).click()
  await student.getByRole('dialog').waitFor()
  await student.getByRole('dialog').getByRole('button', { name: '退课', exact: true }).click()
  await student.getByRole('dialog').waitFor({ state: 'detached' })
  await page.locator('.enroll-roster-empty').waitFor({ timeout: 6000 })
  await student.close()
  log('⑪b 学生选课/退课 → 管理后台自动同步名单')

  // ---------- 11. /admin 管理页可打开 ----------
  await page.goto(new URL('admin', url).href)
  await page.locator('.admin-header').waitFor()
  assert.match(await page.locator('body').innerText(), /管理后台/)
  log('⑫ /admin 页面可打开')

  // ---------- 12. 全局：无未处理页面异常 ----------
  assert.deepEqual(pageErrors, [], `页面出现未处理异常：\n${pageErrors.join('\n')}`)
  await peer.close()
}

try {
  stack = await startStack({ port: 0, staticDir: DIST, certDir: join(dataDir, 'certs') })
  const address = stack.server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `https://localhost:${address.port}/`
  console.log = log
  console.log(`回归冒烟开始：${url}`)
  await main(url)
  console.log('\n回归冒烟全部通过')
} finally {
  console.log = log
  await Promise.allSettled(browsers.map((browser) => browser.close()))
  await stack?.close()
  rmSync(dataDir, { recursive: true, force: true })
}
