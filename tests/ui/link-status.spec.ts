import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import { signIntoLobby } from '../fixtures/emailFixture'
import { audit } from '../fixtures/uiAudit'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

// Desktop progress and roster changes are simulated here. WebRTC, the
// Windows game adapter and the game itself have separate acceptance tests.
async function room(page: Page, theme: string) {
  const bridges: WebSocketRoute[] = []
  await page.addInitScript((theme) => {
    localStorage.weavora = JSON.stringify({ theme, lanMode: true, stun: '' })
  }, theme)
  await page.route('**/desktop/**', (r) => r.fulfill({ status: 204 }))
  await page.route('**/lan/**', (r) =>
    r.fulfill({ json: { local: '', addresses: [], rooms: [], warning: '' } }),
  )
  await page.routeWebSocket(/\/game\?ip=/, (ws) => {
    bridges.push(ws)
    ws.send('authorizing')
  })
  await page.setViewportSize({ width: 760, height: 520 })
  await page.goto('/#native=' + 'd'.repeat(64))
  await signIntoLobby(page, 'Wind')
  const roster = await page.evaluateHandle(async () => {
    const path = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
    const create = Room.prototype.create
    let active: InstanceType<typeof Room>
    Room.prototype.create = function (...args) {
      create.apply(this, args)
      active = this
    }
    return (phase: 'connecting' | 'connected' | 'reconnecting' | 'gone' | 'alone') => {
      const me = active.state.members.find((m) => m.id === active.state.me)!
      if (phase === 'alone') return active['update']({ host: '', members: [me] })
      const common = { ...me, name: 'Lake', muted: true }
      const waiting = {
        ...common,
        id: 'second',
        accountId: 'b'.repeat(32),
        playerId: '22334455',
        ip: '10.22.33.3',
        game: false,
      }
      const members = [me, waiting]
      if (phase !== 'gone')
        members.push({
          ...common,
          id: 'first',
          accountId: 'a'.repeat(32),
          playerId: '11223344',
          ip: '10.22.33.2',
          // Stale flags must not expose a stale address or enable a probe.
          status: phase,
          game: true,
        })
      active['update']({ members })
    }
  })
  await button(page, '创建房间').click()
  await button(page, '创建并进入').click()
  await expect(page.locator('.person')).toHaveCount(1)
  return { bridges, roster }
}

test('authorization and retry stay local, and leaving clears game feedback without changing the microphone', async ({
  page,
}) => {
  const { bridges } = await room(page, 'iris')
  const state = page.locator('footer [role=status]')
  const me = page.locator('.person')
  await expect(me).toContainText('未开启联机')
  await button(page, '开始连接').click()
  await expect(state).toHaveText('等待系统授权')
  await expect(me).toContainText('等待系统授权')
  await expect(button(page, '取消连接')).toBeEnabled()
  await audit(page, 'link-authorization-compact')
  bridges[0].send('connecting')
  await expect(state).toHaveText('连接中…')
  bridges[0].send('无法设置游戏地址：sensitive-local-detail')
  await bridges[0].close()
  await expect(state).toHaveText('联机异常')
  await expect(me).toContainText('联机异常')
  await expect(page.getByTitle('复制游戏地址')).toHaveCount(0)
  await expect(button(page, '打开麦克风')).toBeVisible()
  await page.locator('header select').selectOption('en')
  await expect(me).toContainText('LAN error')
  await expect(state).toHaveAttribute('title', /Can’t assign a game address/)
  await me.click()
  await expect(page.getByRole('dialog')).toContainText('Can’t assign a game address')
  await expect(page.getByRole('dialog')).not.toContainText('sensitive-local-detail')
  await page.keyboard.press('Escape')
  await audit(page, 'link-failure-compact-en')
  await button(page, 'Connect').click()
  await expect(state).toHaveText('Waiting for approval')
  bridges[1].send('ready')
  await expect(state).toHaveText('Waiting for players')
  await button(page, 'Disconnect').click()
  await expect(state).toHaveText('LAN disconnected')
  await expect(button(page, 'Unmute mic')).toBeVisible()
  await expect(button(page, 'Connect')).toBeInViewport({ ratio: 1 })
  await audit(page, 'link-disconnected-compact-en')
  await page.locator('header select').selectOption('zh-CN')
  await button(page, '离开房间').click()
  await button(page, '确认离开').click()
  await button(page, '创建房间').click()
  await button(page, '创建并进入').click()
  await expect(me).toContainText('未开启联机')
  await expect(state).toHaveCount(0)
  expect(bridges).toHaveLength(2)
})

