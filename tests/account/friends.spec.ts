import { connectVoice } from '../fixtures/squadFixture'
import { expect, type Page } from '@playwright/test'
import { test } from '../fixtures/clubServer'
import { audit } from '../fixtures/uiAudit'

async function open(page: Page) {
  await page.getByRole('button', { name: /^好友(?: \d+(?: 在线)?)?$/ }).click()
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

async function becomeFriends(page: Page, other: Page) {
  const alice = await open(page)
  const bob = await open(other)
  const playerId = await bob.locator('.friend-own code').innerText()
  expect(playerId).toMatch(/^[1-9][0-9]{7}$/)
  await alice.getByRole('button', { name: '添加好友' }).click()
  await alice.getByLabel('输入好友的 ID').fill(playerId)
  const search = page.waitForRequest('**/v1/social/search')
  await alice.getByRole('button', { name: '查找', exact: true }).click()
  expect((await search).postDataJSON()).toEqual({ userId: playerId })
  await expect(alice.getByText('小鱼', { exact: true })).toBeVisible()
  const request = page.waitForRequest('**/v1/social/request')
  await alice.getByRole('button', { name: '发送申请' }).click()
  expect((await request).postDataJSON()).toEqual({ userId: playerId })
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
  return { alice, bob, peer }
}

test('friends require consent and support status, temporary messages, invitations and blocking', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage({ locale: 'zh-CN', viewport: { width: 600, height: 480 } })
  await club.register(page, 'alice@example.test', '小月')
  await club.register(other, 'bob@example.test', '小鱼')
  const { alice, bob, peer } = await becomeFriends(page, other)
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
  await bob.getByTitle('表情', { exact: true }).click()
  await bob.getByRole('button', { name: '🎮' }).click()
  await bob
    .locator('.chatComposer input[type=file]:not([accept])')
    .setInputFiles({ name: 'game.txt', mimeType: 'text/plain', buffer: Buffer.from('sample') })
  await expect(bob.locator('.mediaPending')).toContainText('game.txt')
  await bob.getByTitle('发送私信').click()
  await expect(bob.getByTitle('下载文件')).toBeVisible()
  await alice.getByTitle('刷新好友列表').click()
  await expect(alice.getByRole('log')).toContainText('🎮')
  const downloaded = page.waitForEvent('download')
  await alice.getByTitle('下载文件').click()
  expect((await downloaded).suggestedFilename()).toBe('game.txt')
  const invite = 'https://join.example.org/#room=' + 'b'.repeat(32)
  await alice.getByLabel('私信内容').fill(invite)
  await alice.getByLabel('私信内容').press('Enter')
  await expect(alice.getByRole('log').getByText('房间邀请', { exact: true })).toBeVisible()
  await expect(alice.getByRole('log')).not.toContainText('join.example.org')
  await bob.getByTitle('刷新好友列表').click()
  await bob.getByRole('button', { name: '查看房间邀请' }).click()
  const join = other.getByRole('dialog', { name: '加入小队' })
  await expect(join.getByRole('textbox')).toHaveValue('WVR.' + Buffer.from(invite).toString('base64url'))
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

test('recent chat shortcuts track new messages without deleting unread history on dismissal', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
  await page.setViewportSize({ width: 760, height: 520 })
  await Promise.all([
    club.register(page, 'alice@example.test', '小月'),
    club.register(other, 'bob@example.test', '小鱼'),
  ])
  const { alice, bob, peer } = await becomeFriends(page, other)
  const recent = page.locator('.sqRail .recent-chat')
  const openChat = recent.getByRole('button', { name: /^与 小鱼 · ID [1-9][0-9]{7} 私聊/ })
  async function hide() {
    await openChat.hover()
    await recent.getByRole('button', { name: /^关闭 小鱼/ }).click()
    await expect(recent).toHaveCount(0)
  }
  async function send(text: string) {
    await bob.getByLabel('私信内容').fill(text)
    await bob.getByLabel('私信内容').press('Enter')
    await expect(bob.getByRole('log').getByText(text)).toBeVisible()
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
  }
  await peer.click()
  await alice.getByLabel('私信内容').fill('未发出的草稿')
  await alice.press('Escape')
  await expect(openChat).toBeVisible()
  await expect(page.locator('.sqRail > button').first()).toHaveAttribute('title', '小队首页')
  await expect(page.locator('.sqRail > button:first-child + .recent-chats')).toBeVisible()
  await hide()
  await send('今晚玩什么？')
  await expect(recent.locator('.friend-badge')).toHaveText('1')
  await hide()
  await expect(page.getByRole('button', { name: '好友 1', exact: true })).toBeVisible()
  await send('我上线了')
  await expect(recent.locator('.friend-badge')).toHaveText('2')
  await openChat.click()
  await expect(alice.locator('.friend-head b')).toHaveText('小鱼')
  await expect(alice.getByRole('log')).toContainText('今晚玩什么？')
  await expect(alice.getByRole('log')).toContainText('我上线了')
  await expect(alice.getByLabel('私信内容')).toHaveValue('未发出的草稿')
  await alice.press('Escape')
  await expect(openChat).toBeVisible()
  await expect(recent.locator('.friend-badge')).toHaveCount(0)
  await openChat.click()
  await alice.getByTitle('好友选项').click()
  await alice.getByRole('button', { name: '删除好友', exact: true }).click()
  await alice.getByRole('button', { name: '确认删除' }).click()
  await expect(alice.getByText('还没有好友')).toBeVisible()
  await alice.press('Escape')
  await expect(recent).toHaveCount(0)
  await other.close()
})

test('private chat images retry without duplicate delivery and only load on demand', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage({ locale: 'zh-CN', viewport: { width: 600, height: 480 } })
  await Promise.all([
    club.register(page, 'alice@example.test', '小月'),
    club.register(other, 'bob@example.test', '小鱼'),
  ])
  const { alice, bob, peer } = await becomeFriends(page, other)
  await peer.click()
  const jpeg = await other.evaluate(() => {
    const image = document.createElement('canvas')
    image.width = 880
    image.height = 480
    const ctx = image.getContext('2d')!
    const gradient = ctx.createLinearGradient(0, 0, 880, 480)
    gradient.addColorStop(0, '#253065')
    gradient.addColorStop(1, '#7e49b0')
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, 880, 480)
    ctx.fillStyle = 'white'
    ctx.font = 'bold 72px sans-serif'
    ctx.fillText('READY!', 300, 260)
    const orig = window.fetch.bind(window)
    let lost = false
    window.fetch = async (...args) => {
      const res = await orig(...args)
      if (res.ok && res.url.endsWith('/v1/social/send') && !lost) {
        lost = true
        throw new TypeError('simulated lost delivery acknowledgement')
      }
      return res
    }
    return image.toDataURL('image/jpeg').split(',')[1]
  })
  const requests: string[] = []
  other.on('request', (r) => {
    if (r.url().endsWith('/social/send')) requests.push(r.postDataJSON().nonce)
  })
  let reads = 0
  page.on('request', (r) => {
    if (r.url().endsWith('/social/download')) reads++
  })
  const choose = other.waitForEvent('filechooser')
  await bob.getByTitle('发送图片').click()
  await (
    await choose
  ).setFiles({ name: 'ready.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(jpeg, 'base64') })
  await expect(bob.getByAltText('图片预览')).toBeVisible()
  await bob.getByLabel('私信内容').fill('准备好了 🎮')
  await audit(other, 'media-private-preview')
  await bob.getByLabel('私信内容').press('Enter')
  await expect(bob.locator('.friend-message.mine')).toHaveCount(1)
  expect(requests).toHaveLength(2)
  expect(requests[0]).toMatch(/^[a-f0-9]{32}$/)
  expect(requests[0]).toBe(requests[1])
  await alice.getByTitle('刷新好友列表').click()
  await expect(alice.getByTitle('查看图片')).toHaveCount(1)
  expect(reads).toBe(0)
  await alice.getByTitle('查看图片').click()
  const picture = page.getByRole('dialog', { name: '查看图片' })
  await expect(picture.getByAltText('聊天图片')).toHaveJSProperty('naturalWidth', 880)
  expect(reads).toBeGreaterThan(0)
  await page.keyboard.press('Escape')
  await expect(picture).toHaveCount(0)
  await expect(alice).toBeVisible()
  await alice.getByLabel('私信内容').fill('等我一下')
  await alice.getByTitle('表情', { exact: true }).click()
  await expect(page.getByText('好友申请已发出', { exact: true })).toHaveCount(0)
  await audit(page, 'media-private')
  await page.keyboard.press('Escape')
  await expect(alice).toBeVisible()
  await expect(alice.getByLabel('私信内容')).toHaveValue('等我一下')
  expect(await page.evaluate(() => !JSON.stringify(localStorage).includes('ready.jpg'))).toBe(true)
  await other.close()
})

test('friends validates player ID locally and adapts to a narrow English window', async ({ club, page }) => {
  await club.register(page, 'kai@example.test', '小开')
  const panel = await open(page)
  const playerId = await panel.locator('.friend-own code').innerText()
  await panel.getByRole('button', { name: '添加好友' }).click()
  await panel.getByLabel('输入好友的 ID').fill(playerId)
  await panel.getByRole('button', { name: '查找', exact: true }).click()
  await expect(panel.getByRole('alert')).toHaveText('这是你自己的 ID。')
  for (const invalid of ['123', '01234567', '9876543x', 'f'.repeat(32), '123456789']) {
    await panel.getByLabel('输入好友的 ID').fill(invalid)
    await panel.getByRole('button', { name: '查找', exact: true }).click()
    await expect(panel.getByRole('alert')).toHaveText('请输入 8 位数字 ID。')
  }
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
  await expect(english.getByPlaceholder('8-digit player ID')).toBeVisible()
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
  await button(page, '创建小队').click()
  await page.getByLabel('小队名称').fill('同名小队')
  await button(page, '创建并进入').click()
  await connectVoice(page, '同名小队', false)
  await expect(page.locator('.roomname h2')).toHaveText('同名小队')
  await button(page, '邀请队友').click()
  await button(page, '生成邀请码').click()
  const code = page.getByLabel('房间邀请码')
  await expect(code).toHaveValue(/^WVR\.[\w-]+$/)
  const link = await code.inputValue()
  await page.keyboard.press('Escape')
  await button(other, '加入小队').click()
  await other.getByLabel('房间号或邀请').fill(link)
  await button(other, '确认加入').click()
  await expect(other.getByLabel('大厅消息')).toBeVisible()
  await page.locator('.club-manage').click()
  await expect(page.locator('.club-person')).toHaveCount(2)
  await expect(button(page, '同意')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await connectVoice(other, '同名小队', true)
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
