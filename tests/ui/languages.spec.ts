import { connectVoice } from '../fixtures/squadFixture'
import { quickLobby, signIntoLobby } from '../fixtures/emailFixture'
import { pathToFileURL } from 'node:url'
import { expect, type Page } from '@playwright/test'
import { audit } from '../fixtures/uiAudit'
import { test, testPassword } from '../fixtures/clubServer'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test('switching language keeps a saved room, mic state and draft intact', async ({ club, page }) => {
  await club.attach(page)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible()
  await audit(page, 'welcome-zh')
  await page.setViewportSize({ width: 760, height: 520 })
  await page.locator('header select').selectOption('en')
  await expect(page.getByRole('heading', { name: 'Welcome back' })).toBeVisible()
  await audit(page, 'welcome-en')
  await button(page, 'Create account').click()
  await expect(page.getByLabel('Confirm password', { exact: true })).toBeInViewport({ ratio: 1 })
  await page.getByRole('checkbox', { name: /Stay signed in/ }).check()
  await expect(page.locator('.auth-register button.primary')).toBeInViewport({ ratio: 1 })
  await page.getByRole('checkbox', { name: /Stay signed in/ }).uncheck()
  await audit(page, 'register-en')
  await button(page, 'Back to sign in').click()
  await button(page, 'Forgot password?').click()
  await audit(page, 'reset-en')
  await button(page, 'Back to sign in').click()
  await page.locator('header select').selectOption('auto')
  await club.register(page, 'taylor@example.test', 'Taylor')
  await expect(page.locator('.club-empty')).toBeVisible()
  await audit(page, 'lobby-zh')
  await page.locator('header select').selectOption('en')
  await audit(page, 'lobby-en')
  await page.locator('.club-profile').click()
  await expect(page.locator('.account-device')).toBeVisible()
  await audit(page, 'account-en')
  await page.keyboard.press('Escape')
  await button(page, 'Create squad').click()
  await page.getByLabel('Squad name').fill('Night Raiders')
  await audit(page, 'create-en')
  await button(page, 'Create and join').click()
  await connectVoice(page, 'Night Raiders', false, true)
  await expect(page.locator('.roomname h2')).toHaveText('Night Raiders')
  await audit(page, 'room-en')
  await page.locator('.composer textarea').fill('Unsent')
  await page.locator('header select').selectOption('zh-CN')
  await expect(page.locator('.roomname h2')).toHaveText('Night Raiders')
  await expect(page.locator('.composer textarea')).toHaveValue('Unsent')
  await expect(page.getByTitle('打开麦克风')).toBeVisible()
  await page.setViewportSize({ width: 1080, height: 680 })
  await audit(page, 'room-zh')
  await button(page, '组队指南').click()
  await expect(page.getByRole('article')).toContainText('进入同一局游戏')
  await expect(page.getByRole('article')).toContainText('10.20.30.2:54321')
  await page.keyboard.press('Escape')
  await expect(page.locator('.composer textarea')).toHaveValue('Unsent')
  await expect(page.getByTitle('打开麦克风')).toBeVisible()
  await button(page, '管理房间').click()
  await expect(button(page, '房间设置')).toBeVisible()
  await audit(page, 'manage-zh')
  await page.keyboard.press('Escape')
  await button(page, '离开房间').click()
  await button(page, '确认离开').click()
  await page.getByTitle('小队首页').click()
  await expect(page.locator('.club-item')).toBeVisible()
  await audit(page, 'lobby-joined')
})

