import { chromium, expect } from '@playwright/test'
import { test } from '../fixtures/signald'
import { gateway, peer, route } from '../fixtures/wanFixture'
import { firstCheckTiming, JoinRace, ProbeBudget, secondDelay } from '../../src/network/joinRace'

test('an early check never shortens a live mixed-family handshake', () => {
  for (const timing of [
    firstCheckTiming(['IPv4'], ['IPv4', 'IPv6']),
    firstCheckTiming(['IPv4', 'IPv6'], ['IPv4']),
  ]) {
    expect(timing.extraGrace).toBe(1000)
    expect(timing.delay + timing.extraGrace).toBe(1280)
  }
  expect(firstCheckTiming(['IPv4', 'IPv6'], ['IPv4', 'IPv6'])).toEqual({ delay: 500, extraGrace: 0 })
  expect(firstCheckTiming(['IPv6'], ['IPv4']).extraGrace).toBe(0)
  expect(firstCheckTiming(['IPv4'], ['IPv4']).extraGrace).toBe(0)
})

test('only a common IPv4 pair can shorten a one-sided IPv6 wait without advancing TURN', () => {
  expect(firstCheckTiming(['IPv4'], ['IPv4', 'IPv6']).delay).toBe(280)
  expect(firstCheckTiming(['IPv6', 'IPv4'], ['IPv4']).delay).toBe(280)
  expect(firstCheckTiming(['IPv4'], ['IPv4']).delay).toBe(280)
  expect(firstCheckTiming(['IPv4', 'IPv6'], ['IPv4', 'IPv6']).delay).toBe(500)
  expect(firstCheckTiming(['IPv6'], ['IPv6']).delay).toBe(500)
  expect(firstCheckTiming(['IPv6'], ['IPv4']).delay).toBe(500)
  expect(firstCheckTiming([], ['IPv4', 'IPv6']).delay).toBe(500)
  expect(firstCheckTiming(['IPv6'], []).delay).toBe(500)
  expect(secondDelay(true)).toBe(500)
  const race = new JoinRace(60_000, () => 280)
  expect(race.next(1)).toBe(true)
  expect(race.relay()).toBe(false)
})

test('a rebuilt mailbox retains its signed third chance without restarting the join deadline', async ({
  page,
  baseURL,
  launchOptions,
  signald,
}) => {
  const browser = await chromium.launch(launchOptions)
  const a = await gateway('8.8.8.8', { slots: 8 }),
    b = await gateway('1.1.1.1', { slots: 8 })
  // Kill the first mailbox just after the first answer. Ignore how many
  // prewarmed sockets Chromium pooled. Only admit the new third exchange.
  a.blockMappings = b.blockMappings = 8
  route(a, b)
  route(b, a)
  try {
    const other = await browser.newPage({ baseURL })
    const host = await peer(page, 'Host', a, b, undefined, undefined, signald.url)
    const guest = await peer(other, 'Guest', b, a, undefined, undefined, signald.url)
    await host.evaluate((p) => p.room.create('Race', 2))
    await expect.poll(() => host.evaluate((p) => !!p.room.state.code)).toBe(true)
    await guest.evaluate((p, code) => p.joinLink(code, ''), await host.evaluate((p) => p.room.state.code))
    await expect.poll(() => guest.evaluate((p) => p.rounds.length), { intervals: [10] }).toBe(1)
    await guest.evaluate((p) => p.disconnect())
    await expect
      .poll(() => guest.evaluate((p) => p.rounds.map((r) => r.round)), { timeout: 12000 })
      .toEqual([1, 1, 2, 3])
    a.blockMappings = b.blockMappings = 0
    await expect.poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 8000 }).toBe('connected')
    expect(await guest.evaluate((p) => p.sessions())).toBe(2)
    for (const p of [host, guest]) {
      await expect.poll(() => p.evaluate((p) => p.openTransports())).toBe(1)
      expect(await p.evaluate((p) => p.violations)).toEqual([])
    }
    await Promise.all([host.evaluate((p) => p.close()), guest.evaluate((p) => p.close())])
  } finally {
    await browser.close()
    a.close()
    b.close()
  }
})

test('one restart at most, five attempts max, no new credential budget or time after reconnect', () => {
  let clock = 0
  const start = () => new JoinRace(60_000, () => clock)
  const race = start()
  expect(race.next(2)).toBe(false)
  expect(race.next(1) && race.next(2) && race.restart()).toBe(true)
  expect(race.next(1) && race.next(2)).toBe(true)
  expect(race.restart()).toBe(false)
  expect(race.relay()).toBe(true)
  expect(race.next(3)).toBe(true)
  expect(race.count).toBe(5)
  expect(race.canAdvance).toBe(false)
  const used = start()
  expect(used.next(1) && used.next(2) && used.relay()).toBe(true)
  expect(used.restart() || used.relay()).toBe(false)
  const expired = start()
  expect(expired.next(1) && expired.restart()).toBe(true)
  clock = 60_000
  expect(expired.next(1) || expired.restart()).toBe(false)
  expect(secondDelay(true)).toBe(500)
  expect(secondDelay(false, 'early')).toBe(5000)
  expect(secondDelay(true, 200)).toBe(200)
})

test('direct upgrades are bounded per device, back off on failure and reset after network change', () => {
  const p = new ProbeBudget(() => 0.5)
  const delays = []
  for (let i = 0; i < 8; i++) {
    delays.push(p.delay('a'))
    p.failed('a')
  }
  expect(delays).toEqual([2000, 5000, 10000, 20000, 40000, 60000, 90000, 100000])
  p.reset('a')
  expect(p.delay('a')).toBe(2000)
  expect(p.take('a', 0, 2)).toBe(false)
  expect(p.take('a', 0, 1)).toBe(true)
  expect(p.take('a', 1, 0)).toBe(false)
  for (let i = 1; i < 12; i++) expect(p.take('a', i * 2000, 0)).toBe(true)
  expect(p.take('b', 40000, 0)).toBe(false)
  expect(p.take('b', 60000, 0)).toBe(true)
})
