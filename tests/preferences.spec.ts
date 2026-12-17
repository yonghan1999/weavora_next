import { expect } from '@playwright/test'
import { test } from './clubServer'

test('signed-in players can clear all their local rooms only after confirming from the lobby', async ({
  page,
  club,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  const login = page.waitForResponse('**/v1/account/register')
  await club.register(page, 'settings@example.test', '雨夜')
  const accountId: string = (await (await login).json()).user.id
  const history = (seed = false) =>
    page.evaluate(
      async ({ accountId, seed }) => {
        const { roomHistory } = await import('/src/chatHistory.ts')
        const center = JSON.parse(localStorage.getItem('weavora')!).center
        const scopes: [string, string, string][] = [
          [center, accountId, 'first'],
          [center, accountId, 'second'],
          [center, 'another-account', 'first'],
          ['wss://other.example.org/ws', accountId, 'first'],
        ]
        const msg = {
          id: 'a'.repeat(22),
          from: 'b'.repeat(22),
          time: 1,
          name: 'Player',
          text: 'Hi',
          avatar: '',
        }
        return Promise.all(
          scopes.map(async (scope) => (await roomHistory(scope, seed ? [msg] : undefined)).length),
        )
      },
      { accountId, seed },
    )
  expect(await history(true)).toEqual([1, 1, 1, 1])
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const open = button('清除本机所有房间聊天记录')
  await page.getByTitle('设置', { exact: true }).click()
  await expect(page.getByPlaceholder('输入你的昵称')).toHaveAttribute('maxlength', '20')
  await page.locator('.prefs nav').getByRole('button', { name: '网络设置', exact: true }).click()
  await expect(button('同一网络')).toBeDisabled()
  await expect(page.getByText('更换主站或只玩局域网，请先退出账号。')).toBeVisible()
  await page.getByText('高级网络设置', { exact: true }).click()
  await expect(page.getByLabel('中心服务器', { exact: true })).toBeDisabled()
  await expect(button('恢复默认中心')).toHaveCount(0)
  await expect(page.locator('.network-options select')).toBeEnabled()
  await expect(page.locator('.network-options textarea')).toBeEnabled()
  await button('通用设置').click()
  const persist = page.getByRole('switch', { name: '在本机保存房间文字消息' })
  await persist.check()
  await persist.uncheck()
  await expect(page.getByText(/已有记录仅隐藏/)).toBeVisible()
  await expect(page.getByRole('switch', { name: '提到我或窗口在后台时播放提示音' })).toBeVisible()
  await open.click()
  await expect(page.getByText(/将永久删除当前账号/)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(open).toBeVisible()
  expect(await history()).toEqual([1, 1, 1, 1])
  await open.click()
  await button('取消').click()
  expect(await history()).toEqual([1, 1, 1, 1])
  await open.click()
  await button('确认清除').click()
  await expect(button('确认清除')).toHaveCount(0)
  expect(await history()).toEqual([0, 0, 1, 1])
  await button('完成').click()

  await button('创建房间').click()
  await page.getByLabel('房间名称').fill('聊天设置测试')
  await button('创建并进入').click()
  await expect(page.locator('.roomname h2')).toHaveText('聊天设置测试')
  await page.getByTitle('设置', { exact: true }).click()
  await button('通用设置').click()
  await expect(open).toBeDisabled()
  await expect(page.getByText('请先离开房间')).toBeVisible()
})

test('English microphone controls fit both desktop sizes', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('weavora', JSON.stringify({ name: 'Gamer' }))
    localStorage.setItem('weavora.language', 'en')
  })
  for (const [width, height] of [
    [760, 520],
    [960, 640],
  ]) {
    await page.setViewportSize({ width, height })
    await page.goto('/')
    await page.getByRole('button', { name: 'Voice settings', exact: true }).click()
    const prefs = page.locator('.prefs')
    const choice = (name: string) => prefs.getByRole('combobox', { name, exact: true })
    await expect(choice('Microphone')).toBeVisible()
    await expect(choice('Voice quality')).toHaveValue('max')
    await expect(prefs.getByRole('button', { name: 'Test mic' })).toBeInViewport({ ratio: 1 })
    await expect(prefs.getByText(/Teammates can’t hear you/)).toBeInViewport({ ratio: 1 })
    await choice('Noise suppression').selectOption('strong')
    await prefs.getByRole('switch', { name: 'Push-to-talk' }).check()
    await expect(prefs.getByText(/Switch to Balanced/)).toBeVisible()
    await expect(prefs).not.toContainText(/[\p{Script=Han}]/u)
    await prefs.getByRole('switch', { name: 'Original sound' }).check()
    await expect(choice('Noise suppression')).toBeDisabled()
    await expect(prefs.getByRole('switch', { name: 'Adjust mic volume automatically' })).toBeDisabled()
    await prefs.getByRole('button', { name: 'General' }).click()
    await expect(prefs.getByText(/Play a sound for mentions/)).toBeVisible()
    await expect(prefs.getByText(/Clear all room chats/)).toHaveCount(0)
    await expect(prefs.getByRole('switch', { name: 'Save room chats on this device' })).toBeDisabled()
    expect(
      await prefs.evaluate((root) =>
        [root, ...root.querySelectorAll('nav, section, button, .row, .toggle')].every(
          (node) => node.scrollWidth <= node.clientWidth + 1,
        ),
      ),
    ).toBe(true)
  }
})

