import { expectPrivateUi } from '../fixtures/developerFixture'
import { signIntoLobby } from '../fixtures/emailFixture'
import { expect, test, type Page } from '@playwright/test'

const code = 'abcdefghijklmnopqrstuv'
const url = 'wss://signal.example.org:8675/ws'
const invitation = 'https://signal.example.org:8675/#' + code
const key = 'c'.repeat(64)
const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })

async function desktop(page: Page, firstInvite?: string, name = '') {
  let next = firstInvite
  let reads = 0
  await page.addInitScript(
    ({ name }) => {
      localStorage.setItem(
        'weavora',
        JSON.stringify({
          name,
          center: 'wss://signal.example.org:8675/ws',
          signalMode: 'custom',
          server: 'wss://own.example.org/ws',
          stun: '',
        }),
      )
    },
    { name },
  )
  await page.route('**/desktop/*', (route) => {
    const req = route.request()
    expect(req.headers().authorization).toBe('Bearer ' + key)
    expect(req.method()).toBe('POST')
    if (req.url().endsWith('/desktop/invite')) {
      reads++
      const text = next
      next = undefined
      if (text) return route.fulfill({ json: text })
    }
    return route.fulfill({ status: 204 })
  })
  await page.goto('/#native=' + key)
  await expect.poll(() => reads).toBe(1)
  if (name) await signIntoLobby(page, name, !firstInvite)
  return async (invite: string) => {
    next = invite
    const before = reads
    await page.evaluate(() => window.dispatchEvent(new Event('weavora-invite')))
    await expect.poll(() => reads).toBe(before + 1)
  }
}

test('HTTPS links only allow the public HTTPS authority, a root path and a 128-bit credential', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(
    async ({ invitation, code, url }) => {
      const path = '/src/invites/inviteLink.ts'
      const { parseJoinLink, joinLink }: typeof import('../../src/invites/inviteLink') = await import(path)
      const invalid = [
        'https://localhost',
        'https://127.1',
        'https://0x7f000001',
        'https://[::1]',
        'https://[::ffff:10.0.0.1]',
        'https://192.168.1.1',
        'https://x.local',
        'https://a.b:0',
        'https://a.b:65536',
        'https://a.b@c.d',
        'https://a.b?url=evil',
        'https://a.b/%2e%2e',
        'https://a.b/ws',
        'https://a.b/',
        'https://a.b\\@c.d',
        'http://a.b',
        'wss://a.b',
        'weavora://join',
        'https://a.b#bad',
        'https://a..b',
      ].map((v) => v + '/#' + code)
      invalid.push(
        invitation + 'a',
        invitation.slice(0, -1),
        invitation + '?a',
        invitation + '#',
        invitation + '-',
        invitation.replace('#', '#%'),
      )
      return {
        invalid: invalid.filter((input) => parseJoinLink(input)),
        parsed: parseJoinLink(invitation),
        link: joinLink(url.replace(':8675', ''), code),
        customPortLink: !!joinLink(url, code),
        v6: parseJoinLink('https://[2606:4700:4700::1111]#' + code)?.url,
        badServer: [
          'ws://a.b/ws',
          'wss://a.b/not-ws',
          'wss://user@a.b/ws',
          'wss://127.0.0.1/ws',
          'wss://a.b/ws?x',
        ].some((server) => !!joinLink(server, code)),
      }
    },
    { invitation, code, url },
  )
  expect(result).toEqual({
    invalid: [],
    parsed: { host: 'signal.example.org:8675', url, code },
    link: invitation.replace(':8675', ''),
    customPortLink: false,
    v6: 'wss://[2606:4700:4700::1111]/ws',
    badServer: false,
  })
})

