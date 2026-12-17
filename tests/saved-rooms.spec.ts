import { expect, type Page } from '@playwright/test'
import { test } from './clubServer'

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true })
}
async function create(page: Page, name: string) {
  await button(page, '创建房间').click()
  await page.getByLabel('房间名称').fill(name)
  await expect(page.getByLabel('人数上限')).toHaveValue('12')
  await button(page, '创建并进入').click()
  await expect(page.locator('.roomname h2')).toHaveText(name)
  await expect(page.getByTitle('打开麦克风')).toBeVisible()
}
async function invite(page: Page) {
  await button(page, '邀请队友').click()
  await button(page, '生成邀请链接').click()
  const link = page.getByLabel('房间邀请链接')
  await expect(link).toHaveValue(/^https:\/\/join\.example\.org\/#room=[0-9a-f]{32}$/)
  const text = await link.inputValue()
  await page.keyboard.press('Escape')
  return text
}
async function leave(page: Page) {
  await button(page, '离开房间').click()
  await expect(page.getByRole('dialog')).toContainText('房间和成员都会保留')
  await button(page, '确认离开').click()
  await expect(button(page, '创建房间')).toBeVisible()
}
async function enter(page: Page, name: string) {
  await page.locator('.club-item>.grow').filter({ hasText: name }).click()
  await expect(page.locator('.roomname h2')).toHaveText(name, { timeout: 18000 })
}
async function request(page: Page, link: string) {
  await button(page, '加入房间').click()
  await page.getByLabel('房间号或邀请').fill(link)
  await button(page, '申请加入').click()
  await expect(page.getByText('已提交申请')).toBeVisible()
}
async function approve(page: Page) {
  await page.locator('.club-manage').click()
  await button(page, '同意').click()
  await expect(button(page, '同意')).toHaveCount(0)
  await page.keyboard.press('Escape')
}

test('saved rooms persist after logout, reload and explicit exit. Dissolve requires two actions', async ({
  page,
  club,
}) => {
  await club.register(page, 'keeper@example.test', '青鸟', true)
  await create(page, '夜行小队')
  await leave(page)
  await page.reload()
  await expect(page.locator('.club-item')).toContainText('夜行小队')
  await enter(page, '夜行小队')
  await leave(page)
  await page.getByTitle('管理 夜行小队').click()
  await button(page, '房间设置').click()
  await button(page, '解散房间').click()
  await button(page, '取消').click()
  await expect(button(page, '解散房间')).toBeVisible()
  await button(page, '解散房间').click()
  await button(page, '确认 · 解散房间').click()
  await expect(page.locator('.club-empty')).toBeVisible()
  await page.locator('.club-profile').click()
  await button(page, '退出登录').click()
  await page.reload()
  await expect(button(page, '登录')).toBeVisible()
})

test('the host can approve, mute, promote and leave while peers retain their role and can return', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(95000)
  const other = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
  await Promise.all([
    club.register(page, 'alice@example.test', '凌霄'),
    club.register(other, 'bob@example.test', '如风'),
  ])
  await create(page, '双排')
  await request(other, await invite(page))
  await approve(page)
  await enter(other, '双排')
  await expect(page.locator('.person')).toHaveCount(2)
  await expect(button(other, '邀请队友')).toHaveCount(0)
  await other.locator('.composer textarea').fill('能听到吗')
  await other.locator('.composer textarea').press('Enter')
  await expect(page.getByText('能听到吗', { exact: true })).toBeVisible()
  await page.locator('.club-manage').click()
  await page.getByTitle('管理 如风').click()
  await button(page, '禁言').click()
  await expect(other.locator('.myprofile')).toContainText('已禁言')
  await page.getByTitle('管理 如风').click()
  await button(page, '解除禁言').click()
  await expect(other.locator('.myprofile')).not.toContainText('已禁言', { timeout: 16000 })
  await page.getByTitle('管理 如风').click()
  await button(page, '任命管理员').click()
  await expect(other.locator('.club-manage')).toContainText('管理房间', { timeout: 16000 })
  await page.keyboard.press('Escape')
  await leave(page)
  await expect(other.locator('.roomname h2')).toHaveText('双排', { timeout: 20000 })
  await expect(other.getByLabel('房主')).toHaveCount(0, { timeout: 17000 })
  await other.locator('.club-manage').click()
  await button(other, '房间设置').click()
  await expect(button(other, '解散房间')).toHaveCount(0)
  await expect(button(other, '退出成员列表')).toBeVisible()
  await other.keyboard.press('Escape')
  await leave(other)
  await enter(other, '双排')
  await expect(button(other, '邀请队友')).toBeVisible()
  await enter(page, '双排')
  await expect(other.locator('.person')).toHaveCount(2)
  await expect(other.getByLabel('房主')).toHaveCount(1)
  await other.close()
})

