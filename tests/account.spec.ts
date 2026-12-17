import { expect, type Page } from '@playwright/test'
import { test, testPassword } from './clubServer'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const mail = 'taylor@example.test'
const player = 'Evening Star'
const center = 'https://join.example.org'
const loggedIn = (page: Page) => page.locator('.club-profile')
const hasLogin = (page: Page) =>
  page.evaluate(async () => {
    const path = '/src/loginVault.ts'
    return !!(await (await import(path)).loadLogin())
  })

test('registration verifies the mailbox once without storing credentials on a shared computer', async ({
  club,
  page,
}) => {
  const auth = page.waitForResponse('**/v1/account/register')
  await club.register(page, mail, player)
  const otp = await club.code(mail)
  const { token } = await (await auth).json()
  const codeWasUsed = await page.evaluate(
    async ({ email, code, url, password }) => {
      const response = await fetch(url + '/v1/account/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code, password }),
      })
      return (await response.json()).error === 'invalid_code'
    },
    { email: mail, code: otp, url: center, password: testPassword },
  )
  expect(codeWasUsed).toBe(true)
  expect(await hasLogin(page)).toBe(false)
  expect(
    await page.evaluate(
      (words) =>
        words.every(
          (word) =>
            ![JSON.stringify(localStorage), JSON.stringify(sessionStorage), location.href].some((text) =>
              text.includes(word),
            ),
        ),
      [mail, player, otp, token, testPassword],
    ),
  ).toBe(true)
  await page.reload()
  await expect(button(page, '登录')).toBeVisible()
  await expect(page.getByLabel('邮箱', { exact: true })).toHaveValue('')
  await expect(page.getByLabel('密码', { exact: true })).toHaveValue('')
})

async function signIn(page: Page, email: string, password: string) {
  await page.getByLabel('邮箱', { exact: true }).fill(email)
  await page.getByLabel('密码', { exact: true }).fill(password)
  await button(page, '登录').click()
}

test('everyday sign-in needs only email and password, including after a restart', async ({ club, page }) => {
  await club.register(page, mail, player)
  await loggedIn(page).click()
  const logout = page.waitForResponse('**/v1/account/logout')
  await button(page, '退出登录').click()
  expect((await logout).ok()).toBe(true)
  await expect(button(page, '登录')).toBeVisible()
  await club.restart(async () => {})
  const paths: string[] = []
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith('/v1/account/')) paths.push(path)
  })
  const password = page.getByLabel('密码', { exact: true })
  await expect(password).toHaveAttribute('type', 'password')
  // This fixture points at a private center, not the default service.
  await expect(password).toHaveAttribute('autocomplete', 'off')
  await expect(page.getByLabel('邮箱验证码')).toHaveCount(0)
  await expect(button(page, '获取验证码')).toHaveCount(0)
  await signIn(page, mail, 'Incorrect password')
  await expect(page.getByRole('alert')).toContainText('邮箱或密码不正确')
  await expect(password).toBeFocused()
  await expect(password).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByLabel('邮箱', { exact: true })).toHaveValue(mail)
  await password.fill(testPassword)
  const request = page.waitForRequest('**/v1/account/login')
  await password.press('Enter')
  expect(Object.keys((await request).postDataJSON()).sort()).toEqual([
    'device',
    'email',
    'password',
    'remember',
  ])
  await expect(loggedIn(page)).toContainText(player)
  expect(paths).toEqual(['/v1/account/login', '/v1/account/login'])
  expect(await hasLogin(page)).toBe(false)
})

