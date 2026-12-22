import { expect, type Page } from '@playwright/test'
import { test, testPassword } from '../fixtures/clubServer'

const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
const channel = (p: Page) => p.locator('.sqChannel').filter({ hasText: '双人练习' })
const seatTimeout = { timeout: 15000 }
const desktop = '/#native=' + 'a'.repeat(64)

test('only the original saved login can retry a full squad room after an interrupted call', async ({
  page: host,
  browser,
  club,
}) => {
  test.setTimeout(120000)
  const [guest, otherLogin, observer] = await Promise.all(
    Array.from({ length: 3 }, () => browser.newPage({ locale: 'zh-CN' })),
  )
  const email = 'lake@example.test'
  const squad = '星河'
  const addresses: string[] = []
  let verified = 0
  try {
    host.on('response', (response) => {
      if (response.url().endsWith('/rooms/verify') && response.ok()) verified++
    })
    // The center and WebRTC channel run on loopback. Stub Windows consent
    // and adapter startup. Inspect no credential or SDP.
    await club.attach(guest)
    await guest.route('**/desktop/**', (route) => route.fulfill({ status: 204 }))
    await guest.routeWebSocket(/\/game\?ip=/, (ws) => {
      addresses.push(new URL(ws.url()).searchParams.get('ip')!)
      ws.send('ready')
    })
    await guest.goto(desktop)
    await Promise.all([
      club.register(host, 'river@example.test', '青溪'),
      club.submitRegistration(guest, email, '湖蓝', true),
      club.register(observer, 'sky@example.test', '晴空'),
    ])
    await host.getByTitle('新建小队').click()
    await host.getByLabel('小队名称').fill(squad)
    await button(host, '创建并进入').click()
    await host.locator('.sqInvite').click()
    await button(host, '生成邀请码').click()
    const invite = await host.getByLabel('房间邀请码').inputValue()
    await host.keyboard.press('Escape')
    for (const p of [guest, observer]) {
      await p.getByTitle('通过邀请加入').click()
      await p.getByLabel('房间号或邀请').fill(invite)
      await button(p, '确认加入').click()
      await expect(p.getByLabel('大厅消息')).toBeVisible()
    }
    await host.getByTitle('创建房间', { exact: true }).click()
    await host.getByLabel('人数上限').selectOption('2')
    await host.getByLabel('房间名称').fill('双人练习')
    await button(host, '创建并进入').click()
    const transport = await guest.evaluateHandle(async () => {
      const { Room } = await import('/src/rtc/rtc.ts')
      const join = Room.prototype.join
      let room: InstanceType<typeof Room>
      Room.prototype.join = function (...args) {
        room = this
        Room.prototype.join = join
        return join.apply(this, args)
      }
      return {
        interrupt() {
          const link = room['links'].get(room.state.host)
          if (!link?.active) throw Error('Missing host link')
          link.control.close()
        },
        connected: () => !!room['links'].get(room.state.host)?.active,
        crash: () => room['close'](''),
      }
    })
    await channel(guest).click(seatTimeout)
    await button(guest, '开启联机').click(seatTimeout)
    await expect(button(guest, '关闭联机')).toBeVisible()
    await expect(channel(host)).toContainText('2/2', seatTimeout)
    await expect.poll(() => verified).toBe(1)
    expect(addresses).toHaveLength(1)
    expect(addresses[0]).toMatch(/^10\.\d+\.\d+\.\d+$/)

    await club.attach(otherLogin)
    await otherLogin.goto('/')
    await otherLogin.getByLabel('邮箱', { exact: true }).fill(email)
    await otherLogin.getByLabel('密码', { exact: true }).fill(testPassword)
    await button(otherLogin, '登录').click()
    await otherLogin.locator('.sqRail').getByTitle(squad).click()
    for (const p of [otherLogin, observer]) {
      await expect(channel(p)).toContainText('2/2', seatTimeout)
      await expect(channel(p)).toBeDisabled()
      await expect(p.locator('.enter-only-room')).toHaveCount(0)
    }

    // Automatic recovery verifies the same member again without a roster
    // change. This must not invalidate that login's reserved seat.
    await transport.evaluate((call) => call.interrupt())
    await expect.poll(() => verified, seatTimeout).toBe(2)
    await expect.poll(() => transport.evaluate((call) => call.connected()), seatTimeout).toBe(true)
    await expect(button(guest, '关闭联机')).toBeVisible()
    expect(addresses).toHaveLength(1)
    // Simulate termination before the app could send its explicit departure.
    // The next page restores the opt-in sign-in and signing key from storage.
    await transport.evaluate((call) => call.crash())
    await guest.goto('/mark.svg')
    await guest.goto(desktop)
    await guest.locator('.sqRail').getByTitle(squad).click()
    await expect(channel(guest)).toContainText('2/2', seatTimeout)
    await expect(channel(guest)).toHaveAttribute('title', '尝试重新加入，进入后保持静音')
    await expect(guest.locator('.enter-only-room')).toBeEnabled()
    await channel(guest).click()
    await expect(guest.locator('.sqDock').getByTitle('打开麦克风')).toBeEnabled(seatTimeout)
    await expect.poll(() => verified, seatTimeout).toBe(3)
    await expect(button(guest, '开启联机')).toBeEnabled()
    expect(addresses).toHaveLength(1)
    await button(guest, '开启联机').click()
    await expect(button(guest, '关闭联机')).toBeVisible()
    expect(addresses).toEqual([addresses[0], addresses[0]])
    await expect(channel(host)).toContainText('2/2')
    await guest.locator('.sqDock').getByTitle('离开房间').click()
    await button(guest, '确认离开').click()
    await expect(channel(observer)).toContainText('1/2', seatTimeout)
    await expect(channel(guest)).toContainText('1/2', seatTimeout)
    await channel(observer).click()
    await expect.poll(() => verified, seatTimeout).toBe(4)
    await expect(channel(guest)).toContainText('2/2', seatTimeout)
    await expect(channel(guest)).toBeDisabled()
    await expect(guest.locator('.enter-only-room')).toHaveCount(0)
  } finally {
    await Promise.all([guest.close(), otherLogin.close(), observer.close()])
  }
})
