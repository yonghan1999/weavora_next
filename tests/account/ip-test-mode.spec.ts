import { enterTools as tools, expectLoginSite, expectPrivateUi } from '../fixtures/developerFixture'
import { connectVoice } from '../fixtures/squadFixture'
import { expect, type Page } from '@playwright/test'
import { test, testPassword } from '../fixtures/clubServer'
import { audit } from '../fixtures/uiAudit'

const host = '101.42.1.164:18080'
const center = 'ws://' + host + '/ws'
const api = 'http://' + host + '/v1/ip-test/'
const email = 'tester@example.test'
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const mode = (page: Page) => page.getByRole('checkbox', { name: /IP 测试模式/ })

async function useIP(page: Page) {
  await tools(page)
  await expect(page.getByLabel('测试服务器 IP 和端口')).toHaveValue(host)
  await button(page, '切换到测试服务器').click()
  await button(page, '确认切换').click()
  await expectLoginSite(page, host)
}

async function sameLogin(page: Page) {
  await expect(mode(page)).toHaveCount(0)
  await expect(page.getByText('欢迎回来', { exact: true })).toBeVisible()
  await expect(button(page, '注册账号')).toBeVisible()
  await expect(page.getByLabel('密码', { exact: true })).toBeVisible()
  await expect(page.getByLabel('邮箱验证码')).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: /保持登录/ })).toBeVisible()
  await expect(button(page, '忘记密码？')).toBeVisible()
  await expect(button(page, '登录')).toBeVisible()
}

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
      const module = '/src/account/account.ts'
      const {
        login,
        loginCode,
        ipTestServer,
        parseRoomInvite,
        roomInvite,
        ServiceError,
      }: typeof import('../../src/account/account') = await import(module)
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
            await loginCode(server, email, 'register')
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

test('switching in settings clears drafts, preserves the common form, and rejects cross-site invitations', async ({
  page,
}) => {
  const unexpected = await isolate(page)
  await page.goto('/')
  await sameLogin(page)
  const password = page.getByLabel('密码', { exact: true })
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await password.fill(testPassword)
  await page.getByRole('checkbox', { name: /保持登录/ }).check()
  await useIP(page)
  await sameLogin(page)
  await expect(page.getByLabel('邮箱', { exact: true })).toHaveValue('')
  await expect(password).toHaveValue('')
  await expect(page.getByRole('checkbox', { name: /保持登录/ })).not.toBeChecked()
  await page.reload()
  await expectLoginSite(page, host)
  await page.getByText('粘贴房间邀请', { exact: true }).click()
  await page.getByLabel('房间号或邀请').fill(host.replace('18080', '18081') + '#room=' + 'b'.repeat(32))
  await button(page, '加入').click()
  await expect(page.getByRole('dialog', { name: '确认邀请来源' })).toContainText('其他服务器')
  await expect(page.getByLabel('密码', { exact: true })).toHaveCount(0)
  await button(page, '取消').click()
  await button(page, '注册账号').click()
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await page.getByLabel('邮箱验证码').fill('123456')
  await password.fill(testPassword)
  await page.getByLabel('确认密码', { exact: true }).fill(testPassword)
  await tools(page)
  await button(page, '返回官方服务器').click()
  await button(page, '确认切换').click()
  await sameLogin(page)
  await expectLoginSite(page, 'api.weavora.nullptr.work')
  await expect(password).toHaveValue('')
  await expect(page.getByLabel('邮箱', { exact: true })).toHaveValue('')
  expect(unexpected).toEqual([])
})