test('verified password reset keeps the player, revokes the old device and replaces the password', async ({
  page,
  browser,
  club,
}) => {
  await club.register(page, mail, player, true)
  await loggedIn(page).click()
  const uid = await page.locator('.id-card code').innerText()
  await page.keyboard.press('Escape')
  const other = await browser.newPage({ locale: 'zh-CN' })
  try {
    await club.attach(other)
    await other.goto('/')
    const email = other.getByLabel('邮箱', { exact: true })
    await email.fill(mail)
    await other.getByLabel('密码', { exact: true }).fill('Old draft')
    await button(other, '忘记密码？').click()
    await expect(email).toHaveValue(mail)
    const password = other.locator('input[autocomplete="new-password"]')
    await expect(password).toHaveValue('')
    const next = 'Replacement 密码 42!'
    await password.fill(next)
    await button(other, '获取验证码').click()
    await other.getByLabel('邮箱验证码').fill(await club.code(mail, 'reset'))
    await button(other, '重设密码并登录').click()
    await expect(loggedIn(other)).toContainText(player)
    await loggedIn(other).click()
    await expect(other.locator('.id-card code')).toHaveText(uid)
    await expect(other.locator('.account-device')).toHaveCount(1)
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    await expect(button(page, '登录')).toBeVisible()
    await expect.poll(() => hasLogin(page)).toBe(false)
    await signIn(page, mail, testPassword)
    await expect(page.getByRole('alert')).toContainText('邮箱或密码不正确')
    await signIn(page, mail, next)
    await expect(loggedIn(page)).toContainText(player)
  } finally {
    await other.close()
  }
})

test('first password help verifies the mailbox before offering signup and never carries a password or code over', async ({
  page,
  club,
}) => {
  await club.attach(page)
  await page.goto('/')
  const password = page.getByLabel('密码', { exact: true })
  const email = page.getByLabel('邮箱', { exact: true })
  const otp = page.getByLabel('邮箱验证码')
  await email.fill(mail)
  await password.fill(testPassword)
  await button(page, '显示密码').click()
  await expect(password).toHaveAttribute('type', 'text')
  await button(page, '隐藏密码').click()
  await expect(password).toHaveAttribute('type', 'password')
  await button(page, '登录').click()
  await expect(page.getByRole('alert')).toContainText('邮箱或密码不正确')
  await button(page, '首次设置密码').click()
  await expect(email).toHaveValue(mail)
  await expect(password).toHaveValue('')
  await button(page, '获取验证码').click()
  await otp.fill(await club.code(mail, 'reset'))
  await password.fill(testPassword)
  await button(page, '重设密码并登录').click()
  await expect(page.getByRole('alert')).toContainText('这个邮箱尚未注册')
  await button(page, '注册账号').click()
  await expect(email).toHaveValue(mail)
  await expect(otp).toHaveValue('')
  await expect(password).toHaveValue('')
  await expect(button(page, '获取验证码')).toBeEnabled()
  await button(page, '获取验证码').click()
  await otp.fill(await club.code(mail))
  await password.fill('short')
  await button(page, '注册并登录').click()
  await expect(page.getByRole('alert')).toContainText('8 到 128')
  await expect(password).toBeFocused()
  await password.fill(testPassword)
  await button(page, '注册并登录').click()
  await expect(loggedIn(page)).toContainText('Player-')
})

test('remembered login is encrypted, pinned to one server and can be removed offline', async ({
  club,
  page,
}) => {
  await club.register(page, mail, player, true)
  expect(await hasLogin(page)).toBe(true)
  const vault = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open('weavora-login')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    const record = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const req = db.transaction('logins').objectStore('logins').get('active')
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    db.close()
    return (
      record.ciphertext instanceof ArrayBuffer &&
      record.key instanceof CryptoKey &&
      !record.key.extractable &&
      !Object.hasOwn(record, 'token') &&
      !Object.hasOwn(record, 'email') &&
      !Object.hasOwn(record, 'password')
    )
  })
  expect(vault).toBe(true)
  const otherRequests: string[] = []
  await page.route('https://other.example.org/**', (route) => {
    otherRequests.push(new URL(route.request().url()).pathname)
    return route.abort()
  })
  const switchSite = async (host: string) => {
    await page.evaluate((host) => {
      localStorage.weavora = JSON.stringify({
        ...JSON.parse(localStorage.weavora),
        center: 'wss://' + host + '/ws',
      })
    }, host)
    await page.reload()
  }
  await switchSite('other.example.org')
  await expect(button(page, '登录')).toBeVisible()
  expect(otherRequests).toHaveLength(0)
  await switchSite('join.example.org')
  await expect(loggedIn(page)).toContainText(player)
  await page.route('**/v1/account/logout', (route) => route.abort())
  await loggedIn(page).click()
  await button(page, '退出登录').click()
  await expect.poll(() => hasLogin(page)).toBe(false)
  await page.reload()
  await expect(button(page, '登录')).toBeVisible()
})