test('system English on first launch and manual Chinese choice survive reload', async ({ browser }) => {
  const page = await browser.newPage({ locale: 'en-US' })
  await page.goto('/')
  await expect(button(page, 'Continue as guest')).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await signIntoLobby(page, 'Player', true, true)
  await expect(button(page, 'Create room')).toBeVisible()
  await audit(page, 'guest-lobby')
  // The helper text describes the action. The entire tile is still clickable.
  const tools = page.locator('.lobby-tools')
  const sound = button(page, 'Voice settings')
  await expect(sound).toHaveAccessibleDescription(/microphone|mic/i)
  for (const tile of await tools.locator(':scope > .row').all()) {
    expect(
      await tile.evaluate((item) => {
        const { left, top, width, height } = item.getBoundingClientRect()
        const action = item.querySelector('button')
        return [
          [0.1, 0.5],
          [0.5, 0.74],
          [0.9, 0.5],
        ].every(
          ([x, y]) =>
            document.elementFromPoint(left + width * x, top + height * y)?.closest('button') === action,
        )
      }),
    ).toBe(true)
  }
  await page.locator('header select').selectOption('zh-CN')
  await page.reload()
  await quickLobby(page)
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await expect(button(page, '创建房间')).toBeVisible()
  await page.close()
})

test('the light palette stays legible in the compact English lobby, dialogs, chat and voice controls', async ({
  club,
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'weavora',
      JSON.stringify({ theme: 'light', center: 'wss://join.example.org/ws', stun: '' }),
    )
  })
  await club.attach(page)
  await page.setViewportSize({ width: 760, height: 520 })
  await page.goto('/')
  await expect(button(page, '登录')).toBeVisible()
  await audit(page, 'light-start')
  await club.register(page, 'oak@example.test', 'TallOak')
  await page.locator('header select').selectOption('en')
  await expect(page.locator('main.light .club-empty')).toBeVisible()
  await audit(page, 'light-lobby')
  await button(page, 'Quick start').click()
  const guide = page.getByRole('dialog', { name: 'Quick start' })
  await guide.getByRole('button', { name: 'Watch in full screen' }).click()
  await expect(guide.getByRole('article')).toContainText('1080p')
  await audit(page, 'game-guide-light')
  await page.keyboard.press('Escape')
  await button(page, 'Friends').click()
  await expect(page.locator('dialog')).toBeVisible()
  await audit(page, 'light-friends')
  await page.keyboard.press('Escape')
  await page.getByTitle('Settings', { exact: true }).click()
  await button(page, 'Voice').click()
  await expect(button(page, 'Test mic')).toBeInViewport({ ratio: 1 })
  await audit(page, 'light-voice')
  await page.keyboard.press('Escape')
  await button(page, 'Create squad').click()
  await page.getByLabel('Squad name').fill('The Deepwoods')
  await button(page, 'Create and join').click()
  await connectVoice(page, 'The Deepwoods', false, true)
  await expect(page.locator('.roomname h2')).toHaveText('The Deepwoods')
  await page.locator('.composer textarea').fill('Ready for the next run?')
  await page.locator('.composer textarea').press('Enter')
  await expect(page.getByText('Ready for the next run?', { exact: true })).toBeVisible()
  await audit(page, 'light-room')
  await page.locator('header select').selectOption('zh-CN')
  await button(page, '邀请队友').click()
  await button(page, '生成邀请码').click()
  await expect(page.getByLabel('房间邀请码')).toBeVisible()
  await audit(page, 'light-invite')
  await page.keyboard.press('Escape')
  await button(page, '管理房间').click()
  await button(page, '房间设置').click()
  await audit(page, 'light-manage')
})

test('the offline player guide works in both languages with no external resources', async ({ page }) => {
  const network: string[] = []
  page.on('request', (req) => {
    if (!req.url().startsWith('file:')) network.push(new URL(req.url()).protocol)
  })
  await page.setViewportSize({ width: 380, height: 690 })
  await page.goto(pathToFileURL('QuickStart.html').href)
  await expect(page.locator('main:visible h1')).toHaveText('和异地的队友玩同一局')
  for (const [language, label] of [
    ['en', 'English'],
    ['zh', '简体中文'],
  ]) {
    await page.getByRole('link', { name: label }).click()
    await expect(page.locator('main:visible')).toHaveId(language)
    const details = page.locator('main:visible summary')
    for (const item of await details.all()) await item.click()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.evaluate(() => scrollTo(0, 0))
    await audit(page, 'guide-' + language)
  }
  expect(network).toEqual([])
})

