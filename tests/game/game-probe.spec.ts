import { enterTools } from '../fixtures/developerFixture'
import { signIntoLobby } from '../fixtures/emailFixture'
import { expect, test, type Page } from '@playwright/test'
import { audit } from '../fixtures/uiAudit'

const token = 'a'.repeat(64)
const click = (page: Page, name: string) => page.getByRole('button', { name, exact: true }).click()

// Exercise real roster changes over WebRTC, with only the Windows APIs stubbed.
// The Go probe tests exercise UDP sockets separately.
async function desktop(page: Page, name: string, theme = 'iris') {
  await page.addInitScript(
    ({ name, theme }) => {
      localStorage.setItem('weavora', JSON.stringify({ name, theme, lanMode: true, stun: '' }))
    },
    { name, theme },
  )
  await page.route('**/desktop/**', (route) => route.fulfill({ status: 204 }))
  await page.route('**/lan/**', (route) =>
    route.fulfill({ json: { local: '', addresses: [], rooms: [], warning: '' } }),
  )
  await page.routeWebSocket(/\/game\?ip=/, (ws) => ws.send('ready'))
  await page.goto('/#native=' + token)
  await signIntoLobby(page, name)
}

test('only enabled peers can test game UDP; show measured loss and clear results on disconnect', async ({
  browser,
}) => {
  const host = await browser.newPage()
  const guest = await browser.newPage()
  try {
    await desktop(host, '晴朗', 'light')
    await desktop(guest, '雨滴')
    const requests: unknown[] = []
    await host.route('**/game/test', (route) => {
      const req = route.request()
      requests.push([req.method(), req.headers().authorization, req.postDataJSON()])
      const received = [9, 0, 1, 10][requests.length - 1] ?? 0
      return route.fulfill({ json: { sent: 10, received, averageMs: received ? 27.4 : 0 } })
    })
    await click(host, '创建房间')
    await click(host, '创建并进入')
    await click(host, '邀请队友')
    const invite = await host.getByLabel('邀请', { exact: true }).inputValue({ timeout: 12000 })
    await guest.getByPlaceholder('粘贴完整邀请').fill(invite)
    await click(guest, '加入')
    await click(guest, '确认加入')
    const answer = await guest.getByLabel('应答', { exact: true }).inputValue({ timeout: 12000 })
    await host.getByPlaceholder('在这里粘贴应答').fill(answer)
    await click(host, '确认连接')
    const peer = host.locator('.person').filter({ hasText: '雨滴' })
    await peer.click()
    await expect(host.getByText('游戏联机　未开启')).toBeVisible()
    await expect(host.getByText('测试联机')).toHaveCount(0)
    await click(host, '关闭弹窗')

    for (const page of [guest, host]) {
      await click(page, '开始连接')
      await expect(page.getByTitle('复制游戏地址')).toBeVisible()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      if (page === guest) await expect(page.locator('footer [role=status]')).toHaveText('等待队友联机')
    }
    await expect(host.locator('footer [role=status]')).toHaveText('已连接')
    await expect(guest.locator('footer [role=status]')).toHaveText('已连接')
    await audit(host, 'game-connected-zh')
    await peer.click()
    await expect(host.getByText('测试联机')).toBeVisible()
    await expect(host.getByText('辅助搜房')).toHaveCount(0)
    expect(requests).toEqual([])
    await click(host, '测试联机')
    const probe = host.locator('.game-probe')
    await expect(probe).toContainText('连接不太稳定')
    await expect(probe).toContainText('暂停下载')
    await expect(probe).toContainText('只收到 9 次回复')
    await audit(host, 'game-partial-zh')
    await expect(probe.locator('.green')).toHaveCount(0)
    await expect(probe).not.toContainText(/27\.4 ms|未收到回复|10%|9\/10/)
    expect(requests).toEqual([
      [
        'POST',
        'Bearer ' + token,
        {
          local: await host.getByTitle('复制游戏地址').innerText(),
          peer: await guest.getByTitle('复制游戏地址').innerText(),
        },
      ],
    ])
    await click(host, '重新测试')
    await expect(host.locator('.game-probe')).toContainText('没收到队友的回复')
    await expect(probe).not.toContainText('未收到回复　100%')
    await expect(probe).toContainText('互相测一次')
    // The host switches language without leaving the game or changing
    // the remote player name. The probe still uses the same local API.
    await host.evaluate(async () => {
      const path = '/src/i18n.ts'
      const { setLanguage }: typeof import('../../src/i18n') = await import(path)
      setLanguage('en')
    })
    await expect(probe).toContainText('No response')
    await expect(probe).not.toContainText('No reply 100%')
    await expect(probe).not.toContainText(/[\p{Script=Han}]/u)
    await probe.getByRole('button').click()
    await expect(probe).toContainText('Unstable connection')
    await expect(probe).toContainText('pause downloads')
    await expect(probe.locator('.green')).toHaveCount(0)
    await expect(probe).not.toContainText(/[\p{Script=Han}]/u)
    for (const [width, height] of [
      [760, 520],
      [960, 640],
    ]) {
      await host.setViewportSize({ width, height })
      await expect(probe.getByRole('button', { name: 'Test again' })).toBeVisible()
      if (width === 760) await audit(host, 'game-partial-en')
      expect(await probe.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    }
    await probe.getByRole('button').click()
    await expect(probe.locator('.green')).toContainText('Connected')
    await expect(probe).not.toContainText('pause downloads')
    await expect(probe).toContainText('Check the in-game list')
    await host.evaluate(async () => {
      const path = '/src/i18n.ts'
      const { setLanguage }: typeof import('../../src/i18n') = await import(path)
      setLanguage('zh-CN')
    })
    await expect(probe).toContainText('测试通过')
    await expect(probe).toContainText('还要在游戏里确认')
    await audit(host, 'game-success-zh')
    await click(guest, '断开连接')
    await expect(host.locator('.game-probe')).toHaveCount(0)
    await expect(host.getByText('游戏联机　未开启')).toBeVisible()
    await expect(host.locator('footer [role=status]')).toHaveText('等待队友联机')
    await expect(guest.getByTitle('复制游戏地址')).toHaveCount(0)
  } finally {
    await host.close()
    await guest.close()
  }
})

test('game checks survive routine stats refreshes but never carry over to a different route', async ({
  page,
}) => {
  await desktop(page, '晴朗')
  await page.route('**/game/test', (route) =>
    route.fulfill({ json: { sent: 10, received: 10, averageMs: 12 } }),
  )
  await page.evaluate(async () => {
    const path = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
    const create = Room.prototype.create
    Room.prototype.create = function (...args) {
      create.apply(this, args)
      const [me] = this.state.members
      const peer = { ...me, id: 'peer', name: '山风', game: true, ip: '10.42.0.4' }
      this.state = { ...this.state, members: [me, peer] }
      // Direct stats can arrive after a probe starts. A move to a different
      // relay is a new route even if the virtual game addresses stay the same.
      window.addEventListener('direct-stats', () => this['edit']('peer', { path: 'nat', ping: 28 }))
      window.addEventListener('new-direct', () => this['edit']('peer', { gameGeneration: 2 }))
      window.addEventListener('via-team', () => this['edit']('peer', { path: 'relay', via: 'first' }))
      window.addEventListener('via-peer', () => this['edit']('peer', { path: 'relay', via: 'other' }))
      window.addEventListener('via-server', () => this['edit']('peer', { path: 'turn', via: undefined }))
    }
  })
  await click(page, '创建房间')
  await click(page, '创建并进入')
  await click(page, '开始连接')
  await expect(page.getByTitle('复制游戏地址')).toBeVisible()
  await page.locator('.person').filter({ hasText: '山风' }).click()
  const probe = page.locator('.game-probe')
  await click(page, '测试联机')
  await expect(probe).toContainText('测试通过')
  await audit(page, 'game-direct-zh')
  await page.evaluate(() => window.dispatchEvent(new Event('direct-stats')))
  await expect(page.getByRole('dialog')).not.toContainText(/28 ms|连接详情/)
  await expect(probe).toContainText('测试通过')
  for (const route of ['new-direct', 'via-team', 'via-peer', 'via-server']) {
    await page.evaluate((name) => window.dispatchEvent(new Event(name)), route)
    await expect(page.getByRole('dialog')).not.toContainText(/在帮忙连接|28 ms/)
    await expect(probe).toContainText('大约需要 4 秒')
    await click(page, '测试联机')
    await expect(probe).toContainText('测试通过')
  }
  await page.keyboard.press('Escape')
  await enterTools(page, true)
  await expect(page.locator('.dev-room')).toContainText('turn')
  await click(page, '测试联机')
  await expect(page.locator('.dev-room')).toContainText('12.0 ms')
  await expect(page.locator('.dev-room')).toContainText('10/10 次回复')
  await expect(page.locator('.dev-room')).toContainText('未收到回复　0%')
})

test('a late packet from the previous room cannot reach a new game link', async ({ page }) => {
  await desktop(page, '晴朗')
  const callbacks = await page.evaluateHandle(async () => {
    const rtc = '/src/rtc/rtc.ts'
    const platform = '/src/platform.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(rtc)
    const { GameLink }: typeof import('../../src/platform') = await import(platform)
    const create = Room.prototype.create
    const deliver: ((id: string, packet: Uint8Array) => void)[] = []
    const received: number[] = []
    Room.prototype.create = function (...args) {
      create.apply(this, args)
      deliver.push(this['onGame'])
    }
    GameLink.prototype.receive = (_, bytes) => received.push(bytes[0])
    return () => {
      deliver.forEach((send, i) => send('peer', new Uint8Array([i])))
      return received
    }
  })
  for (let i = 0; i < 2; i++) {
    await click(page, '创建房间')
    await click(page, '创建并进入')
    await click(page, '开始连接')
    await expect(page.getByTitle('复制游戏地址')).toBeVisible()
    if (i === 0) {
      await click(page, '离开房间')
      await click(page, '确认离开')
    }
  }
  expect(await callbacks.evaluate((send) => send())).toEqual([1])
})

test('a stalled or invalid test never passes and only the latest valid sample stays visible', async ({
  page,
}) => {
  await page.clock.install()
  await desktop(page, '晴朗')
  const counters = await page.evaluateHandle(async () => {
    const { Room } = await import('/src/rtc/rtc.ts')
    const create = Room.prototype.create
    Room.prototype.create = function (...args) {
      create.apply(this, args)
      const [me] = this.state.members
      this.state = {
        ...this.state,
        members: [me, { ...me, id: 'guest', name: '海风', game: true, ip: '10.42.0.5' }],
      }
    }
    const real = window.fetch.bind(window)
    const counters = { sent: 0, cancelled: 0 }
    window.fetch = async (url, options) => {
      if (url !== '/game/test') return real(url, options)
      const attempt = ++counters.sent
      if (attempt === 1) {
        options!.signal!.addEventListener('abort', () => counters.cancelled++)
        // Simulate a bridge that ignores cancellation and returns late.
        await new Promise((resolve) => setTimeout(resolve, 11000))
      }
      return Response.json({
        sent: attempt === 2 ? 0 : 10,
        received: attempt === 2 ? 0 : 10,
        averageMs: 2,
      })
    }
    return counters
  })
  await click(page, '创建房间')
  await click(page, '创建并进入')
  await click(page, '开始连接')
  await expect(page.getByTitle('复制游戏地址')).toBeVisible()
  await page.locator('.person').filter({ hasText: '海风' }).click()
  const probe = page.locator('.game-probe')
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1500))
  await click(page, '测试联机')
  await expect(probe.getByRole('button')).toBeDisabled()
  await page.clock.runFor(8000)
  await expect(probe).toContainText('本次测试超时')
  expect(await counters.jsonValue()).toEqual({ sent: 1, cancelled: 1 })
  await click(page, '重新测试')
  await expect(probe).toContainText('未完成测试')
  await page.clock.runFor(3500)
  await expect(probe.locator('.green')).toHaveCount(0)
  await click(page, '重新测试')
  await expect(probe).toContainText('测试通过')
  await page.clock.fastForward(61000)
  await expect(probe).not.toContainText('测试通过')
  await expect(probe.getByRole('button', { name: '测试联机' })).toBeEnabled()
  expect(await counters.jsonValue()).toEqual({ sent: 3, cancelled: 1 })
})

