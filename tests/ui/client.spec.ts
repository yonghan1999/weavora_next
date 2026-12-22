import { enterTools, expectPrivateUi } from '../fixtures/developerFixture'
import { quickLobby, signIntoLobby } from '../fixtures/emailFixture'
import { expect, test, type Page } from '@playwright/test'
import { audit } from '../fixtures/uiAudit'

const click = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()
async function start(page: Page, nickname: string) {
  // Use a local-only profile so the WebRTC tests never start external STUN
  // diagnostics. Leave the app's saved settings untouched on reload.
  await page.addInitScript(() => {
    if (!localStorage.getItem('weavora'))
      localStorage.setItem('weavora', JSON.stringify({ lanMode: true, stun: '' }))
  })
  await page.goto('/')
  await signIntoLobby(page, nickname, true, true)
  await expect(page.getByText('房间大厅')).toBeVisible()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!))).toMatchObject({
    lanMode: true,
    stun: '',
  })
}

test('a stored nickname cannot open the lobby or replace an email login', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 520 })
  const requests: string[] = []
  await page.route(/\/v1\/(?:ip-test\/)?account\//, (route) => {
    requests.push(new URL(route.request().url()).pathname)
    return route.abort()
  })
  await page.addInitScript(() => {
    localStorage.weavora = JSON.stringify({ name: 'Old nickname', lanMode: true, muted: false })
  })
  await page.goto('/')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await expect(button('登录')).toBeInViewport({ ratio: 1 })
  await expect(button('匿名登录')).toHaveCount(0)
  await expect(button('创建房间')).toHaveCount(0)
  await expect(button('临时组队')).toHaveCount(0)
  await expect(page.getByText('Old nickname')).toHaveCount(0)
  await audit(page, 'email-sign-in')
  const password = page.getByLabel('密码', { exact: true })
  await password.fill('unsent-draft')
  await button('注册账号').click()
  await expect(password).toHaveValue('')
  await button('返回登录').click()
  await expect(password).toHaveValue('')
  await page.reload()
  await expect(button('登录')).toBeVisible()
  expect(requests).toEqual([])
})

test('a guest stays in the room with chat, audio and invitation controls when the host leaves', async ({
  browser,
}) => {
  const host = await browser.newPage(),
    guest = await browser.newPage()
  const errors: string[] = []
  for (const page of [host, guest]) page.on('pageerror', (e) => errors.push(e.message))
  try {
    await start(host, '风间')
    await start(guest, '星野')
    await click(host, '创建房间')
    await host.getByLabel('房间名称').fill('星露谷小队')
    await host.getByLabel('房间密码').fill('一起种地')
    await click(host, '创建并进入')
    await click(host, '邀请队友')
    const invite = await host.getByLabel('邀请', { exact: true }).inputValue({ timeout: 12000 })
    expect(invite).toMatch(/^WV1\./)
    await guest.getByPlaceholder('粘贴完整邀请').fill(invite)
    await click(guest, '加入')
    await guest.getByLabel('房间密码').fill('一起种地')
    await click(guest, '确认加入')
    const answer = await guest.getByLabel('应答', { exact: true }).inputValue({ timeout: 12000 })
    await host.getByPlaceholder('在这里粘贴应答').fill(answer)
    await click(host, '确认连接')
    await expect(guest.getByText('欢迎来到 星露谷小队')).toBeVisible({ timeout: 10000 })
    await expect(host.locator('.roster')).toContainText('星野')
    await click(guest, '打开麦克风')
    await expect(guest.getByTitle('关闭麦克风')).toBeVisible()
    await guest.getByPlaceholder('发消息给队友…').fill('出发吗？🎮')
    await guest.getByPlaceholder('发消息给队友…').press('Enter')
    await expect(host.getByText('出发吗？🎮')).toBeVisible()
    await host.getByPlaceholder('发消息给队友…').fill('准备好了')
    await click(host, '发送')
    await expect(guest.getByText('准备好了')).toBeVisible()
    await expect(guest.getByRole('button', { name: '邀请队友', exact: true })).toHaveCount(0)
    await click(host, '离开房间')
    await expect(host.getByRole('dialog')).toContainText('自动接任房主')
    await click(host, '确认离开')
    await expect(host.getByText('房间大厅')).toBeVisible()
    await expect(guest.locator('.person')).toHaveCount(1, { timeout: 15000 })
    await expect(guest.locator('.person').filter({ hasText: '星野' }).getByLabel('房主')).toBeVisible()
    await expect(guest.getByText('欢迎来到 星露谷小队')).toBeVisible()
    await expect(guest.getByText('准备好了')).toBeVisible()
    await expect(guest.getByTitle('关闭麦克风')).toBeVisible()
    await click(guest, '邀请队友')
    await expect(guest.getByLabel('邀请', { exact: true })).toHaveValue(/^WV1\./, { timeout: 12000 })
    await click(guest, '关闭弹窗')
    await click(guest, '离开房间')
    await expect(guest.getByRole('dialog')).toContainText('最后一位成员')
    await click(guest, '确认离开')
    await expect(guest.getByText('房间大厅')).toBeVisible()
    await expect(guest.getByText('准备好了')).toHaveCount(0)
    expect(await guest.evaluate(() => JSON.stringify(localStorage))).not.toContain('一起种地')
    await guest.reload()
    await expect(guest.getByText('星野')).toBeVisible()
    expect(errors).toEqual([])
  } finally {
    await guest.close()
    await host.close()
  }
})

