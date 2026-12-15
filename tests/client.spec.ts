import { expect, test, type Page } from '@playwright/test'

const click = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()
async function start(page: Page, nickname: string) {
  // Use a local-only profile so the WebRTC tests never start external STUN
  // diagnostics. Leave the app's saved settings untouched on reload.
  await page.addInitScript(() => {
    if (!localStorage.getItem('weavora'))
      localStorage.setItem('weavora', JSON.stringify({ lanMode: true, stun: '', stunDisabled: true }))
  })
  await page.goto('/')
  await page.getByPlaceholder('输入你的昵称').fill(nickname)
  await click(page, '进入大厅')
  await expect(page.getByText('房间大厅')).toBeVisible()
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!))).toMatchObject({
    stun: '',
    stunDisabled: true,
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
    await guest.getByPlaceholder('粘贴邀请信息、短码或连接地址').fill(invite)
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
  await page.getByPlaceholder('邀请、短码或 地址:端口#短码').fill('WV1.invalid')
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
  await expect(page.getByPlaceholder('邀请、短码或 地址:端口#短码')).toHaveValue(invite)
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
