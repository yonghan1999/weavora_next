import { expect, test, type Page } from '@playwright/test'

const click = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()
async function start(page: Page, nickname: string) {
  // Use a local-only profile so the WebRTC tests never start external STUN
  // diagnostics. Leave the app's saved settings untouched on reload.
  await page.addInitScript(() => {
    if (!localStorage.getItem('weavora'))
      localStorage.setItem('weavora', JSON.stringify({ lanMode: true, stun: '' }))
  })
  await page.goto('/')
  await page.getByPlaceholder('输入你的昵称').fill(nickname)
  await click(page, '进入大厅')
  await expect(page.getByText('房间大厅')).toBeVisible()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!))).toMatchObject({
    lanMode: true,
    stun: '',
  })
}

test('two separate profiles exchange an invite, chat, toggle audio and disband', async ({ browser }) => {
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
    await click(host, '解散房间')
    await click(host, '确认解散')
    await expect(guest.getByText('房间大厅')).toBeVisible({ timeout: 15000 })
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
  await click(page, '解散房间')
  await click(page, '确认解散')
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

test('player controls and trust prompts are visible in a compact online lobby', async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await page.goto('/')
  await page.getByPlaceholder('输入你的昵称').fill('星野')
  await click(page, '进入大厅')
  const technical = /STUN|WebRTC|P2P|UDP|NAT|公网|候选|信令|IPv[46]/
  const dialog = page.getByRole('dialog')
  const checkForm = async (action: string) => {
    expect(await dialog.innerText()).not.toMatch(technical)
    await expect(dialog.getByRole('button', { name: action, exact: true })).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByText(/队友可能看到你的 IP 地址/)).toBeVisible()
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
  await expect(dialog.locator('.invite-origin')).toContainText('join.example.org')
  await expect(dialog.locator('.invite-origin')).toContainText('未加密')
  await checkForm('确认加入')
})

test('join preview matches the actual microphone policy when the player normally speaks freely', async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem('weavora', JSON.stringify({ name: '飞鸟', muted: false })),
  )
  await page.goto('/')
  await click(page, '加入房间')
  const form = page.getByRole('dialog')
  const invitation = page.getByPlaceholder('房主发来的邀请')
  await expect(form.getByText(/进房时麦克风/)).toHaveCount(0)
  await invitation.fill('123456789')
  await expect(form.getByText(/进房时麦克风和游戏联机均关闭/)).toBeVisible()
  await invitation.fill('WV1.manual')
  await expect(form.getByText(/进房后会自动开麦/)).toBeVisible()
  await expect(form.getByText(/进房时麦克风/)).toHaveCount(0)
})