test('settings persist, failed invitations do not enter rooms', async ({ page }) => {
  await start(page, '初始名字')
  await click(page, '设置')
  await page.getByLabel('昵称').fill('雪山')
  await click(page, '通用设置')
  await page.getByLabel('外观').selectOption('blue')
  await click(page, '完成')
  await page.reload()
  await quickLobby(page)
  await expect(page.locator('main')).toHaveClass('blue')
  await expect(page.getByText('雪山')).toBeVisible()
  await click(page, '加入房间')
  await page.getByPlaceholder('房主发来的邀请').fill('WV1.invalid')
  await click(page, '确认加入')
  await expect(page.getByRole('status')).toContainText('无效')
  await expect(page.getByText('房间大厅')).toBeVisible()
})

test('the scan dialog decodes a real invite QR image and lets the user confirm', async ({ page }) => {
  await start(page, '霜')
  await click(page, '创建房间')
  await click(page, '创建并进入')
  await click(page, '邀请队友')
  const invite = await page.getByLabel('邀请', { exact: true }).inputValue()
  await click(page, '显示二维码')
  const uri = await page.getByAltText('邀请二维码').getAttribute('src')
  expect(uri).toMatch(/^data:image\/png;base64,/)
  await click(page, '关闭弹窗')
  await click(page, '离开房间')
  await click(page, '确认离开')
  await click(page, '扫描邀请')
  await page.locator('dialog input[type=file]').setInputFiles({
    name: 'invite.png',
    mimeType: 'image/png',
    buffer: Buffer.from(uri!.split(',')[1], 'base64'),
  })
  await expect(page.getByPlaceholder('房主发来的邀请')).toHaveValue(invite)
})

test('noise profiles switch during microphone monitoring and persist', async ({ page }) => {
  await start(page, '小鱼')
  await click(page, '设置')
  await click(page, '语音与音频')
  const mode = page.getByLabel('麦克风降噪')
  await expect(mode).toHaveValue('balanced')
  await click(page, '麦克风测试')
  await expect(page.getByRole('button', { name: '停止测试' })).toBeVisible()
  await mode.selectOption('strong')
  // The fake microphone pulses every 500 ms. Sample faster than the meter's 75 ms refresh.
  await page.waitForFunction(() => (document.querySelector('meter')?.value ?? 0) > 0.1, undefined, {
    polling: 25,
    timeout: 5000,
  })
  await click(page, '停止测试')
  await click(page, '完成')
  await page.reload()
  await click(page, '设置')
  await click(page, '语音与音频')
  await expect(mode).toHaveValue('strong')
  await mode.selectOption('off')
  await click(page, '完成')
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!).noise)).toBe(false)
})