test('two email checks keep the player ID, old devices can be revoked, deletion requires confirmation', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage({ locale: 'zh-CN' })
  const next = 'river@example.test'
  await club.register(page, mail, player, true)
  await loggedIn(page).click()
  const uid = await page.locator('.id-card code').innerText()
  await button(page, '更换邮箱').click()
  await button(page, '获取验证码').first().click()
  await page.getByLabel('当前邮箱验证码').fill(await club.code(mail, 'change'))
  await page.getByLabel('新邮箱', { exact: true }).fill(next)
  await button(page, '获取验证码').last().click()
  await page.getByLabel('新邮箱验证码').fill(await club.code(next, 'new'))
  await button(page, '确认更换').click()
  await expect(page.locator('.id-card code')).toHaveText(uid)
  await expect(page.locator('.account-header')).toContainText(next)
  await club.attach(other)
  await other.goto('/')
  await signIn(other, next, testPassword)
  await expect(loggedIn(other)).toContainText(player)
  await other.locator('.club-profile').click()
  await expect(other.locator('.id-card code')).toHaveText(uid)
  await expect(other.locator('.account-device')).toHaveCount(2)
  await button(other, '退出设备').click()
  await expect(other.locator('.account-device')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await page.getByTitle('刷新房间').click()
  await expect(button(page, '登录')).toBeVisible()
  await expect.poll(() => hasLogin(page)).toBe(false)
  await button(other, '注销账号').click()
  await button(other, '获取验证码').click()
  await other.getByLabel('当前邮箱验证码').fill(await club.code(next, 'delete'))
  await expect(button(other, '永久注销')).toBeDisabled()
  await other.getByRole('checkbox', { name: '我了解此操作无法撤销' }).check()
  await button(other, '永久注销').click()
  await expect(button(other, '登录')).toBeVisible()
  await other.close()
})

test('an invite from another server does not switch the account or send network requests to it', async ({
  club,
  page,
}) => {
  let calls = 0
  await page.route('https://other.example.org/**', (route) => {
    calls++
    return route.abort()
  })
  await club.register(page, mail, player, true)
  await button(page, '加入房间').click()
  await page.getByLabel('房间号或邀请').fill('https://other.example.org/#room=' + 'a'.repeat(32))
  await expect(page.getByRole('alert')).toContainText('其他主站')
  await expect(button(page, '申请加入')).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.reload()
  await expect(loggedIn(page)).toContainText(player)
  expect(calls).toBe(0)
})

test('a late create response cannot open a room after dismissal', async ({ club, page }) => {
  await club.register(page, mail, player)
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/v1/rooms/create', async (route) => {
    await gate
    await route.fallback()
  })
  await button(page, '创建房间').click()
  await page.getByLabel('房间名称').fill('未进入')
  const sent = page.waitForRequest('**/v1/rooms/create')
  await button(page, '创建并进入').click()
  await sent
  await page.keyboard.press('Escape')
  await loggedIn(page).click()
  await expect(button(page, '退出登录')).toBeVisible()
  release()
  await expect(page.locator('.club-item')).toContainText('未进入')
  await expect(button(page, '退出登录')).toBeVisible()
  await expect(page.locator('.roomname')).toHaveCount(0)
})

function hold() {
  let release = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, gate }
}
test('private sign-in locks the destination and restores the guest LAN settings at sign-out', async ({
  club,
  page,
}) => {
  await club.attach(page)
  const guest = {
    name: 'Visitor',
    lanMode: true,
    stun: '',
    signalMode: 'off',
    center: 'wss://lan.example.org/ws',
  }
  await page.goto('/mark.svg')
  await page.evaluate((guest) => localStorage.setItem('weavora', JSON.stringify(guest)), guest)
  await page.goto('/')
  await button(page, '邮箱登录').click()
  const host = page.getByLabel('主站域名')
  await host.fill('join.example.org')
  const slow = hold()
  await page.route('**/v1/account/register', async (route) => {
    await slow.gate
    await route.fallback()
  })
  const sent = page.waitForRequest('**/v1/account/register')
  await club.submitRegistration(page, mail, player, true)
  expect((await sent).postDataJSON().remember).toBe(true)
  await expect(host).toHaveCount(0)
  await expect(page.locator('.login-server')).toContainText('join.example.org')
  await expect(button(page, '返回登录')).toBeDisabled()
  await expect(page.getByRole('checkbox', { name: /保持登录/ })).toBeDisabled()
  slow.release()
  await expect(loggedIn(page)).toContainText(player)
  await page.reload()
  await expect(loggedIn(page)).toContainText(player)
  await loggedIn(page).click()
  await button(page, '退出登录').click()
  await expect(button(page, '邮箱登录')).toBeVisible()
  expect(await page.evaluate(() => JSON.parse(localStorage.weavora))).toMatchObject(guest)
})

