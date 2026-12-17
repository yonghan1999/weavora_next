import { expect, test } from '@playwright/test'

test('close to tray is independent of minimize, follows language changes and allows an explicit quit', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  const key = 'd'.repeat(64)
  await page.addInitScript(() => {
    localStorage.weavora ??= JSON.stringify({ name: 'Alex', stun: '', tray: false })
  })
  const actions: string[] = []
  let settings: unknown
  await page.route('**/desktop/*', (route) => {
    const request = route.request()
    expect(request.headers().authorization).toBe('Bearer ' + key)
    const path = new URL(request.url()).pathname
    if (path === '/desktop/settings') settings = request.postDataJSON()
    else if (path !== '/desktop/invite') actions.push(path)
    return route.fulfill({ status: 204 })
  })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const open = () => page.goto('/#native=' + key)
  await open()
  await expect.poll(() => settings).toMatchObject({ tray: false, closeToTray: true, language: 'zh-CN' })
  await page.locator('header select').selectOption('en')
  await expect.poll(() => settings).toMatchObject({ language: 'en' })
  await expect(button('Hide to system tray')).toHaveAttribute('title', 'Hide to system tray')
  await button('Minimize').click()
  await expect.poll(() => actions).toEqual(['/desktop/minimize'])
  await button('Settings').click()
  await button('General').click()
  const prefs = page.locator('.prefs')
  const minimize = prefs.getByRole('switch', { name: 'Minimize to system tray' })
  const hide = prefs.getByRole('switch', { name: /when closing the main window/ })
  await expect(minimize).not.toBeChecked()
  await expect(hide).toBeChecked()
  await expect(prefs).toContainText('screen sharing continues')
  expect(await prefs.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await minimize.check()
  await expect.poll(() => settings).toMatchObject({ tray: true, closeToTray: true })
  await hide.uncheck()
  await expect.poll(() => settings).toMatchObject({ tray: true, closeToTray: false })
  await expect(prefs).toContainText('quits Weavora Lite')
  await page.keyboard.press('Escape')
  await page.goto('/mark.svg')
  settings = undefined
  await open()
  await expect.poll(() => settings).toMatchObject({ tray: true, closeToTray: false, language: 'en' })
  await expect(button('Quit Weavora Lite')).toBeVisible()
  await button('Settings').click()
  await button('General').click()
  await hide.check()
  const quit = prefs.getByRole('button', { name: 'Quit Weavora Lite' })
  await expect(quit).toBeInViewport({ ratio: 1 })
  await quit.click()
  await expect.poll(() => actions).toEqual(['/desktop/minimize', '/desktop/quit'])
  await page.evaluate(() => window.dispatchEvent(new Event('weavora-close')))
  await expect.poll(() => actions).toEqual(['/desktop/minimize', '/desktop/quit', '/desktop/close'])
})

test('local failures use the UI language and never treat room or device data as translation keys', async ({
  page,
}) => {
  await page.route('**/native-errors', (r) =>
    r.fulfill({ contentType: 'text/html', body: '<title>Native</title>' }),
  )
  await page.route('**/desktop/settings', (r) =>
    r.fulfill({
      status: 503,
      body: 'The system tray is unavailable.\nA global mute shortcut is already in use.\n',
    }),
  )
  await page.route('**/game/test', (r) =>
    r.fulfill({
      status: 409,
      body: '请先开启游戏联机。若已开启，请关闭后再试。仍无法测试时，请检查 UDP 45320 端口是否被占用\n',
    }),
  )
  await page.route('**/lan/state', (r) =>
    r.fulfill({
      json: {
        local: '',
        addresses: [],
        rooms: [{ name: '系统托盘不可用', address: '10.0.0.2', invite: 'test' }],
        warning: '找不到附近的房间，请粘贴邀请加入',
      },
    }),
  )
  await page.route('**/lan/publish', (r) => r.fulfill({ status: 400, body: '找不到凭证 game-secret' }))
  const errors = [
    '无法设置游戏地址：操作失败 device-secret',
    '游戏地址与现有网络冲突，请房主重建房间以更换地址',
  ]
  await page.routeWebSocket(/\/game\?ip=/, async (ws) => {
    ws.send(errors.shift()!)
    await ws.close()
  })
  await page.goto('/native-errors#native=' + 'a'.repeat(64))
  const values = await page.evaluate(async () => {
    const api = '/src/platform.ts'
    const locales = '/src/i18n.ts'
    const { post, GameLink }: typeof import('../src/platform') = await import(api)
    const { setLanguage, t }: typeof import('../src/i18n') = await import(locales)
    async function message(path: string) {
      return post(path).then(
        () => '',
        (error: Error) => error.message,
      )
    }
    function game() {
      return new Promise<string | undefined>(
        (resolve) =>
          new GameLink({} as import('../src/contract').RoomEngine, '10.1.2.3', (_, error) => resolve(error)),
      )
    }
    setLanguage('zh-CN')
    const settings = await message('desktop/settings')
    setLanguage('en')
    const lan = await post<import('../src/platform').LAN>('lan/state')
    return {
      settings,
      name: lan.rooms[0].name,
      warning: t(lan.warning),
      probe: await message('game/test'),
      fallback: await message('lan/publish'),
      setup: await game(),
      conflict: await game(),
    }
  })
  expect(values.settings).toBe('系统托盘不可用\n全局静音快捷键已被占用')
  expect(values.name).toBe('系统托盘不可用')
  expect(values.warning).toContain('Paste an invite')
  expect(values.probe).toContain('UDP port 45320')
  expect(values.fallback).toContain('your device')
  expect(values.setup).toBe('Can’t assign a game address.')
  expect(values.conflict).toContain('conflicts with another network')
  expect(JSON.stringify(values)).not.toContain('secret')
})

test('game setup guide works in a compact desktop window without requesting authorization', async ({
  page,
}) => {
  await page.setViewportSize({ width: 760, height: 520 })
  await page.addInitScript(() => {
    localStorage.setItem('weavora', JSON.stringify({ name: 'Game Host', lanMode: true, stun: '' }))
  })
  await page.route('**/desktop/**', (r) => r.fulfill({ status: 204 }))
  await page.route('**/lan/**', (r) =>
    r.fulfill({ json: { local: '', addresses: [], rooms: [], warning: '' } }),
  )
  let attempts = 0
  await page.routeWebSocket(/\/game\?ip=/, () => {
    attempts++
  })
  await page.goto('/#native=' + 'b'.repeat(64))
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('创建房间').click()
  await button('创建并进入').click()
  await button('游戏联机').click()
  const modal = page.getByRole('dialog')
  const guide = modal.locator('.game-guide')
  await expect(guide.locator('ol')).toBeHidden()
  await guide.getByText('怎样加入队友的游戏？').click()
  await expect(guide).toContainText('测试联机')
  await expect(guide.locator('code')).toHaveText('10.20.30.2:54321')
  await page.evaluate(async () => {
    const path = '/src/i18n.ts'
    const { setLanguage } = await import(path)
    setLanguage('en')
  })
  await expect(guide).toContainText('Test link')
  await expect(guide).toContainText('Keep the firewall on')
  await expect(guide).not.toContainText(/[\p{Script=Han}]/u)
  expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await guide.locator('summary').click()
  await expect(guide.locator('ol')).toBeHidden()
  await button('Allow and connect').scrollIntoViewIfNeeded()
  await expect(button('Allow and connect')).toBeInViewport()
  expect(attempts).toBe(0)
})
