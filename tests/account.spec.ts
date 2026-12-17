import { expect, type Page } from '@playwright/test'
import { test } from './clubServer'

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

test('one-time email verification and sign-in without storage on a shared computer', async ({
  club,
  page,
}) => {
  const auth = page.waitForResponse('**/v1/account/login')
  await club.login(page, mail, player)
  const otp = await club.code(mail)
  const { token } = await (await auth).json()
  const codeWasUsed = await page.evaluate(
    async ({ email, code, url }) => {
      const response = await fetch(url + '/v1/account/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, code }),
      })
      return (await response.json()).error === 'invalid_code'
    },
    { email: mail, code: otp, url: center },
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
      [mail, player, otp, token],
    ),
  ).toBe(true)
  await page.reload()
  await expect(button(page, '邮箱登录')).toBeVisible()
  await expect(page.getByPlaceholder('输入你的昵称')).toHaveValue('')
})

test('remembered login is encrypted, pinned to one server and can be removed offline', async ({
  club,
  page,
}) => {
  await club.login(page, mail, player, true)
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
      !Object.hasOwn(record, 'email')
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
  await expect(button(page, '邮箱登录')).toBeVisible()
  expect(otherRequests).toHaveLength(0)
  await switchSite('join.example.org')
  await expect(loggedIn(page)).toContainText(player)
  await page.route('**/v1/account/logout', (route) => route.abort())
  await loggedIn(page).click()
  await button(page, '退出登录').click()
  await expect.poll(() => hasLogin(page)).toBe(false)
  await page.reload()
  await expect(button(page, '邮箱登录')).toBeVisible()
})

test('two email checks keep the player ID, old devices can be revoked, deletion requires confirmation', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage({ locale: 'zh-CN' })
  const next = 'river@example.test'
  await club.login(page, mail, player, true)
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
  await club.login(other, next, '另一个昵称')
  await expect(loggedIn(other)).toContainText(player)
  await other.locator('.club-profile').click()
  await expect(other.locator('.id-card code')).toHaveText(uid)
  await expect(other.locator('.account-device')).toHaveCount(2)
  await button(other, '退出设备').click()
  await expect(other.locator('.account-device')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await page.getByTitle('刷新房间').click()
  await expect(button(page, '邮箱登录')).toBeVisible()
  await expect.poll(() => hasLogin(page)).toBe(false)
  await button(other, '注销账号').click()
  await button(other, '获取验证码').click()
  await other.getByLabel('当前邮箱验证码').fill(await club.code(next, 'delete'))
  await expect(button(other, '永久注销')).toBeDisabled()
  await other.getByRole('checkbox', { name: '我了解此操作无法撤销' }).check()
  await button(other, '永久注销').click()
  await expect(button(other, '邮箱登录')).toBeVisible()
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
  await club.login(page, mail, player, true)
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
  await club.login(page, mail, player)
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
async function fillLogin(
  page: Page,
  codeFor: (address: string) => Promise<string>,
  address: string,
  name: string,
  remember = true,
) {
  await page.getByLabel('邮箱地址').fill(address)
  await button(page, '获取验证码').click()
  await expect(page.getByRole('button', { name: /秒后重发/ })).toBeVisible()
  await page.getByLabel('邮箱验证码').fill(await codeFor(address))
  await page.getByLabel('首次使用的昵称').fill(name)
  if (remember) await page.getByRole('checkbox', { name: /保持登录/ }).check()
  await button(page, '登录并进入大厅').click()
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
  await page.route('**/v1/account/login', async (route) => {
    await slow.gate
    await route.fallback()
  })
  const sent = page.waitForRequest('**/v1/account/login')
  await fillLogin(page, club.code, mail, player)
  expect((await sent).postDataJSON().remember).toBe(true)
  await expect(host).toBeDisabled()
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
  const request = page.waitForRequest('**/v1/account/login')
  await club.login(page, mail, player)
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
  await club.login(page, mail, player, true)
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
  await expect(button(page, '邮箱登录')).toBeVisible()
  expect(restoreAttempts).toBe(0)
})

test('cancelled encryption cannot overwrite a later sign-in on the same device', async ({ club, page }) => {
  await club.attach(page)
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
  await fillLogin(page, club.code, mail, player)
  await expect(page.locator('body')).toHaveAttribute('data-busy', 'yes')
  await page.keyboard.press('Escape')
  await button(page, '邮箱登录').click()
  await fillLogin(page, club.code, 'cam@example.test', 'Cam')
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
    await button(page, '邮箱登录').click()
    await fillLogin(page, club.code, remember ? 'cam@example.test' : mail, player, remember)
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
  await club.login(page, mail, player, true)
  await expect(page.getByRole('alert')).toContainText('主站返回的内容不完整')
  await button(page, '重试').click()
  await expect(page.locator('.club-empty')).toBeVisible()
})

test('revocation observed before the account deletion response still clears local chat', async ({
  club,
  page,
}) => {
  await club.login(page, mail, player, true)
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
  await expect(button(page, '邮箱登录')).toBeVisible()
  await expect.poll(() => history()).toBe(0)
  await expect(page.locator('.toast')).toContainText('账号已注销')
})

test('a private saved invite asks for its origin before collecting mail and never signs into a different site', async ({
  club,
  browser,
  page,
}) => {
  const owner = await browser.newPage({ locale: 'zh-CN' })
  await club.login(owner, 'lead@example.test', 'Leader')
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
    await expect(page.getByLabel('邮箱地址')).toHaveCount(0)
  }
  await open()
  await button(page, '取消').click()
  await open()
  expect(hosts).toEqual([])
  await button(page, '地址正确，继续登录').click()
  await expect(page.locator('.login-server')).toContainText('join.example.org')
  await expect(page.locator('.account-host')).toHaveCount(0)
  await fillLogin(page, club.code, mail, player, false)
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
  await page.getByPlaceholder('输入你的昵称').fill('Unconfirmed')
  await button(page, '邮箱登录').click()
  await fillLogin(page, club.code, mail, player, false)
  await loggedIn(page).click()
  await button(page, '退出登录').click()
  await expect(page.getByPlaceholder('输入你的昵称')).toHaveValue('')
  expect(await page.evaluate(() => localStorage.weavora)).not.toContain('Unconfirmed')
})

test('a delayed code receipt preserves autofill and the next focused field', async ({ club, page }) => {
  await club.attach(page)
  await page.goto('/')
  await button(page, '邮箱登录').click()
  await page.getByLabel('邮箱地址').fill(mail)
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
  const nickname = page.getByLabel('首次使用的昵称')
  await code.fill(otp)
  await nickname.fill(player)
  await receipt.evaluate((deliver) => deliver())
  await expect(page.getByRole('button', { name: /秒后重发/ })).toBeVisible()
  await expect(code).toHaveValue(otp)
  await expect(nickname).toBeFocused()
  await button(page, '登录并进入大厅').click()
  await expect(loggedIn(page)).toContainText(player)
})