test('temporary mic permission never spills from a signed-in player to the next guest', async ({
  club,
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'weavora',
      JSON.stringify({ name: 'Visitor', muted: true, center: 'wss://join.example.org/ws', stun: '' }),
    )
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
    navigator.mediaDevices.getUserMedia = async (opts) => {
      if (opts?.audio) document.documentElement.dataset.opened = 'yes'
      return get(opts)
    }
  })
  await club.attach(page)
  await page.goto('/')
  await button(page, '邮箱登录').click()
  const request = page.waitForRequest('**/v1/account/register')
  await club.submitRegistration(page, mail, player)
  expect((await request).postDataJSON().remember).toBe(false)
  await button(page, '临时组队').click()
  const create = async () => {
    await button(page, '创建房间').click()
    await button(page, '创建并进入').click()
    await expect(page.getByTitle('打开麦克风')).toBeVisible()
  }
  await create()
  await page.getByTitle('打开麦克风').click()
  await expect(page.locator('html')).toHaveAttribute('data-opened', 'yes')
  await button(page, '离开房间').click()
  await button(page, '确认离开').click()
  await button(page, '返回我的房间').click()
  await loggedIn(page).click()
  await button(page, '退出登录').click()
  await expect(button(page, '邮箱登录')).toBeVisible()
  expect(await page.evaluate(() => JSON.parse(localStorage.weavora).muted)).toBe(true)
  await page.evaluate(() => delete document.documentElement.dataset.opened)
  await create()
  await expect(page.locator('html')).not.toHaveAttribute('data-opened', 'yes')
})

test('failed IndexedDB deletion plus an offline logout still blocks restore', async ({ club, page }) => {
  await club.register(page, mail, player, true)
  await page.route('**/v1/account/logout', (route) => route.abort())
  await loggedIn(page).click()
  await page.evaluate(() => {
    const original = IDBDatabase.prototype.transaction
    IDBDatabase.prototype.transaction = function (stores, mode, opts) {
      if (this.name === 'weavora-login' && mode === 'readwrite') throw new DOMException('Locked')
      return original.call(this, stores, mode, opts)
    }
  })
  await button(page, '退出登录').click()
  await expect(page.locator('.toast')).toContainText('本机登录信息清理失败')
  let restoreAttempts = 0
  page.on('request', (req) => {
    if (req.url().endsWith('/v1/account/me')) restoreAttempts++
  })
  await page.reload()
  await expect(button(page, '登录')).toBeVisible()
  expect(restoreAttempts).toBe(0)
})

test('cancelled encryption cannot overwrite a later sign-in on the same device', async ({ club, page }) => {
  await club.attach(page)
  // Open the modal from the guest lobby so Escape cancels the pending login.
  await page.goto('/mark.svg')
  await page.evaluate(() => {
    localStorage.weavora = JSON.stringify({ ...JSON.parse(localStorage.weavora), name: 'Guest' })
  })
  await page.goto('/')
  await page.evaluate(() => {
    const generate = crypto.subtle.generateKey.bind(crypto.subtle)
    const gate = new Promise<void>((resolve) =>
      window.addEventListener('unblock-secret', () => resolve(), { once: true }),
    )
    crypto.subtle.generateKey = (async (...args: Parameters<SubtleCrypto['generateKey']>) => {
      if (typeof args[0] === 'object' && args[0].name === 'AES-GCM' && !document.body.dataset.busy) {
        document.body.dataset.busy = 'yes'
        await gate
      }
      return generate(...args)
    }) as SubtleCrypto['generateKey']
  })
  await button(page, '邮箱登录').click()
  await club.submitRegistration(page, mail, player, true)
  await expect(page.locator('body')).toHaveAttribute('data-busy', 'yes')
  await page.keyboard.press('Escape')
  await button(page, '邮箱登录').click()
  await club.submitRegistration(page, 'cam@example.test', 'Cam', true)
  await expect(loggedIn(page)).toContainText('Cam')
  const revoked = page.waitForResponse('**/v1/account/logout')
  await page.evaluate(() => window.dispatchEvent(new Event('unblock-secret')))
  await revoked
  await page.reload()
  await expect(loggedIn(page)).toContainText('Cam')
})