test('dismissing preferences discards profile and network edits, while voice and general changes stay live', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await page.addInitScript(() => {
    localStorage.setItem(
      'weavora',
      JSON.stringify({ name: '阿泽', stun: 'stun:example.org:3478', input: 'headset', output: 'speakers' }),
    )
    const devices = navigator.mediaDevices
    devices.enumerateDevices = async () =>
      [
        { kind: 'audioinput', deviceId: 'headset', label: '' },
        { kind: 'audiooutput', deviceId: 'speakers', label: 'USB' },
      ] as MediaDeviceInfo[]
    devices.getUserMedia = async () => {
      sessionStorage.setItem('opened-mic', 'yes')
      throw new Error('Unexpected capture')
    }
  })
  await page.goto('/')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const prefs = page.locator('.prefs')
  const persisted = () => page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!))
  const original = { name: '阿泽', stun: 'stun:example.org:3478', input: 'headset', output: 'speakers' }
  const profile = page.getByPlaceholder('输入你的昵称')
  await button('设置').click()
  await profile.fill('我没保存')
  await page.locator('.prefs nav').getByRole('button', { name: '网络设置', exact: true }).click()
  await page.getByText('高级网络设置', { exact: true }).click()
  await page.getByLabel('STUN 节点 · 每行一个').fill('stun:second.example.org:3478')
  await button('语音与音频').click()
  await expect(button('麦克风测试')).toBeInViewport({ ratio: 1 })
  await expect(prefs.getByText(/测试期间队友听不到你/)).toBeInViewport({ ratio: 1 })
  await expect(prefs.getByRole('combobox', { name: '麦克风', exact: true })).toHaveValue('headset')
  await expect(prefs.getByRole('option', { name: '设备 1' })).toHaveCount(1)
  await expect(prefs.getByRole('combobox', { name: '扬声器', exact: true })).toHaveValue('speakers')
  await page.getByLabel('语音音质').selectOption('smooth')
  await button('通用设置').click()
  await expect(prefs.getByRole('switch', { name: '在本机保存房间文字消息' })).toBeDisabled()
  await expect(page.getByText(/临时房间不会保存消息/)).toBeVisible()
  await expect(page.getByText(/语音和通用设置立即生效/)).toBeVisible()
  await page.getByLabel('外观').selectOption('blue')
  const saved = { ...original, voiceQuality: 'smooth', theme: 'blue' }
  expect(await persisted()).toMatchObject(saved)
  await page.keyboard.press('Escape')
  await expect(prefs).toBeHidden()
  expect(await persisted()).toMatchObject(saved)
  await button('设置').click()
  await expect(profile).toHaveValue(original.name)
  await profile.fill('还是不保存')
  await button('关闭弹窗').click()
  expect(await persisted()).toMatchObject(saved)
  await button('设置').click()
  await profile.fill('保存这次')
  await button('完成').click()
  expect(await persisted()).toMatchObject({ ...saved, name: '保存这次' })
  expect(await page.evaluate(() => sessionStorage.getItem('opened-mic'))).toBeNull()
})

for (const remember of [false, true]) {
  test(`local profile and history setting follow the remembered session (remember=${remember})`, async ({
    page,
    club,
  }) => {
    await club.register(page, 'profile@example.test', '秋叶', remember)
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const prefs = page.locator('.prefs')
    const history = prefs.getByRole('switch', { name: '在本机保存房间文字消息' })
    const avatar = prefs.locator('.profile img')
    const vault = () =>
      page.evaluate(async () => {
        const { loadLogin } = await import('/src/loginVault.ts')
        const saved = await loadLogin()
        return saved ? { avatar: !!saved.avatar, history: saved.history } : null
      })
    await button('设置').click()
    await expect(prefs.getByText(remember ? /已勾选「保持登录」/ : /未勾选「保持登录」/)).toBeVisible()
    const png = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 20
      const context = canvas.getContext('2d')!
      context.fillStyle = '#dbac54'
      context.fillRect(0, 0, 20, 20)
      return canvas.toDataURL().split(',')[1]
    })
    await prefs
      .locator('input[type=file]')
      .setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') })
    await expect(avatar).toBeVisible()
    await button('通用设置').click()
    await expect(history).toBeEnabled()
    await history.check()
    await expect(prefs.getByText(remember ? /本机会记住此开关/ : /此开关仅本次登录有效/)).toBeVisible()
    await expect.poll(vault).toEqual(remember ? { avatar: false, history: true } : null)
    await button('完成').click()
    await expect.poll(vault).toEqual(remember ? { avatar: true, history: true } : null)
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('weavora')!))).toMatchObject({
      avatar: '',
      history: false,
    })
    if (remember) {
      await page.reload()
      await expect(button('好友')).toBeVisible()
    }
    await button('设置').click()
    await expect(avatar).toBeVisible()
    await button('通用设置').click()
    await expect(history).toBeChecked()
    await button('返回').click()
    await page.locator('.club-profile').click()
    // A temporary login has no vault entry even before logout. Wait for
    // the server acknowledgement before tearing down its HTTP listener.
    const signedOut = page.waitForResponse('**/v1/account/logout')
    await button('退出登录').click()
    expect((await signedOut).status()).toBe(200)
    await expect(button('登录')).toBeVisible()
    await expect.poll(vault).toBeNull()
  })
}
