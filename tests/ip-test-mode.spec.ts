import { expect, type Page } from '@playwright/test'
import { test, testPassword } from './clubServer'
import { audit } from './uiAudit'

const host = '101.42.1.164:18080'
const center = 'ws://' + host + '/ws'
const api = 'http://' + host + '/v1/ip-test/'
const email = 'tester@example.test'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const mode = (page: Page) => page.getByRole('checkbox', { name: /IP 测试模式/ })

// Register before the loopback fixtures. Any other request (including an
// automatic fallback to the default service) must fail without leaving CI.
async function isolate(page: Page) {
  const unexpected: string[] = []
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, (route) => {
    unexpected.push(new URL(route.request().url()).pathname)
    return route.abort()
  })
  await page.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:)/, (ws) => {
    unexpected.push(new URL(ws.url()).pathname)
    return ws.close()
  })
  return unexpected
}

test('only a canonical public numeric server can be used for a test login or pasted invitation', async ({
  page,
}) => {
  const unexpected = await isolate(page)
  await page.goto('/mark.svg')
  const checks = await page.evaluate(
    async ({ center, host, email }) => {
      const module = '/src/account.ts'
      const {
        login,
        loginCode,
        ipTestServer,
        parseRoomInvite,
        roomInvite,
        ServiceError,
      }: typeof import('../src/account') = await import(module)
      const invalid = [
        'ws://localhost:8080/ws',
        'ws://127.0.0.1/ws',
        'ws://192.168.0.1/ws',
        'ws://[::1]/ws',
        'ws://test.example.org/ws',
        'ws://0x08080808/ws',
        'ws://8.8.8.8:0/ws',
        'ws://8.8.8.8:65600/ws',
        'ws://user@' + host + '/ws',
        center + '?redirect=1',
        center + '/other',
      ]
      const invite = '#room=' + 'b'.repeat(32)
      const tlsCenter = 'wss://join.example.org:8443/ws'
      for (const target of [center, tlsCenter, 'wss://9.9.9.9/ws']) {
        const share = roomInvite(target, 'b'.repeat(32))
        if (
          !/^WVR\.[\w-]+$/.test(share) ||
          parseRoomInvite(share)?.center !== target ||
          parseRoomInvite(share + '!') ||
          parseRoomInvite(share.replace('WVR.', 'WVI.'))
        )
          throw Error('Unexpected room invite round trip')
      }
      const rejected = await Promise.all(
        [center, ...invalid.map((ipTest) => ({ ipTest }))].map(async (server) => {
          try {
            await loginCode(server, email, typeof server === 'string' ? 'register' : 'login')
            return false
          } catch (error) {
            return error instanceof ServiceError && error.code === 'tls_required'
          }
        }),
      )
      const unsafe = [
        login({ ipTest: center }, email, { action: 'login', password: 'This must stay local' }),
        login({ ipTest: center }, email, {
          action: 'register',
          password: 'This must stay local',
          name: '',
          code: '000000',
        }),
        login({ ipTest: center }, email, {
          action: 'reset',
          password: 'This must stay local',
          code: '000000',
        }),
      ]
      const blocked = await Promise.allSettled(unsafe)
      return {
        rejected: rejected.every(Boolean),
        noPlaintextPasswords: blocked.every(
          (result) =>
            result.status === 'rejected' &&
            result.reason instanceof ServiceError &&
            result.reason.code === 'tls_required',
        ),
        invalid: invalid.some((value) => ipTestServer(value) || parseRoomInvite(value + invite)),
        parsed: [host, center, 'http://' + host].map(ipTestServer),
        ipv6: ipTestServer('[2606:4700:4700::1111]:18080'),
        invited: [host, center, '[2606:4700:4700::1111]:18080'].map(
          (address) => parseRoomInvite(address + invite)?.center,
        ),
        unsafeShort: ['192.168.1.1', '127.1', '[::1]', 'user@' + host, 'test.example.org', host + '/ws'].some(
          (address) => parseRoomInvite(address + invite),
        ),
        insecureWebInvite: !!parseRoomInvite('http://' + host + '/' + invite),
      }
    },
    { center, host, email },
  )
  expect(checks).toEqual({
    rejected: true,
    noPlaintextPasswords: true,
    invalid: false,
    parsed: [center, center, center],
    ipv6: 'ws://[2606:4700:4700::1111]:18080/ws',
    invited: [center, center, 'ws://[2606:4700:4700::1111]:18080/ws'],
    unsafeShort: false,
    insecureWebInvite: false,
  })
  expect(unexpected).toEqual([])
})