test('hiding keeps all logins active and quitting revokes only temporary sessions before closing', async ({
  club,
  page,
}) => {
  await club.attach(page)
  const order: string[] = []
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname
    if (['/desktop/hide', '/desktop/quit', '/desktop/close', '/v1/account/logout'].includes(path))
      order.push(path)
  })
  await page.route('**/desktop/**', (r) => r.fulfill({ status: 204 }))
  for (const remember of [false, true]) {
    await page.goto('/?quit=1#native=' + 'b'.repeat(64))
    await club.submitRegistration(page, remember ? 'cam@example.test' : mail, player, remember)
    await expect(loggedIn(page)).toContainText(player)
    order.length = 0
    const hidden = page.waitForResponse('**/desktop/hide')
    await button(page, '收起到系统托盘').click()
    await hidden
    const refreshed = page.waitForResponse('**/v1/rooms/list')
    await page.getByTitle('刷新房间').click()
    expect((await refreshed).ok()).toBe(true)
    await expect(loggedIn(page)).toContainText(player)
    expect(order).toEqual(['/desktop/hide'])
    order.length = 0
    const closed = page.waitForResponse('**/desktop/close')
    await page.evaluate(() => window.dispatchEvent(new Event('weavora-close')))
    await closed
    expect(order).toEqual(remember ? ['/desktop/close'] : ['/v1/account/logout', '/desktop/close'])
  }
})

test('incomplete room data from a custom site offers retry without a blank screen', async ({
  club,
  page,
}) => {
  await club.attach(page)
  await page.route(
    '**/v1/rooms/list',
    (route) =>
      route.fulfill({ json: { rooms: [{ name: null }] }, headers: { 'Access-Control-Allow-Origin': '*' } }),
    { times: 1 },
  )
  await club.register(page, mail, player, true)
  await expect(page.getByRole('alert')).toContainText('主站返回的内容不完整')
  await button(page, '重试').click()
  await expect(page.locator('.club-empty')).toBeVisible()
})

test('revocation observed before the account deletion response still clears local chat', async ({
  club,
  page,
}) => {
  await club.register(page, mail, player, true)
  await loggedIn(page).click()
  const accountId = await page.locator('.id-card code').innerText()
  const history = (write = false) =>
    page.evaluate(
      async ({ user, write }) => {
        const path = '/src/chatHistory.ts'
        const { roomHistory }: typeof import('../src/chatHistory') = await import(path)
        const messages = write
          ? [
              {
                id: 'b'.repeat(22),
                from: 'c'.repeat(22),
                time: Date.now(),
                name: 'A',
                avatar: '',
                text: 'Test',
              },
            ]
          : undefined
        return (await roomHistory(['wss://join.example.org/ws', user, 'a'.repeat(32)], messages)).length
      },
      { user: accountId, write },
    )
  expect(await history(true)).toBe(1)
  await button(page, '注销账号').click()
  await button(page, '获取验证码').click()
  await page.getByLabel('当前邮箱验证码').fill(await club.code(mail, 'delete'))
  await page.getByRole('checkbox', { name: '我了解此操作无法撤销' }).check()
  const slow = hold()
  const headers = { 'Access-Control-Allow-Origin': '*' }
  await page.route('**/v1/account/delete', async (route) => {
    await slow.gate
    await route.fulfill({ json: { ok: true }, headers })
  })
  const sent = page.waitForRequest('**/v1/account/delete')
  await button(page, '永久注销').click()
  await sent
  await page.route('**/v1/rooms/list', (route) =>
    route.fulfill({ json: { error: 'unauthorized' }, status: 401, headers }),
  )
  const polled = page.waitForResponse('**/v1/rooms/list')
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await polled
  await expect(button(page, '永久注销')).toBeDisabled()
  slow.release()
  await expect(button(page, '登录')).toBeVisible()
  await expect.poll(() => history()).toBe(0)
  await expect(page.locator('.toast')).toContainText('账号已注销')
})