test('voice quality and raw mode persist without changing the saved microphone profile', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await start(page, '青竹')
  await click(page, '设置')
  await click(page, '语音与音频')
  const quality = page.getByLabel('语音音质')
  const noise = page.getByLabel('麦克风降噪')
  const raw = page.getByRole('switch', { name: '原声模式' })
  const gain = page.getByRole('switch', { name: '自动调节麦克风音量' })
  await expect(quality).toBeInViewport({ ratio: 1 })
  await expect(quality).toHaveValue('max')
  await expect(quality.locator('option')).toHaveText(['自动', '流畅', '高清', '超清', '极致'])
  await quality.selectOption('auto')
  await expect(page.locator('#quality-hint')).toContainText('房间人数')
  await quality.selectOption('hd')
  await noise.selectOption('strong')
  await raw.check()
  await expect(noise).toBeDisabled()
  await expect(gain).toBeDisabled()
  await expect(gain).not.toBeChecked()
  await expect(page.getByRole('switch', { name: '回声消除' })).toBeChecked()
  await click(page, '完成')
  await page.reload()
  await quickLobby(page)
  await click(page, '创建房间')
  await click(page, '创建并进入')
  await click(page, '音频设置')
  await expect(raw).toBeChecked()
  await expect(quality).toHaveValue('hd')
  await raw.uncheck()
  await expect(gain).toBeChecked()
  await expect(gain).toBeEnabled()
  await expect(noise).toHaveValue('strong')
  await expect(noise).toBeEnabled()
  await click(page, '完成')
  await expect(page.getByTitle('打开麦克风')).toBeVisible()
})

test('invalid saved voice options restore the default quality and processing', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'weavora',
      JSON.stringify({ name: '山南', lanMode: true, voiceQuality: 'toString', rawVoice: 'true' }),
    )
  })
  await page.goto('/')
  await signIntoLobby(page, '山南')
  await click(page, '设置')
  await click(page, '语音与音频')
  await expect(page.getByLabel('语音音质')).toHaveValue('max')
  await expect(page.getByRole('switch', { name: '原声模式' })).not.toBeChecked()
  await expect(page.getByLabel('麦克风降噪')).toHaveValue('balanced')
})

test('player controls and trust prompts are visible in a compact online lobby', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await page.goto('/')
  await signIntoLobby(page, '星野')
  const technical = /STUN|WebRTC|P2P|UDP|NAT|公网|候选|信令|IPv[46]/
  const dialog = page.getByRole('dialog')
  const checkForm = async (action: string) => {
    expect(await dialog.innerText()).not.toMatch(technical)
    await expect(dialog.getByRole('button', { name: action, exact: true })).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByText(/队友可能看到你的网络地址/)).toBeVisible()
    await expect(dialog.getByText(/用一部分网速帮忙连接/)).toBeInViewport({ ratio: 1 })
  }
  expect(await page.locator('.home').innerText()).not.toMatch(technical)
  await click(page, '语音设置')
  await expect(dialog.getByRole('button', { name: '麦克风测试' })).toBeVisible()
  await click(page, '完成')
  await click(page, '创建房间')
  await checkForm('创建并进入')
  await click(page, '关闭弹窗')
  await click(page, '加入房间')
  const field = page.getByPlaceholder('房主发来的邀请')
  await field.fill('123 456')
  await expect(dialog.getByText('还差 3 位数字')).toBeVisible()
  await expect(dialog.getByRole('button', { name: '确认加入' })).toBeDisabled()
  await field.fill('123 456 789')
  await expect(dialog.getByText(/和房主核对六位校验码/)).toBeVisible()
  await checkForm('确认加入')
  await field.fill('ws://join.example.org/ws#abcdefghijklmnopqrstuv')
  await expectPrivateUi(page, 'join.example.org')
  await expect(field).toHaveValue(/^WVI\./)
  // A foreign invitation is rejected before any connection. Give players a way to fix it.
  await expect(dialog.locator('.invite-origin')).toContainText('请和队友使用同一服务器后再试')
  await expect(dialog.getByRole('button', { name: '确认加入' })).toBeDisabled()
  await checkForm('确认加入')
})