test('login, registration and reset use identical layout and actions on both sites', async ({ page }) => {
  const unexpected = await isolate(page)
  await page.goto('/')
  for (const [width, height] of [
    [760, 520],
    [861, 600],
    [960, 640],
    [1394, 922],
  ]) {
    await page.setViewportSize({ width, height })
    const compare = async () => {
      const snapshots = []
      for (const action of ['', '注册账号', '忘记密码？']) {
        if (action) await button(page, action).click()
        await expectPrivateUi(page, host, 'api.weavora.nullptr.work')
        const form = page.locator('.account-login')
        snapshots.push(
          await form.evaluate((el) => [
            el.textContent,
            ...Array.from(el.querySelectorAll('input,button,h1,label')).map((control) => {
              const { x, y, width, height } = control.getBoundingClientRect()
              return [control.tagName, control.textContent, x, y, width, height]
            }),
          ]),
        )
        if (action) await button(page, '返回登录').click()
      }
      return snapshots
    }
    const domain = await compare()
    await useIP(page)
    expect(await compare()).toEqual(domain)
    await tools(page)
    await button(page, '返回官方服务器').click()
    await button(page, '确认切换').click()
  }
  await useIP(page)
  await page.setViewportSize({ width: 760, height: 520 })
  await page.locator('header select').selectOption('en')
  await expect(button(page, 'Create account')).toBeVisible()
  await expect(page.getByLabel('Password', { exact: true })).toBeVisible()
  await audit(page, 'ip-login-en')
  await button(page, 'Create account').click()
  await expect(page.getByLabel('Confirm password', { exact: true })).toBeVisible()
  await audit(page, 'ip-register-en')
  expect(unexpected).toEqual([])
})

test('pre-login checks require five taps, respect cancellation and copy only status fields', async ({
  page,
}) => {
  const unexpected = await isolate(page)
  const replies = { 'account/me': 401, 'account/status': 401, 'rooms/list': 401, 'social/list': 503 }
  let mail = false
  let bodyCount = 0
  await page.route('http://' + host + '/v1/nodes', async (route) => {
    await route.fulfill({
      json: { nodes: [{ url: center, official: true }] },
      headers: { 'Access-Control-Allow-Origin': '*' },
    })
  })
  for (const path of Object.keys(replies)) {
    await page.route(api + path, async (route) => {
      const request = route.request()
      expect(request.postData()).toBe('{}')
      expect(request.headers().authorization).toBeUndefined()
      bodyCount++
      const status = replies[path as keyof typeof replies]
      await route.fulfill({
        status,
        json:
          status === 200
            ? { login: 'password', rememberDays: 30, mailConfigured: mail }
            : { error: status === 401 ? 'unauthorized' : email },
        headers: { 'Access-Control-Allow-Origin': '*' },
      })
    })
  }
  await page.goto('/')
  await useIP(page)
  await page.getByTitle('设置', { exact: true }).click()
  await page.locator('.app-version').click({ clickCount: 4 })
  await expect(page.locator('.sqDev')).toHaveCount(0)
  await page.locator('.app-version').click()
  await expect(button(page, '进入开发模式')).toBeVisible()
  await expectPrivateUi(page, host)
  await button(page, '进入开发模式').click()
  await expect(page.locator('.sqDev')).toContainText('未加密')
  await expect(page.locator('.sqDev')).toContainText(host)
  await expect(page.locator('.sqDev')).toContainText('未登录')
  expect(bodyCount).toBe(0)
  await button(page, '检测主站').click()
  await expect(page.locator('.site-result')).toHaveCount(5)
  await expect(page.locator('.site-result').filter({ hasText: '注册与发信配置' })).toContainText('请更新主站')
  await expect(page.locator('.site-result').filter({ hasText: '好友接口' })).toContainText('503')
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (s: string) => (sessionStorage.testCopy = s) },
    })
  })
  await button(page, '复制检测结果').click()
  const report = await page.evaluate(() => sessionStorage.testCopy)
  expect(report).not.toContain(host)
  expect(report).not.toContain(email)
  expect(JSON.parse(report).results.map((r: { ok: boolean }) => r.ok)).toEqual([
    true,
    true,
    false,
    true,
    false,
  ])
  replies['account/status'] = 200
  await button(page, '检测主站').click()
  await expect(page.locator('.site-result').filter({ hasText: '注册与发信配置' })).toContainText('未配置发信')
  mail = true
  replies['social/list'] = 401
  await button(page, '检测主站').click()
  await expect(page.locator('.site-result').filter({ hasText: '正常' })).toHaveCount(5)
  expect(bodyCount).toBe(12)
  await page.route(
    api + 'account/status',
    (route) =>
      route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<html>Unsupported</html>',
        headers: { 'Access-Control-Allow-Origin': '*' },
      }),
    { times: 1 },
  )
  replies['rooms/list'] = 200
  await button(page, '检测主站').click()
  for (const label of ['注册与发信配置', '房间接口'])
    await expect(page.locator('.site-result').filter({ hasText: label })).toContainText('响应格式无效')
  await button(page, '复制检测结果').click()
  const malformed = await page.evaluate(() => sessionStorage.testCopy)
  expect(malformed).not.toContain('Unsupported')
  expect(
    JSON.parse(malformed).results.filter((row: { issue?: string }) => row.issue === 'invalid'),
  ).toHaveLength(2)
  await button(page, '关闭开发模式').click()
  await expect(page.locator('.sqDev')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await sameLogin(page)
  expect(unexpected).toEqual([])
})

