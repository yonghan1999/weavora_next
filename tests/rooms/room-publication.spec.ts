import { expect, test, type Page } from '@playwright/test'
import type { AccountClient } from '../../src/account/account'

async function publication(page: Page) {
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
  await page.goto('/mark.svg')
  await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'))
  return page.evaluateHandle(async () => {
    const path = '/src/rooms/roomLease.ts'
    const { RoomLease }: typeof import('../../src/rooms/roomLease') = await import(path)
    const center = 'wss://example.org/ws'
    const controller = new AbortController()
    const state = { claims: 0, ready: false, outcome: 'pending' }
    const client = {
      center,
      details: async () => ({ room: { id: 'demo' } }),
      async call(action: string) {
        if (action !== 'rooms/claim') throw Error(action)
        state.claims++
        return { hosting: false, invite: state.ready ? center + '#' + 'a'.repeat(22) : '' }
      },
    } as unknown as AccountClient
    void RoomLease.acquire(client, 'demo', controller.signal).then(
      (lease) => (state.outcome = lease.host ? 'host' : 'joined'),
      (err) => (state.outcome = err.name === 'AbortError' ? 'cancelled' : err.code),
    )
    return { state, controller }
  })
}

test('simultaneous room join sees the newly published entrance within the first 200 ms', async ({ page }) => {
  const session = await publication(page)
  await session.evaluate(({ state }) => {
    state.ready = true
  })
  await page.clock.runFor(200)
  expect(await session.evaluate(({ state }) => state)).toMatchObject({ claims: 2, outcome: 'joined' })
})

test('an unpublished room backs off and stops at the deadline without a final stale claim', async ({
  page,
}) => {
  const session = await publication(page)
  await page.clock.runFor(60000)
  const firstMinute = await session.evaluate(({ state }) => state)
  expect(firstMinute.outcome).toBe('pending')
  expect(firstMinute.claims).toBeLessThanOrEqual(39)
  await page.clock.runFor(12000)
  expect(await session.evaluate(({ state }) => state.outcome)).toBe('unavailable')
  const count = await session.evaluate(({ state }) => state.claims)
  await page.clock.runFor(3000)
  expect(await session.evaluate(({ state }) => state.claims)).toBe(count)
})

test('cancelling a room wait wakes it without another claim', async ({ page }) => {
  const session = await publication(page)
  await page.clock.runFor(2000)
  const calls = await session.evaluate(({ state, controller }) => {
    controller.abort()
    return state.claims
  })
  expect(await session.evaluate(({ state }) => state.outcome)).toBe('cancelled')
  await page.clock.runFor(3000)
  expect(await session.evaluate(({ state }) => state.claims)).toBe(calls)
})

test('cancellation during claim never accepts a guest invite and releases a newly assigned lease', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const results = await page.evaluate(async () => {
    const path = '/src/rooms/roomLease.ts'
    const { RoomLease }: typeof import('../../src/rooms/roomLease') = await import(path)
    return Promise.all(
      [true, false].map(async (hosting) => {
        const controller = new AbortController()
        let releases = 0
        const center = 'wss://example.org/ws'
        const client = {
          center,
          details: async () => ({ room: { id: 'demo' } }),
          async call(action: string) {
            if (action === 'rooms/release') {
              releases++
              return
            }
            controller.abort()
            return hosting ? { hosting, lease: 'test' } : { hosting, invite: center + '#' + 'a'.repeat(22) }
          },
        } as unknown as AccountClient
        return RoomLease.acquire(client, 'demo', controller.signal).then(
          () => 'unexpected join',
          (err) => [err.name, releases],
        )
      }),
    )
  })
  expect(results).toEqual([
    ['AbortError', 1],
    ['AbortError', 0],
  ])
})