test('players see game addresses while relay metrics and diagnostic exports stay behind developer confirmation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await start(page, '星野')
  // Feed the view a guest's roster with stale direct stats from before the switch.
  await page.evaluate(async () => {
    const rtc = performance
      .getEntriesByType('resource')
      .find((r) => new URL(r.name).pathname === '/src/rtc/rtc.ts')
    const { Room }: typeof import('../../src/rtc/rtc') = await import(rtc!.name)
    const create = Room.prototype.create
    Room.prototype.create = function (...args) {
      create.apply(this, args)
      const [me] = this.state.members
      this.state = {
        ...this.state,
        host: 'host',
        relayPairs: 1,
        members: [
          me,
          { ...me, id: 'host', name: '飞鸟', path: 'relay', via: 'via', relayPing: 74, loss: 2 },
          { ...me, id: 'via', name: '白露' },
          {
            ...me,
            id: 'peer',
            name: '山风',
            path: 'relay',
            via: 'via',
            game: true,
            ip: '10.42.0.4',
            ping: 42,
            loss: 3,
            family: 'IPv4',
          },
        ],
      }
    }
  })
  await click(page, '创建房间')
  await click(page, '创建并进入')
  await expectPrivateUi(page, 'join.example.org')
  await expect(page.getByText('正在帮 1 对队友连接')).toHaveCount(0)
  const peer = page.locator('.person').filter({ hasText: '山风' })
  await expect(peer).not.toContainText('在帮忙连接')
  await expect(peer).toContainText('联机中')
  await expect(peer).not.toContainText('10.42.0.4')
  await peer.click()
  await expect(page.getByRole('dialog').getByRole('button', { name: '10.42.0.4' })).toBeVisible()
  await expect(page.getByRole('dialog')).not.toContainText(/连接详情|自动切回|P2P|IPv4|丢包|42 ms/)
  await page.keyboard.press('Escape')
  await page.locator('.person').filter({ hasText: '飞鸟' }).click()
  await expect(page.getByRole('dialog')).not.toContainText(/74 ms|2%|连接诊断/)
  await page.keyboard.press('Escape')
  await enterTools(page, true)
  const details = page.locator('.sqDev')
  await expect(details).toContainText('正在帮 1 对队友连接')
  await expect(details).toContainText('74 ms')
  await expect(details).toContainText('2%')
  await expect(details).not.toContainText('42 ms')
  await details.getByText('连接诊断').click()
  await expect(details.getByLabel('脱敏诊断预览')).toBeVisible()
  await click(page, '关闭开发模式')
  await expectPrivateUi(page, 'join.example.org')
})

test('an old local microphone preference cannot unmute a signed-in player', async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem('weavora', JSON.stringify({ name: '飞鸟', muted: false })),
  )
  await page.goto('/')
  await signIntoLobby(page, '飞鸟')
  await click(page, '加入房间')
  const form = page.getByRole('dialog')
  const invitation = page.getByPlaceholder('房主发来的邀请')
  await expect(form.getByText(/进房时麦克风/)).toHaveCount(0)
  await invitation.fill('123456789')
  await expect(form.getByText(/进房时麦克风和游戏联机均关闭/)).toBeVisible()
  await invitation.fill('WV1.manual')
  await expect(form.getByText(/进房后会自动开麦/)).toHaveCount(0)
  await expect(form.getByText(/进房时麦克风/)).toBeVisible()
})