test('a prefilled test address stays inactive until confirmation and a custom choice survives restart', async ({
  page,
}) => {
  const unexpected = await isolate(page)
  const official = 'api.weavora.nullptr.work'
  const other = '101.42.1.164:18081'
  const edit = page.getByLabel('测试服务器 IP 和端口')
  await page.goto('/')
  await page.setViewportSize({ width: 760, height: 520 })
  await expectPrivateUi(page, host, other, official)
  await tools(page)
  await expect(page.locator('.dev-host')).toHaveText(official)
  await expect(edit).toHaveValue(host)
  await edit.fill(other)
  await button(page, '切换到测试服务器').click()
  await button(page, '取消').click()
  await page.keyboard.press('Escape')
  await page.reload()
  await expectPrivateUi(page, host, other, official)
  await tools(page)
  await expect(page.locator('.dev-host')).toHaveText(official)
  await expect(edit).toHaveValue(host)
  await edit.fill(other)
  await button(page, '切换到测试服务器').click()
  await button(page, '确认切换').click()
  await expectPrivateUi(page, host, other, official)
  await page.reload()
  await tools(page)
  await expect(page.locator('.dev-host')).toHaveText(other)
  await expect(edit).toHaveValue(other)
  await expect(button(page, '切换到测试服务器')).toBeDisabled()
  await button(page, '返回官方服务器').click()
  await button(page, '确认切换').click()
  await expectLoginSite(page, official)
  expect(unexpected).toEqual([])
})

test('private addresses are editable only in confirmed developer mode and never appear on login', async ({
  page,
}) => {
  const unexpected = await isolate(page)
  await page.goto('/')
  await page.setViewportSize({ width: 760, height: 520 })
  await expectPrivateUi(page, host, 'api.weavora.nullptr.work')
  await tools(page)
  await page.getByLabel('连接方式', { exact: true }).selectOption('secure')
  const address = page.getByLabel('主站域名或 IP')
  for (const malformed of ['join.example.org/wrong', 'http://' + host, '127.0.0.1:9090']) {
    await address.fill(malformed)
    await expect(address).toHaveAttribute('aria-invalid', 'true')
    await expect(page.getByRole('alert')).toContainText('请填写有效的主站')
    await expect(button(page, '切换到私人服务器')).toBeDisabled()
  }
  await address.fill('secure.example.org')
  await button(page, '切换到私人服务器').click()
  await expect(page.locator('.dev-confirm')).toBeInViewport()
  await button(page, '确认切换').click()
  await expectLoginSite(page, 'secure.example.org')
  await button(page, '注册账号').click()
  await expectPrivateUi(page, 'secure.example.org')
  expect(unexpected).toEqual([])
})

test('developer mode ignores scattered taps and key repeats and relocks on cancel, timeout and close', async ({
  page,
}) => {
  const unexpected = await isolate(page)
  await page.clock.install()
  await page.goto('/')
  const open = () => page.getByTitle('设置', { exact: true }).click()
  const version = page.locator('.app-version')
  const confirm = button(page, '进入开发模式')
  await open()
  await version.click({ clickCount: 4 })
  await page.clock.fastForward(3100)
  await version.click()
  await expect(confirm).toHaveCount(0)
  for (let i = 0; i < 8; i++) await version.dispatchEvent('keydown', { key: 'Enter', repeat: true })
  await expect(confirm).toHaveCount(0)
  await version.click({ clickCount: 4 })
  await expect(confirm).toBeVisible()
  await expectPrivateUi(page, 'api.weavora.nullptr.work')
  await expect(button(page, '取消')).toBeFocused()
  await button(page, '取消').click()
  await version.click()
  await expect(confirm).toHaveCount(0)
  await version.click({ clickCount: 4 })
  await page.clock.fastForward(12500)
  await expect(confirm).toHaveCount(0)
  await version.click({ clickCount: 5 })
  await confirm.click()
  await expect(page.locator('.dev-host')).toHaveText('api.weavora.nullptr.work')
  await page.keyboard.press('Escape')
  await open()
  await expectPrivateUi(page, 'api.weavora.nullptr.work')
  await page.reload()
  await open()
  await expectPrivateUi(page, 'api.weavora.nullptr.work')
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
  await expect(mode(page)).toHaveCount(0)
  await expectLoginSite(page, 'api.weavora.nullptr.work')
  await useIP(page)
  await button(page, '注册账号').click()
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await button(page, '获取验证码').click()
  await expect(page.getByRole('alert')).toContainText('此服务暂时不可用')
  await button(page, '获取验证码').click()
  await expect(page.getByRole('alert')).toContainText('暂时无法连接')
  expect(requests).toBe(2)
  expect(unexpected).toEqual([])
})

