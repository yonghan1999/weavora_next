import { expect, type Page } from '@playwright/test'
import { test } from './clubServer'

async function open(page: Page) {
  await page.getByRole('button', { name: '好友', exact: true }).click()
  const panel = page.getByRole('dialog', { name: '好友', exact: true })
  await expect(panel).toBeVisible()
  return panel
}
async function status(page: Page, value: string) {
  const saved = page.waitForResponse(
    (r) => r.url().endsWith('/social/list') && r.request().postDataJSON()?.status === value && r.ok(),
  )
  await page.getByLabel('我的在线状态').selectOption(value)
  await saved
}

test('friends require consent and support status, temporary messages, invitations and blocking', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage({ locale: 'zh-CN', viewport: { width: 600, height: 480 } })
  await club.register(page, 'alice@example.test', '小月')
  await club.register(other, 'bob@example.test', '小鱼')
  const alice = await open(page)
  const bob = await open(other)
  const uid = await bob.locator('.friend-own code').innerText()
  await alice.getByRole('button', { name: '添加好友' }).click()
  await alice.getByLabel('输入好友的 UID').fill(uid)
  await alice.getByRole('button', { name: '查找', exact: true }).click()
  await expect(alice.getByText('小鱼', { exact: true })).toBeVisible()
  await alice.getByRole('button', { name: '发送申请' }).click()
  await expect(alice.getByText('发出的申请')).toBeVisible()
  await bob.getByTitle('刷新好友列表').click()
  await expect(bob.getByRole('button', { name: /好友申请/ }).locator('.friend-badge')).toHaveText('1')
  await bob.getByRole('button', { name: /好友申请/ }).click()
  await bob.getByRole('button', { name: '同意' }).click()
  await expect(bob.getByLabel('私信内容')).toBeVisible()
  await alice.getByRole('button', { name: '我的好友' }).click()
  await alice.getByTitle('刷新好友列表').click()
  const peer = alice.getByRole('button', { name: /小鱼/ })
  await expect(peer).toBeVisible()
  await status(other, 'invisible')
  await alice.getByTitle('刷新好友列表').click()
  await expect(peer).toContainText('离线')
  await peer.click()
  await expect(alice.getByLabel('私信内容')).toBeDisabled()
  await status(other, 'busy')
  await alice.getByTitle('刷新好友列表').click()
  await expect(peer).toContainText('忙碌')
  const text = '晚上一起玩 <3'
  await bob.getByLabel('私信内容').fill(text)
  await bob.getByTitle('发送私信').click()
  await expect(bob.getByRole('log').getByText(text)).toBeVisible()
  await alice.getByTitle('刷新好友列表').click()
  await expect(alice.getByRole('log').getByText(text)).toBeVisible()
  expect(await page.evaluate((text) => !JSON.stringify(localStorage).includes(text), text)).toBe(true)
  const invite = 'https://join.example.org/#room=' + 'b'.repeat(32)
  await alice.getByLabel('私信内容').fill(invite)
  await alice.getByLabel('私信内容').press('Enter')
  await expect(alice.getByRole('log').getByText(invite)).toBeVisible()
  await bob.getByTitle('刷新好友列表').click()
  await bob.getByRole('button', { name: '查看房间邀请' }).click()
  const join = other.getByRole('dialog', { name: '加入房间' })
  await expect(join.getByRole('textbox')).toHaveValue(invite)
  await join.press('Escape')
  await alice.getByTitle('好友选项').click()
  await alice.getByRole('button', { name: '加入黑名单' }).click()
  await alice.getByRole('button', { name: '确认拉黑' }).click()
  await expect(alice.getByText('还没有好友')).toBeVisible()
  await alice.getByRole('button', { name: '黑名单', exact: true }).click()
  await alice.getByRole('button', { name: '解除拉黑' }).click()
  await expect(alice.getByText('黑名单为空')).toBeVisible()
  const updated = await open(other)
  await updated.getByTitle('刷新好友列表').click()
  await expect(updated.getByText('还没有好友')).toBeVisible()
  await other.close()
})