test('keyboard registration can immediately correct an invalid email and a rejected code', async ({
  club,
  page,
}) => {
  await club.attach(page)
  await page.setViewportSize({ width: 760, height: 520 })
  await page.goto('/')
  await page.locator('header select').selectOption('en')
  await button(page, 'Create account').press('Enter')
  const address = page.getByLabel('Email', { exact: true })
  const otp = page.getByLabel('Email code')
  const send = button(page, 'Send code')
  await expect(address).toBeFocused()
  await page.keyboard.type('a@b')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(send).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(address).toBeFocused()
  await expect(page.getByRole('alert')).toContainText('Check your email address')
  const email = 'retry@example.test'
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.type(email)
  await page.getByLabel('Password', { exact: true }).fill(testPassword)
  await page.getByLabel('Confirm password', { exact: true }).fill(testPassword)
  await send.press('Enter')
  const code = await club.code(email)
  await expect(otp).toBeFocused()
  await page.keyboard.type(code === '000000' ? '111111' : '000000')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('alert')).toContainText('incorrect or expired')
  await expect(otp).toBeFocused()
  await expect(otp).toHaveAttribute('aria-invalid', 'true')
  await audit(page, 'code-error-en')
  await page.keyboard.type(code)
  await expect(otp).toHaveValue(code)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.keyboard.press('Enter')
  await expect(page.locator('.club-profile')).toBeVisible()
})

test('English distinguishes the saved room owner from the session host in a compact call', async ({
  club,
  page,
  browser,
}) => {
  test.setTimeout(75000)
  const peer = await browser.newPage({ locale: 'zh-CN', viewport: { width: 760, height: 520 } })
  try {
    await page.setViewportSize({ width: 760, height: 520 })
    await Promise.all([
      club.register(page, 'owner@example.test', 'EveningStar'),
      club.register(peer, 'peer@example.test', 'Taylor'),
    ])
    for (const player of [page, peer]) await player.locator('header select').selectOption('en')
    const name = 'The Forest'
    await button(page, 'Create squad').click()
    await page.getByLabel('Squad name').fill(name)
    await button(page, 'Create and join').click()
    await connectVoice(page, name, false, true)
    await expect(page.locator('.person').getByLabel('Owner')).toBeVisible()
    await button(page, 'Invite players').click()
    await expect(button(page, 'Members')).toBeVisible()
    await button(page, 'Create invite code').click()
    const link = page.getByLabel('Room invite code')
    await expect(link).toHaveValue(/^WVR\.[\w-]+$/)
    const invite = await link.inputValue()
    await page.keyboard.press('Escape')

    await button(peer, 'Join squad').click()
    await peer.getByLabel('Room number or invite').fill(invite)
    await expect(peer.locator('.sqPreview b')).toHaveText(name)
    await button(peer, 'Confirm and join').click()
    await expect(peer.getByLabel('Squad message')).toBeVisible()
    await expect(peer.locator('.sqVoiceDock, .club-request, .roomname')).toHaveCount(0)
    await connectVoice(peer, name, true, true)
    await expect(peer.locator('.roomname h2')).toHaveText(name, { timeout: 18000 })
    await expect(peer.locator('.toast').filter({ hasText: 'Request approved' })).toHaveCount(0)
    await expect(page.locator('.person')).toHaveCount(2, { timeout: 18000 })
    const joinNotice = page.locator('.messages .system')
    await expect(joinNotice).toContainText('Taylor joined the room')
    // A user's own words must never be interpreted as an application string.
    await peer.locator('.composer textarea').fill('房间连接已恢复。')
    await peer.locator('.composer textarea').press('Enter')
    await expect(page.getByText('房间连接已恢复。', { exact: true })).toBeVisible()
    await page.locator('header select').selectOption('zh-CN')
    await expect(joinNotice).toContainText('Taylor 加入了房间')
    await page.locator('header select').selectOption('en')
    await expect(joinNotice).toContainText('Taylor joined the room')
    await expect(page.getByText('房间连接已恢复。', { exact: true })).toBeVisible()

    await button(page, 'Share screen').click()
    await page.getByRole('checkbox', { name: 'Share system audio' }).check()
    await button(page, 'Choose what to share').click()
    await expect(button(peer, 'Watch')).toBeVisible({ timeout: 12000 })
    await audit(page, 'sharing-audio-en')
    await button(page, 'Stop sharing').click()
    await button(page, 'Leave room').click()
    await button(page, 'Confirm and leave').click()
    await expect(peer.locator('.person')).toHaveCount(1, { timeout: 19000 })
    await expect(peer.locator('.person').getByLabel('Owner')).toHaveCount(0)
    await peer.locator('.person').click()
    await expect(peer.getByRole('dialog')).toContainText('Member · Session host', { timeout: 12000 })
    await peer.keyboard.press('Escape')
    await button(peer, 'Room info').click()
    const members = peer.locator('.club-person')
    await expect(members.filter({ hasText: 'Taylor' })).toContainText('Member · Session host')
    await expect(members.filter({ hasText: 'EveningStar' })).toContainText('Owner')
    await audit(peer, 'session-host-en')
  } finally {
    await peer.close()
  }
})