test('a submitted invitation stays fixed until completion and dismissal cancels automatic entry', async ({
  club,
  page,
}) => {
  await club.register(page, 'queue@example.test', '准备中')
  await create(page, '晚班')
  const text = await invite(page)
  await leave(page)
  await button(page, '加入房间').click()
  const input = page.getByLabel('房间号或邀请')
  await input.fill(text)
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/v1/rooms/join', async (r) => {
    await gate
    await r.fallback()
  })
  const sent = page.waitForRequest('**/v1/rooms/join')
  const result = page.waitForResponse('**/v1/rooms/join')
  let claims = 0
  page.on('request', (req) => {
    if (req.url().endsWith('/v1/rooms/claim')) claims++
  })
  await button(page, '申请加入').click()
  await sent
  await expect(input).toBeDisabled()
  await expect(button(page, '申请加入')).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.locator('.club-profile').click()
  release()
  await result
  await expect(button(page, '退出登录')).toBeVisible()
  expect(claims).toBe(0)
})

test('a sent request survives reload and withdrawal never removes a newly approved membership', async ({
  page,
  club,
  browser,
}) => {
  test.setTimeout(80000)
  const guest = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
  await Promise.all([
    club.register(page, 'willow@example.test', '柳树'),
    club.register(guest, 'winter@example.test', '初雪', true),
  ])
  const name = '青空小队'.repeat(10)
  await create(page, name)
  const link = await invite(page)
  await request(guest, link)
  await button(guest, '回到大厅').click()
  const pending = guest.locator('.club-request')
  await expect(pending).toContainText(name)
  await guest.reload()
  await expect(pending).toBeVisible()
  await button(guest, '撤回申请').click()
  await expect(button(guest, '确认撤回')).toBeInViewport()
  expect(await pending.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true)
  await button(guest, '取消').click()
  await expect(pending).toBeVisible()
  await button(guest, '撤回申请').click()
  await button(guest, '确认撤回').click()
  await expect(pending).toHaveCount(0)
  await expect(guest.locator('.club-empty')).toBeVisible()
  await page.locator('.club-manage').click()
  await expect(page.locator('.club-person')).toHaveCount(1)
  await expect(button(page, '同意')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await request(guest, link)
  await button(guest, '回到大厅').click()
  await button(guest, '撤回申请').click()
  let resume!: () => void
  const paused = new Promise<void>((done) => {
    resume = done
  })
  await guest.route('**/v1/rooms/withdraw', async (route) => {
    await paused
    await route.fallback()
  })
  const submitted = guest.waitForRequest('**/v1/rooms/withdraw')
  await button(guest, '确认撤回').click()
  await submitted
  try {
    await approve(page)
  } finally {
    resume()
  }
  await expect(pending).toHaveCount(0)
  await expect(guest.locator('.club-item')).toContainText(name)
  await expect(guest.locator('.roomname')).toHaveCount(0)
  await enter(guest, name)
  await expect(page.locator('.person')).toHaveCount(2)
  await guest.close()
})

test('a declined application ends the waiting dialog without starting peer connections', async ({
  page,
  club,
  browser,
}) => {
  const other = await browser.newPage({ locale: 'zh-CN' })
  await Promise.all([
    club.register(page, 'dawn@example.test', '晨'),
    club.register(other, 'dusk@example.test', '暮'),
  ])
  await create(page, '周末')
  await request(other, await invite(page))
  await page.locator('.club-manage').click()
  await button(page, '拒绝').click()
  await expect(other.getByRole('dialog')).toHaveCount(0, { timeout: 12000 })
  await expect(other.locator('.club-empty')).toBeVisible()
  await expect(other.locator('.club-item, .roomname, .club-request')).toHaveCount(0)
  await other.close()
})