test('online codes hide IPs and custom ports while preserving the chosen endpoint and transport', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async (code) => {
    const path = '/src/invites/inviteLink.ts'
    const { signalInvite, parseSignalInvite }: typeof import('../../src/invites/inviteLink') = await import(path)
    const cases = [
      'ws://9.9.9.9:8080/ws',
      'ws://[2606:4700:4700::1111]:8080/ws',
      'wss://9.9.9.9/ws',
      'wss://games.example.org:8443/custom',
    ]
    const unchanged = [
      'wss://games.example.org/ws',
      'ws://games.example.org/ws',
      'ws://games.example.org/custom',
      'ws://192.168.0.1/ws',
    ]
    const invalid = [
      'user@9.9.9.9',
      '127.1',
      '192.168.0.1',
      '[::1]',
      '0x08080808',
      '9.9.9.9:0',
      'a.b/path',
      'a.b?x',
    ]
    return {
      valid: cases.every((url) => {
        const invite = signalInvite(url, code)
        const parsed = parseSignalInvite(invite)
        return (
          /^WVI\.[\w-]+$/.test(invite) &&
          !invite.includes(new URL(url).host) &&
          typeof parseSignalInvite(invite + '!') === 'string' &&
          typeof parsed !== 'string' &&
          parsed.url === url &&
          parsed.code === code &&
          typeof parseSignalInvite(invite, true) === 'string'
        )
      }),
      hidden: unchanged.every((url) => {
        const invitation = signalInvite(url, code)
        const parsed = parseSignalInvite(invitation, url.startsWith('ws://192.'))
        return (
          /^WVI\.[\w-]+$/.test(invitation) &&
          typeof parsed !== 'string' &&
          parsed.url === url &&
          parsed.code === code
        )
      }),
      invalid: invalid.filter((host) => typeof parseSignalInvite(host + '#' + code) !== 'string'),
    }
  }, code)
  expect(result).toEqual({ valid: true, hidden: true, invalid: [] })
})

test('a pasted WS invitation cannot move a signed-in player to a different service', async ({ page }) => {
  const server = 'ws://101.42.1.164/ws'
  const attempts: string[] = []
  const frames: string[] = []
  await page.route(/^https?:\/\/101\.42\.1\.164\//, (route) => {
    attempts.push(route.request().url())
    return route.abort()
  })
  await page.routeWebSocket(/^wss?:\/\/(?!127\.0\.0\.1:)/, (ws) => {
    attempts.push(ws.url())
    ws.onMessage((frame) => frames.push(String(frame)))
  })
  await page.addInitScript(() => {
    localStorage.setItem('weavora', JSON.stringify({ name: '访客', stun: '' }))
  })
  await page.goto('/')
  await signIntoLobby(page, '队友')
  await button(page, '加入房间').click()
  const field = page.getByPlaceholder('房主发来的邀请')
  const confirm = button(page, '确认加入')
  await field.fill('http://101.42.1.164/#' + code)
  await expect(confirm).toBeDisabled()
  await field.fill(server + '#' + code)
  await expect(confirm).toBeDisabled()
  await field.fill(new URL(server).host + '#' + code)
  await expect(confirm).toBeDisabled()
  await field.fill('WVI.' + Buffer.from(server + '#' + code).toString('base64url'))
  await expect(confirm).toBeDisabled()
  await expectPrivateUi(page, new URL(server).host)
  await expect(page.locator('.invite-origin')).not.toContainText('未加密')
  await expect(page.locator('.invite-origin')).toContainText('其他服务器')
  expect(attempts).toEqual([])
  expect(frames).toEqual([])
})

test('desktop cold activation waits for onboarding, coalesces duplicates and connects only after confirmation', async ({
  page,
}) => {
  const requests: string[] = []
  await page.routeWebSocket(url, (ws) => {
    ws.onMessage((text) => {
      if (!/^[a-f0-9]{64}$/.test(String(text))) requests.push(String(text))
    })
  })
  const activate = await desktop(page, invitation)
  await expect(page.getByRole('heading', { name: '欢迎回来' })).toBeVisible()
  await expect(page.locator('dialog')).toHaveCount(0)
  await signIntoLobby(page, '邀请体验', false)
  await expect(button(page, '确认加入')).toBeEnabled()
  await expectPrivateUi(page, 'signal.example.org:8675')
  await expect(page.locator('#join-info')).toHaveValue(
    'WVI.' + Buffer.from(url + '#' + code).toString('base64url'),
  )
  expect(requests).toEqual([])
  const pwd = page.getByPlaceholder('有密码时填写')
  await pwd.fill('very-private')
  await activate(invitation)
  await expect(page.locator('dialog')).toHaveCount(1)
  await expect(pwd).toHaveValue('very-private')
  await button(page, '确认加入').click()
  await expect.poll(() => requests.length).toBe(1)
  expect(JSON.parse(requests[0]).type).toBe('join')
  expect(requests[0]).not.toContain(code)
  expect(requests[0]).not.toContain('very-private')
  await activate(invitation)
  await expect(page.getByRole('status')).toContainText('切换房间前')
  await button(page, '取消加入').click()
  expect(requests.length).toBe(1)
  await activate(invitation)
  await expect(button(page, '确认加入')).toBeEnabled()
  await expectPrivateUi(page, 'signal.example.org:8675')
  await expect(page.locator('#join-info')).toHaveValue(
    'WVI.' + Buffer.from(url + '#' + code).toString('base64url'),
  )
  await expect(pwd).toHaveValue('')
  const stored = await page.evaluate(() => localStorage.getItem('weavora')!)
  expect(JSON.parse(stored).server).toBe('wss://own.example.org/ws')
  expect(stored).not.toContain(code)
})

