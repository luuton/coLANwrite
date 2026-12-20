/** 一个创建者和三位学生分别使用独立浏览器上下文。 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, type Browser, type Page } from 'playwright-core'
import { buildXlsx } from '@colanwrite/shared/xlsx'
import { DIST } from './startup-guard.ts'

const dir = mkdtempSync(join(tmpdir(), 'colanwrite-queue-'))
process.env['COLANWRITE_DATA_DIR'] = dir
process.env['COLANWRITE_ENROLL_ALLOW_PLACEHOLDER'] = '1'
const { startStack } = await import('../packages/server/src/stack.ts')
let stack: Awaited<ReturnType<typeof startStack>> | undefined
let browser: Browser | undefined
const errors: string[] = []
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const confirm = (page: Page, name: string) => page.getByRole('dialog').getByRole('button', { name, exact: true }).click()

try {
  const log = console.log
  try {
    console.log = () => {}
    stack = await startStack({ port: 0, staticDir: DIST, tls: false, signaling: false })
  } finally { console.log = log }
  const address = stack.server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const executablePath = process.env['BROWSER_PATH']
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'msedge' })
  const open = async (path: string, mobile = false) => {
    const page = await browser!.newPage(mobile ? { viewport: { width: 390, height: 844 } } : {})
    page.setDefaultTimeout(10000)
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(base + path)
    return page
  }
  const admin = await open('/')
  await admin.getByLabel('我的显示名').fill('测试老师')
  await button(admin, '新建房间').click()
  await admin.locator('.template-card', { hasText: '选课系统' }).click()
  await button(admin, '创建选课系统').click()
  await admin.waitForURL(/\/enroll\/admin\?system=/)
  const id = new URL(admin.url()).searchParams.get('system')!
  const ids = ['00101', '00102', '00103']
  const bytes = buildXlsx([{ name: '班级', rows: [['姓名', '学号'], ...ids.map((s, i) => ['示例' + i, s])] }])
  await admin.getByRole('tab', { name: '身份校验', exact: true }).click()
  await admin.getByLabel('导入班级名单').setInputFiles({
    name: '示例班级.xlsx', buffer: Buffer.from(bytes), mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
  const preview = admin.locator('.enroll-roster-import')
  await preview.locator('.field-error, .enroll-roster-preview').waitFor()
  assert.equal(await preview.locator('.field-error').count(), 0, await preview.innerText())
  await button(admin, '填入允许名单').click()
  assert.equal(await admin.locator('#admin-student-id-allowlist').inputValue(), ids.join('\n'))
  await button(admin, '保存校验规则').click()
  await admin.getByText(/已保存学生标识校验规则与允许名单/).waitFor()
  await admin.getByRole('tab', { name: '添加课程', exact: true }).click()
  await admin.locator('#admin-new-course-id').waitFor()
  await admin.locator('#admin-new-course-id').fill('test')
  await admin.locator('#admin-new-course-title').fill('候补测试')
  await admin.locator('#admin-new-course-capacity').fill('1')
  await button(admin, '添加课程').click()
  await admin.getByRole('tab', { name: '课程与名单', exact: true }).click()
  await admin.locator('.enroll-admin-course').waitFor()
  await admin.getByRole('tab', { name: '选课时间', exact: true }).click()
  await button(admin, '手动开始选课').click()
  await confirm(admin, '开始选课')
  await button(admin, '关闭选课').waitFor()
  await admin.getByRole('tab', { name: '课程与名单', exact: true }).click()

  const url = '/enroll?system=' + id
  const [a, b, c] = await Promise.all([open(url), open(url, true), open(url)])
  async function identify(page: Page, studentId: string) {
    await page.locator('#enroll-student-id').fill(studentId)
    await button(page, '验证身份').click()
  }
  await identify(a, '99999')
  await a.getByRole('alert').filter({ hasText: '允许名单' }).waitFor()
  for (const [i, page] of [a, b, c].entries()) {
    await identify(page, ids[i]!)
    await page.locator('.enroll-identity-status').waitFor()
  }
  await button(a, '选课').click()
  await button(b, '加入候补').click()
  await b.getByText('候补第 1 位').waitFor()
  await button(c, '加入候补').click()
  await c.getByText('候补第 2 位').waitFor()
  assert.ok(!(await b.locator('body').innerText()).includes(ids[2]!))
  await admin.locator('.enroll-waitlist li').nth(1).waitFor()
  assert.deepEqual(await admin.locator('.enroll-waitlist .enroll-student').allTextContents(), ids.slice(1))
  await button(b, '退出候补').click()
  await confirm(b, '退出候补')
  await c.getByText('候补第 1 位').waitFor()
  await button(b, '加入候补').click()
  await b.getByText('候补第 2 位').waitFor()
  await button(admin, '移除候补 00102').click()
  await confirm(admin, '确认移除')
  await b.getByText(/候补申请已移除/).waitFor()
  // 把再次加入后的首个个人快照延迟到退课、扩容两次递补完成后才送达。
  let release!: () => void
  let captured!: () => void
  const resume = new Promise<void>(resolve => { release = resolve })
  const delayed = new Promise<void>(resolve => { captured = resolve })
  await b.route('**/api/enroll/systems/*/public', async route => {
    const response = await route.fetch()
    captured()
    await resume
    await route.fulfill({ response })
  }, { times: 1 })
  await button(b, '加入候补').click()
  await b.getByText('候补第 2 位').waitFor()
  await Promise.race([delayed, b.waitForTimeout(5000).then(() => { throw new Error('未捕获个人快照') })])
  await button(a, '退课').click()
  await confirm(a, '退课')
  await c.getByText(/候补成功/).waitFor()
  await button(c, '退课').waitFor()
  await button(admin, '编辑标题/容量').click()
  await admin.locator('#admin-edit-capacity-test').fill('2')
  await button(admin, '保存修改').click()
  await b.locator('[role="progressbar"][aria-valuemax="2"]').waitFor()
  release()
  await b.getByText(/候补成功/).waitFor()
  await button(b, '退课').waitFor()
  await admin.locator('.enroll-waitlist').waitFor({ state: 'detached' })
  assert.deepEqual(await admin.locator('.enroll-roster-list .enroll-student').allTextContents(), [ids[2], ids[1]])
  await b.reload()
  await button(b, '退课').waitFor()
  await button(b, '切换身份').click()
  await b.locator('#enroll-student-id').waitFor()
  assert.equal(await b.locator('.enroll-enrolled-badge').count(), 0)
  assert.deepEqual(errors, [])
  console.log('通过 Excel 名单、资格校验、候补排名、主动退出、教师移除、退课与扩容递补、刷新及身份切换。')
} finally {
  await browser?.close()
  await stack?.close()
  rmSync(dir, { recursive: true, force: true })
}