test('a compact room without a host keeps player controls and hides management until recovery', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await start(page, '星野')
  // Drive only the view here. The network tests exercise actual departures.
  const view = await page.evaluateHandle(async () => {
    const rtc = performance
      .getEntriesByType('resource')
      .find((r) => new URL(r.name).pathname === '/src/rtc/rtc.ts')
    const { Room }: typeof import('../../src/rtc/rtc') = await import(rtc!.name)
    let active: InstanceType<typeof Room>
    const create = Room.prototype.create
    Room.prototype.create = function (...args) {
      create.apply(this, args)
      active = this
    }
    return (mode: 'peers' | 'alone' | 'recovered') => {
      const me = active.state.members.find((m) => m.id === active.state.me)!
      const peer = { ...me, id: 'peer', name: '白露', ip: '10.42.0.2' }
      active['update']({
        host: mode === 'recovered' ? me.id : '',
        members: mode === 'alone' ? [me] : [me, peer],
        // Even stale invitation data must not grant a hostless client controls.
        number: mode === 'recovered' ? undefined : '123456789',
        requests: mode === 'recovered' ? [] : [{ id: 'pending', check: '123456' }],
      })
    }
  })
  await click(page, '创建房间')
  await click(page, '创建并进入')
  await view.evaluate((set) => set('peers'))
  const status = page.locator('.roomname').getByRole('status')
  await expect(status).toContainText('房主离线，仍可和队友联机')
  await expect(status).toContainText('暂时无法邀请或管理成员')
  await expect(status).toBeInViewport({ ratio: 1 })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '邀请队友', exact: true })).toHaveCount(0)
  await expect(page.getByLabel('房主', { exact: true })).toHaveCount(0)
  await click(page, '打开麦克风')
  await expect(page.getByTitle('关闭麦克风')).toBeVisible()
  await click(page, '游戏联机')
  await expect(page.getByRole('dialog')).toContainText('请在 Windows 电脑版中开启游戏联机。')
  await expect(page.getByRole('button', { name: '开始连接', exact: true })).toHaveCount(0)
  await click(page, '关闭弹窗')
  await expect(page.getByRole('button', { name: '离开房间' })).toBeInViewport({ ratio: 1 })
  await page.getByPlaceholder('发消息给队友…').fill('继续联机')
  await click(page, '发送')
  await expect(page.getByText('继续联机', { exact: true })).toBeVisible()
  const peer = page.locator('.person').filter({ hasText: '白露' })
  await peer.click()
  await expect(page.getByRole('button', { name: '移出房间并撤销邀请' })).toHaveCount(0)
  await click(page, '关闭弹窗')
  await view.evaluate((set) => set('alone'))
  await expect(status).toContainText('暂无队友在线')
  await expect(page.locator('.welcome')).not.toContainText(/房间号|开麦聊天/)
  await view.evaluate((set) => set('recovered'))
  await expect(status).toHaveCount(0)
  await expect(page.getByRole('button', { name: '邀请队友', exact: true })).toBeVisible()
  await expect(page.getByText('继续联机', { exact: true })).toBeVisible()
  await peer.click()
  await expect(page.getByRole('button', { name: '移出房间并撤销邀请' })).toBeVisible()
})

test('an expired account closes a local room even when the sign-in service cannot be reached', async ({
  page,
}) => {
  await page.clock.install()
  await start(page, 'Pine')
  await click(page, '创建房间')
  await click(page, '创建并进入')
  await expect(page.locator('.roomname h2')).toBeVisible()
  await page.context().setOffline(true)
  await page.clock.fastForward(86400001)
  await expect(page.getByPlaceholder('name@example.com')).toBeVisible()
  await expect(page.locator('.roomname h2')).toHaveCount(0)
  await expect(page.getByTitle('打开麦克风')).toHaveCount(0)
})