test('a saved HTTPS session never sends credentials to a pasted test invitation', async ({ page, club }) => {
  const unexpected = await isolate(page)
  await club.register(page, email, '蓝天', true)
  await button(page, '加入小队').click()
  await page.getByLabel('房间号或邀请').fill(center + '#room=' + 'a'.repeat(32))
  await expect(page.getByRole('alert')).toContainText('其他服务器')
  await expect(button(page, '确认加入')).toBeDisabled()
  await Promise.all([
    page.waitForResponse('https://join.example.org/v1/rooms/list'),
    page.waitForResponse('https://join.example.org/v1/social/list'),
    page.reload(),
  ])
  await expect(page.locator('.club-profile')).toContainText('蓝天')
  expect(unexpected).toEqual([])
})

async function signIn(p: Page, code: (email: string) => Promise<string>, address: string, nickname: string) {
  await expect(mode(p)).toHaveCount(0)
  await button(p, '注册账号').click()
  await p.getByLabel('密码', { exact: true }).fill(testPassword)
  await p.getByLabel('确认密码', { exact: true }).fill(testPassword)
  await p.getByLabel('邮箱', { exact: true }).fill(address)
  await button(p, '获取验证码').click()
  await expect(p.getByRole('button', { name: /秒后重发/ })).toBeVisible()
  await p.getByLabel('邮箱验证码').fill(await code(address))
  await p.getByLabel('昵称（可选）').fill(nickname)
  const request = p.waitForRequest(api + 'account/register')
  await button(p, '注册并登录').click()
  const payload = (await request).postDataJSON()
  expect(payload.remember).toBe(false)
  expect(payload).not.toHaveProperty('password')
  expect(JSON.stringify(payload).includes(testPassword)).toBe(false)
  expect(payload.testCredential).toMatch(/^[0-9a-f]{64}$/)
  await expect(p.locator('.club-profile')).toContainText(nickname)
  await expect(p.locator('.ip-test-badge')).toHaveCount(0)
  expect(await p.evaluate(() => localStorage.getItem('weavora.remember'))).toBeNull()
}

test('test logins on the selected IP support friends, direct invites and WebRTC without persisting credentials', async ({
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
      await useIP(p)
    }),
  )
  await signIn(page, club.code, email, '夏夜')
  await button(page, '加入小队').click()
  await page.getByLabel('房间号或邀请').fill(host.replace('18080', '18081') + '#room=' + 'b'.repeat(32))
  await expect(page.getByRole('alert')).toContainText('其他服务器')
  await expect(button(page, '确认加入')).toBeDisabled()
  await page.keyboard.press('Escape')
  const saved = page.waitForResponse(api + 'rooms/publish')
  await button(page, '创建小队').click()
  await page.getByLabel('小队名称').fill('约战')
  await button(page, '创建并进入').click()
  await connectVoice(page, '约战', false)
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
  await expect(button(guest, '匿名登录')).toHaveCount(0)
  await guest.getByText('粘贴房间邀请', { exact: true }).click()
  await guest.getByLabel('房间号或邀请').fill(invite)
  await button(guest, '加入').click()
  await expect(guest.getByLabel('邮箱', { exact: true })).toBeEnabled()
  await expect(guest.getByLabel('密码', { exact: true })).toBeVisible()
  await signIn(guest, club.code, 'other@example.test', '青山')
  await button(guest, '扫描邀请').click()
  await guest.locator('dialog input[type=file]').setInputFiles({
    name: 'room.png',
    mimeType: 'image/png',
    buffer: Buffer.from(image!.split(',')[1], 'base64'),
  })
  await expect(guest.getByLabel('房间号或邀请')).toHaveValue(invite)
  // Hold back the host's roster renewal. A new member must still be able
  // to join immediately, and inspecting the member should refresh it.
  let missRenewal = true
  await page.route(api + 'rooms/renew', (route) =>
    missRenewal ? route.abort('connectionfailed') : route.fallback(),
  )
  await button(guest, '确认加入').click()
  await expect(guest.getByLabel('大厅消息')).toBeVisible()
  await expect(guest.locator('.sqDock')).toHaveCount(0)
  await expect(page.locator('.sqReview')).toHaveCount(0)
  await connectVoice(guest, '约战', true)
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
  await page.getByTitle('小队首页').click()
  await expect(page.locator('.club-item')).toContainText('约战')
  await page.locator('.club-profile').click()
  const revoke = page.waitForResponse(api + 'account/logout')
  await button(page, '退出登录').click()
  expect((await revoke).ok()).toBe(true)
  await expect(mode(page)).toHaveCount(0)
  await guest.reload()
  await expect(button(guest, '登录')).toBeVisible()
  expect(unexpected.flat()).toEqual([])
  await guest.close()
})