test('a stalled permission request closes its own bridge once without an automatic second prompt', async ({
  page,
}) => {
  await page.clock.install()
  await desktop(page, '晴朗')
  let opened = 0,
    closed = 0
  await page.routeWebSocket(/\/game\?ip=/, (ws) => {
    opened++
    ws.onClose(() => {
      closed++
    })
    ws.send(opened === 1 ? 'authorizing' : 'ready')
  })
  await click(page, '创建房间')
  await click(page, '创建并进入')
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1500))
  await click(page, '开始连接')
  await expect(page.locator('footer [role=status]')).toHaveText('等待系统授权')
  await page.clock.fastForward(90001)
  await expect.poll(() => closed).toBe(1)
  await expect(page.getByText(/开启联机超时/)).toBeVisible()
  await expect(page.getByTitle('复制游戏地址')).toHaveCount(0)
  await page.clock.fastForward(100000)
  expect(opened).toBe(1)
  await click(page, '开始连接')
  await expect(page.getByTitle('复制游戏地址')).toBeVisible()
  await page.clock.fastForward(100000)
  await expect(page.getByTitle('复制游戏地址')).toBeVisible()
  expect([opened, closed]).toEqual([2, 1])
})

test('all players share one test slot and a changed route releases it immediately', async ({ page }) => {
  await desktop(page, '晴朗')
  const attempts = await page.evaluateHandle(async () => {
    const { Room } = await import('/src/rtc/rtc.ts')
    const create = Room.prototype.create
    Room.prototype.create = function (...args) {
      create.apply(this, args)
      const [me] = this.state.members
      this.state = {
        ...this.state,
        members: [
          me,
          { ...me, id: 'one', name: '一号', game: true, ip: '10.42.0.4' },
          { ...me, id: 'two', name: '二号', game: true, ip: '10.42.0.5' },
        ],
      }
      window.addEventListener('reconnected', () => this['edit']('one', { gameGeneration: 3 }))
    }
    const requests: string[] = []
    const real = window.fetch.bind(window)
    window.fetch = async (url, init) => {
      if (url !== '/game/test') return real(url, init)
      requests.push(JSON.parse(String(init!.body)).peer)
      if (requests.length === 1)
        await new Promise<void>((resolve) => {
          init!.signal!.addEventListener('abort', () => {
            requests.push('cancelled')
            resolve()
          })
        })
      return Response.json({ sent: 10, received: 10, averageMs: 8 })
    }
    return requests
  })
  await click(page, '创建房间')
  await click(page, '创建并进入')
  await click(page, '开始连接')
  await expect(page.getByTitle('复制游戏地址')).toBeVisible()
  await enterTools(page, true)
  const checks = page.locator('.dev-room .game-probe')
  await expect(checks).toHaveCount(2)
  await checks.first().getByRole('button').click()
  await expect(checks.last().getByRole('button')).toBeDisabled()
  await page.evaluate(() => window.dispatchEvent(new Event('reconnected')))
  await expect(checks.last().getByRole('button')).toBeEnabled()
  await checks.last().getByRole('button').click()
  await expect(checks.last()).toContainText('10/10 次回复')
  await expect(checks.first()).not.toContainText('测试通过')
  expect(await attempts.jsonValue()).toEqual(['10.42.0.4', 'cancelled', '10.42.0.5'])
})