test('canceling a quick invite keeps the email draft and does not reopen it after sign-in', async ({
  page,
}) => {
  await desktop(page, invitation)
  await expect(page.getByRole('status')).toContainText('登录后继续加入房间')
  const email = page.getByLabel('邮箱', { exact: true })
  await email.fill('draft@example.test')
  await button(page, '取消').click()
  await expect(email).toHaveValue('draft@example.test')
  await signIntoLobby(page, '玩家', false)
  await expect(page.locator('.club-profile')).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('a native saved-room invite cannot replace or submit an unfinished sign-in', async ({ page }) => {
  const saved = 'https://other.example.org/#room=' + 'a'.repeat(32)
  const requests: string[] = []
  await page.route(/\/v1\//, (route) => {
    requests.push(new URL(route.request().url()).pathname)
    return route.abort()
  })
  const activate = await desktop(page)
  const email = page.getByLabel('邮箱', { exact: true })
  const password = page.getByLabel('密码', { exact: true })
  await email.fill('player@example.test')
  await password.fill('unsent-draft')
  await activate(saved)
  await expect(page.getByRole('status')).toContainText('请先完成当前操作，再打开邀请链接')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(email).toHaveValue('player@example.test')
  await expect(password).toHaveValue('unsent-draft')
  await expect(password).toBeFocused()
  expect(requests).toEqual([])

  // Clearing the draft does not open the earlier invite without another activation.
  await password.clear()
  await email.clear()
  await expect(button(page, '登录')).toBeVisible()
  await activate(saved)
  await expect(page.getByRole('dialog', { name: '确认邀请来源' })).toContainText('其他服务器')
  await expectPrivateUi(page, 'other.example.org')
  await button(page, '取消').click()
  await expect(password).toHaveValue('')
  expect(requests).toEqual([])
})

test('a running host stays in the current room and can revoke a single shared link', async ({ page }) => {
  await page.routeWebSocket(url, (socket) => {
    socket.onMessage((raw) => {
      if (/^[a-f0-9]{64}$/.test(String(raw))) return
      const { type, room } = JSON.parse(String(raw))
      if (type === 'create') socket.send(JSON.stringify({ type: 'created', room, owner: 'x', link: true }))
    })
  })
  const activate = await desktop(page, undefined, '主机')
  await button(page, '创建房间').click()
  await button(page, '创建并进入').click()
  await activate(invitation)
  await expect(page.getByRole('status')).toContainText('切换房间前')
  await expect(page.locator('dialog')).toHaveCount(0)
  await button(page, '邀请队友').click()
  const field = page.getByLabel('邀请', { exact: true })
  const first = await field.inputValue()
  expect(first).toMatch(/^WVI\.[\w-]+$/)
  await expect(page.getByLabel('短码', { exact: true })).toHaveCount(0)
  await button(page, '撤销全部邀请').click()
  await expect(field).toHaveValue(/^WVI\.[\w-]+$/)
  await expect(field).not.toHaveValue(first)
  await button(page, '关闭弹窗').click()
  await expect(button(page, '离开房间')).toBeVisible()
})

test('incomplete invitations and invalid HTTPS links cannot initiate a connection', async ({ page }) => {
  const hosts: string[] = []
  page.on('websocket', (ws) => hosts.push(ws.url()))
  await page.goto('/')
  await signIntoLobby(page, '测试')
  await button(page, '加入房间').click()
  const field = page.getByPlaceholder('房主发来的邀请')
  for (const input of [
    code,
    '#' + code,
    'signal.example.org:8675#' + code,
    url + '#bad',
    url + '##' + code,
    url + '?#' + code,
    'wss://signal.example.org:0/ws#' + code,
    'wss://user@signal.example.org/ws#' + code,
    'https://10.0.0.1/#' + code,
    'https://join.example/#bad',
    'http://join.example/#' + code,
  ]) {
    await field.fill(input)
    await expect(button(page, '确认加入')).toBeDisabled()
  }
  await field.fill(invitation)
  const password = page.getByPlaceholder('有密码时填写')
  await password.fill('for-the-first-room-only')
  await field.fill(invitation.replace('signal.example.org', 'other.example.org'))
  await expect(password).toHaveValue('')
  await expect(button(page, '确认加入')).toBeDisabled()
  await field.fill('https://api.weavora.nullptr.work/#' + code)
  await expect(button(page, '确认加入')).toBeEnabled()
  await button(page, '关闭弹窗').click()
  expect(hosts.filter((url) => url.startsWith('wss:'))).toEqual([])
})

test('an unavailable signaling service offers manual entry and stops retrying after the switch', async ({
  page,
}) => {
  await page.clock.install()
  let attempts = 0
  await page.routeWebSocket(url, (socket) => {
    attempts++
    void socket.close()
  })
  await desktop(page, invitation, '离线测试')
  await button(page, '确认加入').click()
  await expect(page.getByText('邀请服务已断开')).toBeVisible()
  await button(page, '改用手动邀请').click()
  const count = attempts
  await expect(page.getByPlaceholder('房主发来的邀请')).toHaveValue('')
  await expect(page.locator('dialog')).toHaveCount(1)
  await page.clock.fastForward(15000)
  expect(attempts).toBe(count)
})

test('service capacity and an expired invitation produce distinct, sanitized errors', async ({ page }) => {
  const replies = ['房间已满，请稍后再试', 'untrusted ' + invitation]
  await page.routeWebSocket(url, (socket) => {
    socket.onMessage((raw) => {
      if (!/^[a-f0-9]{64}$/.test(String(raw)))
        socket.send(JSON.stringify({ type: 'error', message: replies.shift() }))
    })
  })
  const activate = await desktop(page, undefined, '队友')
  for (const text of ['邀请服务正忙', '邀请可能已失效']) {
    await activate(invitation)
    await button(page, '确认加入').click()
    await expect(page.getByRole('status')).toContainText(text)
    await expect(page.getByRole('status')).not.toContainText(code)
    await expect(page.locator('dialog')).toHaveCount(0)
  }
  expect(replies).toHaveLength(0)
})

for (const trigger of [
  'title bar with tray disabled',
  'native event',
  'native event during leave',
  'pagehide',
]) {
  test('room handoff and desktop shutdown via ' + trigger, async ({ page }) => {
    await page.routeWebSocket(url, () => {})
    await desktop(page, undefined, '风间')
    const titleBar = trigger === 'title bar with tray disabled'
    if (titleBar) {
      await button(page, '设置').click()
      await button(page, '通用设置').click()
      await page.getByRole('switch', { name: '关闭主窗口时收起到托盘' }).uncheck()
      await button(page, '完成').click()
    }
    const handoff = await page.evaluateHandle(async () => {
      const rtc = performance
        .getEntriesByType('resource')
        .find((r) => new URL(r.name).pathname === '/src/rtc/rtc.ts')
      const { Room }: typeof import('../../src/rtc/rtc') = await import(rtc!.name)
      const leave = Room.prototype.leave
      const events: string[] = []
      let finish!: () => void
      const pending = new Promise<void>((resolve) => {
        finish = resolve
      })
      Room.prototype.leave = async function (immediate = false) {
        events.push(immediate ? 'unloading' : 'leaving')
        await leave.call(this, immediate)
        await pending
        events.push('handed off')
      }
      const request = window.fetch
      window.fetch = (...args) => {
        if (args[0] === '/desktop/close') events.push('closed')
        return request(...args)
      }
      return { events, finish }
    })
    await button(page, '创建房间').click()
    await button(page, '创建并进入').click()
    const events = () => handoff.evaluate(({ events }) => events)
    if (trigger === 'pagehide') {
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')))
      expect(await events()).toEqual(['unloading'])
      await handoff.evaluate(({ finish }) => finish())
      await expect.poll(events).toEqual(['unloading', 'handed off'])
      return
    }
    if (trigger === 'native event during leave') {
      await button(page, '离开房间').click()
      await button(page, '确认离开').click()
    }
    if (titleBar) {
      const requested = page.waitForResponse('**/desktop/quit')
      await button(page, '退出织界').click()
      await requested
    }
    // Only the native quit signal starts handoff. Closing a window and
    // explicitly leaving a room must never trigger duplicate departures.
    expect(await events()).toEqual(trigger === 'native event during leave' ? ['leaving'] : [])
    // A second native quit signal must not bypass or duplicate a pending handoff.
    await page.evaluate(() => {
      window.dispatchEvent(new Event('weavora-close'))
      window.dispatchEvent(new Event('weavora-close'))
    })
    expect(await events()).toEqual(['leaving'])
    await handoff.evaluate(({ finish }) => finish())
    await expect.poll(events).toEqual(['leaving', 'handed off', 'closed'])
  })
}