test('test registration, remembered login after restart, password-only login and reset use isolated credentials', async ({
  page,
  club,
}) => {
  test.setTimeout(70000)
  const unexpected = await isolate(page)
  await club.attach(page, center)
  await page.goto('/')
  await useIP(page)
  const payloads: string[] = []
  page.on('request', (r) => {
    if (r.url().startsWith(api + 'account/')) payloads.push(r.postData() ?? '')
  })
  const profile = page.locator('.club-profile')
  const logout = async () => {
    await profile.click()
    await button(page, '退出登录').click()
    await sameLogin(page)
  }
  await page.evaluate(() => localStorage.setItem('weavora.remember', 'unrelated-secure-receipt'))
  await club.submitRegistration(page, email, '山海', true)
  await expect(profile).toContainText('山海')
  expect(await page.evaluate(() => localStorage.getItem('weavora.remember'))).toBe('unrelated-secure-receipt')
  expect(await page.evaluate(() => !!localStorage.getItem('weavora.remember.test'))).toBe(true)
  const network = page.getByTitle('网络设置', { exact: true })
  const assist = page.getByRole('switch', { name: '联机辅助' })
  await network.click()
  const enabled = !(await assist.isChecked())
  await assist.setChecked(enabled)
  await button(page, '完成').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await club.restart(async () => {})
  await page.reload()
  await expect(profile).toContainText('山海')
  await network.click()
  await expect(assist).toBeChecked({ checked: enabled })
  await assist.setChecked(!enabled)
  await button(page, '完成').click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.reload()
  await expect(profile).toContainText('山海')
  await network.click()
  await expect(assist).toBeChecked({ checked: !enabled })
  await button(page, '完成').click()
  await logout()
  expect(await page.evaluate(() => localStorage.getItem('weavora.remember'))).toBe('unrelated-secure-receipt')
  expect(await page.evaluate(() => localStorage.getItem('weavora.remember.test'))).toBeNull()
  const login = async (password: string) => {
    await page.getByLabel('邮箱', { exact: true }).fill(email)
    await page.getByLabel('密码', { exact: true }).fill(password)
    await button(page, '登录').click()
  }
  await login(testPassword)
  await expect(profile).toContainText('山海')
  await logout()
  await button(page, '忘记密码？').click()
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await button(page, '获取验证码').click()
  await page.getByLabel('邮箱验证码').fill(await club.code(email, 'reset'))
  const replacement = 'Isolated second password!'
  await page.getByLabel('密码', { exact: true }).fill(replacement)
  await button(page, '重设密码并登录').click()
  await expect(profile).toContainText('山海')
  await logout()
  await login(testPassword)
  await expect(page.getByRole('alert')).toBeVisible()
  await login(replacement)
  await expect(profile).toContainText('山海')
  await logout()
  await page.reload()
  await sameLogin(page)
  const requests = payloads.map((x) => JSON.parse(x))
  expect(requests.filter((x) => x.purpose).map((x) => x.purpose)).toEqual(['register', 'reset'])
  expect(payloads.some((s) => s.includes(testPassword) || s.includes(replacement))).toBe(false)
  expect(requests.filter((x) => x.testCredential).every((x) => !('password' in x))).toBe(true)
  expect(unexpected).toEqual([])
})