test('show who has enabled LAN and suppress stale data on recovery, without claiming in-game progress', async ({
  page,
}) => {
  const { bridges, roster } = await room(page, 'light')
  const host = page.locator('.person').filter({ hasText: '11223344' })
  const waiting = page.locator('.person').filter({ hasText: '22334455' })
  const state = page.locator('footer [role=status]')
  const details = page.getByRole('dialog')
  await roster.evaluate((set) => set('connecting'))
  await expect(host).toContainText('连接中…')
  await expect(waiting).toContainText('未开启联机')
  await expect(waiting.getByRole('img', { name: '已静音' })).toBeVisible()
  await button(page, '开始连接').click()
  await expect(state).toHaveText('等待系统授权')
  bridges[0].send('ready')
  await expect(state).toHaveText('连接中…')
  await roster.evaluate((set) => set('connected'))
  await expect(state).toHaveText('已连接 1/2')
  await expect(host).toContainText('联机中')
  await expect(waiting).not.toContainText('联机中')
  await audit(page, 'link-partial-light-compact')
  await button(page, '搜房与联机帮助').click()
  await expect(details).toContainText('请在游戏里确认')
  await expect(details.locator('.game-target').filter({ hasText: '22334455' })).toContainText('未开启联机')
  await expect(
    details.locator('.game-target').filter({ hasText: '11223344' }).locator('.game-probe'),
  ).toBeVisible()
  await expect(details.locator('.game-probe')).toHaveCount(1)
  await details.getByText('找不到游戏房间？').click()
  const guide = details.locator('.game-trouble')
  await expect(guide).toContainText('完整补丁号')
  await expect(guide).toContainText('保持防火墙开启')
  await audit(page, 'link-guide-light-compact')
  await page.keyboard.press('Escape')
  await host.click()
  await expect(details).toContainText('语音 · 已静音')
  await expect(details.locator('.game-probe')).toHaveCount(1)
  await roster.evaluate((set) => set('reconnecting'))
  await expect(details).toContainText('正在恢复')
  await expect(details).not.toContainText(/10\.22\.33|联机中|已静音/)
  await expect(details.locator('.game-probe')).toHaveCount(0)
  await expect(state).toHaveText('正在恢复')
  await roster.evaluate((set) => set('gone'))
  await expect(details).toHaveCount(0)
  await expect(state).toHaveText('等待队友联机')
  await roster.evaluate((set) => set('alone'))
  await expect(state).toHaveText('等待恢复')
  await expect(state).toHaveAttribute('title', /主持人已离线/)
  // A surviving link still works even if the room host stays offline.
  await roster.evaluate((set) => set('connected'))
  await page.locator('header select').selectOption('en')
  await expect(host).toContainText('LAN on')
  await expect(waiting).toContainText('LAN off')
  await expect(state).toHaveText('Linked 1/2')
  await expect(details).toHaveCount(0)
  await host.click()
  await details.getByText('Can’t find the game?').click()
  await expect(guide).toContainText('Keep the firewall on')
  await expect(details).not.toContainText(/Playing|[\p{Script=Han}]/u)
  await audit(page, 'link-guide-en-light-compact')
  expect(bridges).toHaveLength(1)
})

test('queued desktop callbacks cannot reopen a cancelled, expired or previous room game link', async ({
  page,
}) => {
  await page.clock.install()
  const { bridges } = await room(page, 'iris')
  const state = page.locator('footer [role=status]')
  const capture = await page.evaluateHandle(() => {
    const sockets: WebSocket[] = []
    window.WebSocket = new Proxy(window.WebSocket, {
      construct(target, args) {
        const socket = new target(args[0], args[1])
        if (String(args[0]).includes('/game?ip=')) sockets.push(socket)
        return socket
      },
    })
    return () => {
      const socket = sockets.at(-1)!
      // Save the already-dispatched work, independent of later listener removal.
      const message = socket.onmessage!.bind(socket)
      const closed = socket.onclose!.bind(socket)
      return {
        detached: () => !socket.onmessage && !socket.onclose,
        late: () => {
          message(new MessageEvent('message', { data: 'connecting' }))
          message(new MessageEvent('message', { data: 'ready' }))
          closed(new CloseEvent('close'))
        },
      }
    }
  })
  async function start() {
    await button(page, '开始连接').click()
    await expect(state).toHaveText('等待系统授权')
    return capture.evaluateHandle((get) => get())
  }
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1500))
  const cancelled = await start()
  await button(page, '取消连接').click()
  expect(await cancelled.evaluate((s) => s.detached())).toBe(true)
  await page.clock.fastForward(100_000)
  expect(bridges).toHaveLength(1)
  const expired = await start()
  await cancelled.evaluate((s) => s.late())
  await expect(state).toHaveText('等待系统授权')
  await page.clock.fastForward(90_001)
  expect(await expired.evaluate((s) => s.detached())).toBe(true)
  await expect(state).toHaveText('联机异常')
  await expired.evaluate((s) => s.late())
  await page.clock.fastForward(100_000)
  expect(bridges).toHaveLength(2)
  await expect(state).toHaveText('联机异常')
  const leaving = await start()
  await button(page, '离开房间').click()
  await button(page, '确认离开').click()
  expect(await leaving.evaluate((s) => s.detached())).toBe(true)
  await button(page, '创建房间').click()
  await button(page, '创建并进入').click()
  await leaving.evaluate((s) => s.late())
  await page.clock.fastForward(100_000)
  await expect(page.locator('.person')).toContainText('未开启联机')
  await expect(state).toHaveCount(0)
  await expect(page.getByTitle('复制游戏地址')).toHaveCount(0)
  await expect(button(page, '开始连接')).toBeEnabled()
  expect(bridges).toHaveLength(3)
})