test('changing the test destination or turning the switch off clears consent and credentials', async ({
  page,
}) => {
  const unexpected = await isolate(page)
  await page.goto('/')
  const password = page.getByLabel('密码', { exact: true })
  await expect(password).toHaveAttribute('autocomplete', 'current-password')
  await password.fill(testPassword)
  await page.getByText('使用其他主站', { exact: true }).click()
  await page.getByRole('checkbox', { name: '登录自己部署的主站' }).check()
  const destination = page.getByLabel(/主站域名/)
  await destination.fill('join.example.org')
  await expect(mode(page)).toHaveCount(0)
  await expect(password).toHaveValue('')
  await expect(password).toHaveAttribute('autocomplete', 'off')
  await password.fill(testPassword)
  await destination.fill(center)
  await expect(page.getByLabel('邮箱', { exact: true })).toBeDisabled()
  await expect(password).toHaveCount(0)
  await expect(button(page, '登录并进入大厅')).toBeDisabled()
  await destination.fill(host)
  await expect(password).toHaveValue('')
  await expect(mode(page)).not.toBeChecked()
  await mode(page).check()
  await expect(password).toHaveCount(0)
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await page.getByLabel('邮箱验证码').fill('123456')
  await mode(page).uncheck()
  await expect(page.getByLabel('邮箱', { exact: true })).toHaveValue('')
  await expect(page.getByLabel('邮箱验证码')).toHaveCount(0)
  await expect(password).toHaveValue('')
  await mode(page).check()
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await page.getByLabel('邮箱验证码').fill('123456')
  await destination.fill('101.42.1.164:18081')
  await expect(mode(page)).not.toBeChecked()
  await expect(page.getByLabel('邮箱', { exact: true })).toHaveValue('')
  await expect(page.getByLabel('邮箱验证码')).toHaveCount(0)
  await expect(password).toHaveValue('')
  await button(page, '登录').click()
  await expect(page.getByRole('alert')).toContainText('请检查邮箱地址')
  expect(unexpected).toEqual([])
})