test('the in-app guide opens offline, keeps the form intact and follows the current language', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await page.route('**/desktop/**', (route) => route.fulfill({ status: 204 }))
  await page.goto('/#native=' + 'a'.repeat(64))
  const input = page.getByPlaceholder('name@example.com')
  await input.fill('draft@example.test')
  const network: string[] = []
  const localSettings = new URL('/desktop/settings', page.url()).href
  page.on('request', (req) => {
    // Changing the interface language also updates the local tray menu.
    if (
      req.url() === localSettings &&
      req.method() === 'POST' &&
      ['zh-CN', 'en'].includes(req.postDataJSON().language)
    )
      return
    network.push(new URL(req.url()).pathname)
  })
  await page.context().setOffline(true)
  for (const [lang, label] of [
    ['zh-CN', '组队指南'],
    ['en', 'Quick start'],
  ]) {
    await page.locator('header select').selectOption(lang)
    const open = button(page, label)
    await open.press('Enter')
    const guide = page.getByRole('dialog', { name: label })
    await expect(guide.getByRole('article')).toContainText(lang === 'en' ? 'Sign in' : '用邮箱登录')
    const topics = guide.locator('nav button')
    await expect(topics).toHaveCount(12)
    await button(page, lang === 'en' ? 'Emoji, images and files' : '表情、图片和文件').click()
    await expect(guide.getByRole('article')).toContainText('5 MiB')
    for (const item of await topics.all()) {
      await item.click()
      await expect(item).toHaveAttribute('aria-pressed', 'true')
      await expect(guide.locator('article h3')).toHaveText((await item.innerText()).replace(/^\s*\d+\s*/, ''))
      await expect(guide.locator('article p').first()).not.toBeEmpty()
      await expect(guide).not.toContainText(/IP 测试|unencrypted IP|开发模式|developer mode|HTTP\/WS|18080/i)
    }
    await expect(guide.getByRole('article')).toContainText(lang === 'en' ? 'Test link' : '测试联机')
    if (lang === 'en') await expect(guide).not.toContainText(/[\p{Script=Han}]/u)
    await audit(page, 'player-guide-' + lang)
    await page.keyboard.press('Tab')
    const article = guide.getByRole('article')
    await expect(article).toBeFocused()
    await page.keyboard.press('End')
    await expect
      .poll(() => article.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
      .toBeLessThan(2)
    await page.keyboard.press('Escape')
    await expect(open).toBeFocused()
    await expect(input).toHaveValue('draft@example.test')
  }
  expect(network).toEqual([])
})