test('friends validates UID locally and adapts to a narrow English window', async ({ club, page }) => {
  await club.register(page, 'kai@example.test', '小开')
  const panel = await open(page)
  const uid = await panel.locator('.friend-own code').innerText()
  await panel.getByRole('button', { name: '添加好友' }).click()
  await panel.getByLabel('输入好友的 UID').fill(uid)
  await panel.getByRole('button', { name: '查找', exact: true }).click()
  await expect(panel.getByRole('alert')).toHaveText('这是你自己的 UID。')
  await panel.getByLabel('输入好友的 UID').fill('123')
  await panel.getByRole('button', { name: '查找', exact: true }).click()
  await expect(panel.getByRole('alert')).toHaveText('请粘贴完整的 32 位 UID。')
  await panel.press('Escape')
  await page.setViewportSize({ width: 420, height: 480 })
  await page.evaluate(async () => {
    const path = '/src/i18n.ts'
    const { setLanguage } = await import(path)
    setLanguage('en')
  })
  await page.getByRole('button', { name: 'Friends', exact: true }).click()
  const english = page.getByRole('dialog', { name: 'Friends', exact: true })
  await english.getByRole('button', { name: 'Add friend' }).click()
  await expect(english.getByPlaceholder('Paste a 32-character UID')).toBeVisible()
  expect(await english.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
})

test('the saved room roster adds a namesake by account, opens the right chat and respects blocks', async ({
  club,
  page,
  browser,
}) => {
  test.setTimeout(85000)
  const other = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
  async function login(p: Page, email: string) {
    await club.register(p, email, '同名队友')
    const panel = await open(p)
    const id = await panel.locator('.friend-own code').innerText()
    await panel.press('Escape')
    return id
  }
  const [mine, theirs] = await Promise.all([
    login(page, 'one@example.test'),
    login(other, 'two@example.test'),
  ])
  expect(mine).not.toBe(theirs)
  await button(page, '创建房间').click()
  await page.getByLabel('房间名称').fill('同名小队')
  await button(page, '创建并进入').click()
  await expect(page.locator('.roomname h2')).toHaveText('同名小队')
  await button(page, '邀请队友').click()
  await button(page, '生成邀请链接').click()
  const code = page.getByLabel('房间邀请链接')
  await expect(code).toHaveValue(/^https:\/\/join\.example\.org\/#room=[0-9a-f]{32}$/)
  const link = await code.inputValue()
  await page.keyboard.press('Escape')
  await button(other, '加入房间').click()
  await other.getByLabel('房间号或邀请').fill(link)
  await button(other, '申请加入').click()
  await expect(other.getByText('已提交申请')).toBeVisible()
  await page.locator('.club-manage').click()
  await button(page, '同意').click()
  await expect(button(page, '同意')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await other.locator('.club-item>.grow').filter({ hasText: '同名小队' }).click()
  await expect(other.locator('.roomname h2')).toHaveText('同名小队', { timeout: 18000 })
  await expect(page.locator('.person')).toHaveCount(2)
  async function details(p: Page, self = false) {
    const mine = p.getByText('我', { exact: true })
    await p
      .locator('.person')
      .filter(self ? { has: mine } : { hasNot: mine })
      .locator('.avatar')
      .click()
    const modal = p.getByRole('dialog', { name: '成员信息' })
    await expect(modal).toBeVisible()
    return modal
  }
  const self = await details(page, true)
  await expect(self.locator('.member-friend')).toHaveCount(0)
  await self.press('Escape')
  const member = await details(page)
  await expect(member.locator('.member-friend small[title]')).toHaveAttribute('title', theirs)
  const request = page.waitForRequest('**/v1/social/request')
  await button(page, '加好友').click()
  expect((await request).postDataJSON()).toEqual({ userId: theirs })
  await expect(button(page, '等待对方同意')).toBeDisabled()
  await member.press('Escape')
  const host = await details(other)
  await expect(host.locator('.member-friend small[title]')).toHaveAttribute('title', mine)
  await expect(button(other, '同意申请')).toBeVisible()
  expect(await host.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await button(other, '同意申请').click()
  await button(other, '发私信').click()
  await expect(host).toHaveCount(0)
  const talk = other.getByRole('dialog', { name: '好友', exact: true })
  const text = '只发给同名队友'
  await talk.getByLabel('私信内容').fill(text)
  await talk.getByLabel('私信内容').press('Enter')
  await expect(talk.getByRole('log').getByText(text)).toBeVisible()
  await talk.press('Escape')
  await details(page)
  await button(page, '发私信').click()
  const chat = page.getByRole('dialog', { name: '好友', exact: true })
  await expect(chat.getByRole('log').getByText(text)).toBeVisible()
  await chat.getByTitle('好友选项').click()
  await expect(chat.locator('.friend-options code')).toHaveText(theirs)
  await button(page, '加入黑名单').click()
  await button(page, '确认拉黑').click()
  await expect(chat.getByText('还没有好友')).toBeVisible()
  await chat.press('Escape')
  await details(page)
  await expect(button(page, '已拉黑')).toBeDisabled()
  await expect(button(page, '发私信')).toHaveCount(0)
  await details(other)
  await button(other, '加好友').click()
  await expect(host.getByRole('alert')).toHaveText('暂时无法添加这位队友。')
  await expect(button(other, '发私信')).toHaveCount(0)
  await other.close()
})