test('English IP testing warns about plaintext on a compact screen and never downgrades HTTPS', async ({
  page,
}) => {
  const unexpected = await isolate(page)
  await page.setViewportSize({ width: 760, height: 520 })
  await page.addInitScript((center) => {
    localStorage.weavora = JSON.stringify({ center, theme: 'light', stun: '' })
  }, center)
  await page.goto('/')
  await page.locator('header select').selectOption('en')
  const option = page.getByRole('checkbox', { name: 'IP test mode' })
  await expect(option).not.toBeChecked()
  await expect(option).toHaveAccessibleDescription(/intercepted/)
  await page.route('https://api.weavora.nullptr.work/v1/account/login', (r) => r.abort())
  const secured = page.waitForRequest('https://api.weavora.nullptr.work/v1/account/login')
  await page.getByPlaceholder('name@example.com').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(testPassword)
  await button(page, 'Sign in').click()
  await secured
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(option).not.toBeChecked()
  await option.check()
  await expect(page.getByPlaceholder('name@example.com')).toHaveValue('')
  await expect(page.getByLabel('Password', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Unencrypted', { exact: true })).toBeVisible()
  await audit(page, 'ip-login-en')
  expect(unexpected).toEqual([])
})

test('the guest IP setting cannot opt in and a disabled server cannot redirect verification', async ({
  page,
}) => {
  const unexpected = await isolate(page)
  await page.addInitScript((center) => {
    localStorage.weavora = JSON.stringify({ center, ipTest: true, stun: '' })
  }, center)
  let requests = 0
  const headers = { 'Access-Control-Allow-Origin': '*' }
  await page.route(api + 'account/code', (route) => {
    expect(route.request().headers().authorization).toBeUndefined()
    return ++requests === 1
      ? route.fulfill({ status: 403, headers, json: { error: 'ip_test_disabled' } })
      : route.fulfill({
          status: 307,
          headers: { ...headers, location: 'http://101.42.1.164:18081/v1/ip-test/account/code' },
        })
  })
  await page.goto('/')
  await expect(mode(page)).not.toBeChecked()
  await mode(page).check()
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await button(page, '获取验证码').click()
  await expect(page.getByRole('alert')).toContainText('主站未开启 IP 测试模式')
  await button(page, '获取验证码').click()
  await expect(page.getByRole('alert')).toContainText('连不上测试主站')
  expect(requests).toBe(2)
  expect(unexpected).toEqual([])
})

test('a saved HTTPS session never sends credentials to a pasted test invitation', async ({ page, club }) => {
  const unexpected = await isolate(page)
  await club.register(page, email, '蓝天', true)
  await button(page, '加入房间').click()
  await page.getByLabel('房间号或邀请').fill(center + '#room=' + 'a'.repeat(32))
  await expect(page.getByRole('alert')).toContainText('其他主站')
  await expect(button(page, '申请加入')).toBeDisabled()
  await Promise.all([
    page.waitForResponse('https://join.example.org/v1/rooms/list'),
    page.waitForResponse('https://join.example.org/v1/social/list'),
    page.reload(),
  ])
  await expect(page.locator('.club-profile')).toContainText('蓝天')
  expect(unexpected).toEqual([])
})

async function signIn(p: Page, code: (email: string) => Promise<string>, address: string, nickname: string) {
  await expect(mode(p)).not.toBeChecked()
  await mode(p).check()
  await expect(p.getByLabel('密码', { exact: true })).toHaveCount(0)
  await expect(p.getByRole('checkbox', { name: /保持登录/, disabled: false })).toHaveCount(0)
  await p.getByLabel('邮箱', { exact: true }).fill(address)
  await button(p, '获取验证码').click()
  await expect(p.getByRole('button', { name: /秒后重发/ })).toBeVisible()
  await p.getByLabel('邮箱验证码').fill(await code(address))
  await p.getByLabel('昵称（可选）').fill(nickname)
  const request = p.waitForRequest(api + 'account/login')
  await button(p, '登录并进入大厅').click()
  const payload = (await request).postDataJSON()
  expect(payload.remember).toBe(false)
  expect(payload).not.toHaveProperty('password')
  await expect(p.locator('.club-profile')).toContainText(nickname)
  await expect(p.locator('.ip-test-badge')).toBeVisible()
  expect(await p.evaluate(() => localStorage.getItem('weavora.remember'))).toBeNull()
}

test('test logins on the selected IP support friends, room approval and WebRTC without persisting credentials', async ({
  page,
  browser,
  club,
}) => {
  test.setTimeout(75000)
  const guest = await browser.newPage({ locale: 'zh-CN' })
  const unexpected = await Promise.all([page, guest].map(isolate))
  await Promise.all(
    [page, guest].map(async (p) => {
      await club.attach(p, center)
      await p.goto('/')
    }),
  )
  await signIn(page, club.code, email, '夏夜')
  await button(page, '加入房间').click()
  await page.getByLabel('房间号或邀请').fill(host.replace('18080', '18081') + '#room=' + 'b'.repeat(32))
  await expect(page.getByRole('alert')).toContainText('其他主站')
  await expect(button(page, '申请加入')).toBeDisabled()
  await page.keyboard.press('Escape')
  const saved = page.waitForResponse(api + 'rooms/publish')
  await button(page, '创建房间').click()
  await page.getByLabel('房间名称').fill('约战')
  await button(page, '创建并进入').click()
  await expect(page.locator('.roomname h2')).toHaveText('约战')
  expect((await saved).ok()).toBe(true)
  await button(page, '邀请队友').click()
  await button(page, '生成邀请码').click()
  const link = page.getByLabel('房间邀请码', { exact: true })
  await expect(link).toHaveValue(/^WVR\.[\w-]+$/)
  const invite = await link.inputValue()
  expect(Buffer.from(invite.slice(4), 'base64url').toString()).toMatch(
    /^ws:\/\/101\.42\.1\.164:18080\/ws#room=[0-9a-f]{32}$/,
  )
  await expect(page.locator('dialog')).not.toContainText(host)
  await page.getByTitle('显示二维码').click()
  const image = await page.getByAltText('邀请二维码').getAttribute('src')
  expect(image).toMatch(/^data:image\/png;base64,/)
  await page.keyboard.press('Escape')
  await button(guest, '匿名登录').click()
  await guest.getByPlaceholder('输入你的昵称').fill('青山')
  await button(guest, '进入大厅').click()
  await guest.getByLabel('房间号或邀请').fill(invite)
  await button(guest, '加入').click()
  await expect(guest.getByLabel('邮箱', { exact: true })).toBeDisabled()
  await expect(button(guest, '获取验证码')).toBeDisabled()
  await signIn(guest, club.code, 'other@example.test', '青山')
  await button(guest, '扫描邀请').click()
  await guest.locator('dialog input[type=file]').setInputFiles({
    name: 'room.png',
    mimeType: 'image/png',
    buffer: Buffer.from(image!.split(',')[1], 'base64'),
  })
  await expect(guest.getByLabel('房间号或邀请')).toHaveValue(invite)
  await button(guest, '申请加入').click()
  await expect(guest.getByText('已提交申请')).toBeVisible()
  await page.locator('.club-manage').click()
  // Lose the host's approval refresh. Opening the member must recover
  // the verified account before the next 12-second periodic refresh.
  let missRenewal = true
  await page.route(api + 'rooms/renew', (route) =>
    missRenewal ? route.abort('connectionfailed') : route.fallback(),
  )
  await button(page, '同意').click()
  await expect(button(page, '同意')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await guest.locator('.club-item>.grow').filter({ hasText: '约战' }).click()
  await expect(guest.locator('.roomname h2')).toHaveText('约战', { timeout: 18000 })
  await expect(page.locator('.person')).toHaveCount(2)
  await guest.locator('.composer textarea').fill('准备好了')
  await guest.locator('.composer textarea').press('Enter')
  await expect(page.getByText('准备好了', { exact: true })).toBeVisible()
  missRenewal = false
  await page.locator('.person').filter({ hasText: '青山' }).locator('.avatar').click()
  await expect(button(page, '加好友')).toBeEnabled({ timeout: 5000 })
  const friend = page.waitForResponse(api + 'social/request')
  await button(page, '加好友').click()
  expect((await friend).ok()).toBe(true)
  await page.keyboard.press('Escape')
  await button(page, '离开房间').click()
  await button(page, '确认离开').click()
  await expect(page.locator('.club-item')).toContainText('约战')
  await page.locator('.club-profile').click()
  const revoke = page.waitForResponse(api + 'account/logout')
  await button(page, '退出登录').click()
  expect((await revoke).ok()).toBe(true)
  await expect(mode(page)).not.toBeChecked()
  await guest.reload()
  await expect(button(guest, '邮箱登录')).toBeVisible()
  expect(unexpected.flat()).toEqual([])
  await guest.close()
})

test('isolated IP sign-in clears a draft password and returns to HTTPS after logout', async ({
  page,
  club,
}) => {
  const unexpected = await isolate(page)
  await club.attach(page, center)
  await page.goto('/')
  const password = page.getByLabel('密码', { exact: true })
  await password.fill(testPassword)
  await signIn(page, club.code, email, '山海')
  await page.locator('.club-profile').click()
  const revoke = page.waitForResponse(api + 'account/logout')
  await button(page, '退出登录').click()
  expect((await revoke).ok()).toBe(true)
  await expect(mode(page)).not.toBeChecked()
  await expect(password).toHaveValue('')
  await expect(button(page, '登录')).toBeVisible()
  await expect(page.getByLabel('邮箱验证码')).toHaveCount(0)
  expect(unexpected).toEqual([])
})