test('a private saved invite asks for its origin before collecting mail and never signs into a different site', async ({
  club,
  browser,
  page,
}) => {
  const owner = await browser.newPage({ locale: 'zh-CN' })
  await club.register(owner, 'lead@example.test', 'Leader')
  await button(owner, '创建房间').click()
  await button(owner, '创建并进入').click()
  await button(owner, '邀请队友').click()
  await button(owner, '生成邀请链接').click()
  const invite = await owner.getByLabel('房间邀请链接').inputValue()
  await club.attach(page)
  const visitor = { name: 'Visitor', center: 'wss://old.example.org/ws', stun: '' }
  await page.goto('/mark.svg')
  await page.evaluate((v) => localStorage.setItem('weavora', JSON.stringify(v)), visitor)
  const hosts: string[] = []
  page.on('request', (r) => {
    const url = new URL(r.url())
    if (url.pathname.startsWith('/v1/')) hosts.push(url.host)
  })
  await page.route('https://old.example.org/**', (r) => r.abort())
  await page.goto('/')
  const paste = page.locator('.paste input')
  async function open() {
    await paste.fill(invite)
    await paste.press('Enter')
    await expect(page.getByRole('dialog', { name: '确认邀请来源' })).toContainText('join.example.org')
    await expect(page.getByLabel('邮箱', { exact: true })).toHaveCount(0)
  }
  await open()
  await button(page, '取消').click()
  await open()
  expect(hosts).toEqual([])
  await button(page, '地址正确，继续登录').click()
  await expect(page.locator('.login-server')).toContainText('join.example.org')
  await expect(page.locator('.account-host')).toHaveCount(0)
  await club.submitRegistration(page, mail, player)
  await expect(page.getByRole('dialog').getByLabel('房间号或邀请')).toHaveValue(invite)
  await button(page, '申请加入').click()
  await expect(page.getByText('已提交申请')).toBeVisible()
  expect(new Set(hosts)).toEqual(new Set(['join.example.org']))
  expect(await page.evaluate(() => JSON.parse(localStorage.weavora))).toMatchObject(visitor)
  await owner.close()
})

test('a nickname draft is not published as a local guest identity after email sign in', async ({
  club,
  page,
}) => {
  await club.attach(page)
  await page.goto('/')
  await button(page, '匿名登录').click()
  await page.getByPlaceholder('输入你的昵称').fill('Unconfirmed')
  await button(page, '返回登录').click()
  await club.submitRegistration(page, mail, player)
  await loggedIn(page).click()
  await button(page, '退出登录').click()
  await expect(page.getByLabel('邮箱', { exact: true })).toHaveValue('')
  await expect(page.getByLabel('密码', { exact: true })).toHaveValue('')
  expect(await page.evaluate(() => localStorage.weavora)).not.toContain('Unconfirmed')
})

test('a delayed code receipt preserves autofill and the next focused field', async ({ club, page }) => {
  await club.attach(page)
  await page.goto('/')
  await button(page, '注册账号').click()
  await page.getByLabel('邮箱', { exact: true }).fill(mail)
  await page.getByLabel('密码', { exact: true }).fill(testPassword)
  const receipt = await page.evaluateHandle(() => {
    const original = window.fetch.bind(window)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    window.fetch = async (...args) => {
      const response = await original(...args)
      if (response.url.endsWith('/v1/account/code')) await gate
      return response
    }
    return () => {
      window.fetch = original
      release()
    }
  })
  await button(page, '获取验证码').click()
  const otp = await club.code(mail)
  const code = page.getByLabel('邮箱验证码')
  const nickname = page.getByLabel('昵称（可选）')
  await code.fill(otp)
  await nickname.fill(player)
  await receipt.evaluate((deliver) => deliver())
  await expect(page.getByRole('button', { name: /秒后重发/ })).toBeVisible()
  await expect(code).toHaveValue(otp)
  await expect(nickname).toBeFocused()
  await button(page, '注册并登录').click()
  await expect(loggedIn(page)).toContainText(player)
})
