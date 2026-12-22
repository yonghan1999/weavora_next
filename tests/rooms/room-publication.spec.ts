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

test('a failed entrance backs off across roster changes, publishes the newest code and cancels on leave', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
  await page.goto('/mark.svg')
  await page.clock.pauseAt(new Date('2026-01-01T00:01:00Z'))
  const state = await page.evaluateHandle(async () => {
    const { RoomLease } = await import('/src/rooms/roomLease.ts')
    const center = 'wss://example.org/ws'
    const attempts: string[] = []
    const lease = new RoomLease(
      {
        center,
        async call(path: string, body: { invite: string }) {
          if (path === 'rooms/release') return
          if (path !== 'rooms/publish') throw Error(path)
          attempts.push(body.invite.slice(-1))
          if (attempts.length !== 3) throw Error('offline')
        },
      } as unknown as AccountClient,
      { room: { id: 'demo' } } as never,
      {
        hosting: true,
        lease: 'hidden',
        epoch: 1,
        hostId: 'me',
        expiresAt: Date.now() + 60000,
      },
    )
    const room = { state: { code: 'a'.repeat(22), signalUrl: center, members: [{}] } }
    lease.attach(room as never, { updated() {}, reconnect() {}, removed() {} })
    return { attempts, lease, room }
  })
  const attempts = () => state.evaluate(({ attempts }) => attempts)
  await state.evaluate(({ lease, room }) => {
    room.state.code = 'b'.repeat(22)
    for (let i = 0; i < 200; i++) lease.changed()
  })
  await page.clock.runFor(999)
  expect(await attempts()).toEqual(['a'])
  await page.clock.runFor(2000)
  expect(await attempts()).toEqual(['a', 'b'])
  await page.clock.runFor(1)
  expect(await attempts()).toEqual(['a', 'b', 'b'])
  expect(await state.evaluate(({ lease }) => lease.warning)).toBe('')
  await state.evaluate(({ lease, room }) => {
    room.state.code = 'c'.repeat(22)
    lease.changed()
  })
  await state.evaluate(({ lease }) => lease.close())
  await page.clock.runFor(30000)
  expect(await attempts()).toEqual(['a', 'b', 'b', 'c'])
})

test('late relay grants cannot cross host handoff or leave, and an unavailable relay has a cooldown', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const { RoomLease } = await import('/src/rooms/roomLease.ts')
    const grants: { epoch: number; signal: AbortSignal; resolve: (response: unknown) => void }[] = []
    const client = {
      user: { id: 'me' },
      call(path: string, body: { epoch: number }, signal: AbortSignal) {
        if (path === 'rooms/follow')
          return { hosting: false, hostId: 'new', epoch: 2, members: [], invite: 'new' }
        if (path !== 'account/turn') throw Error(path)
        return new Promise((resolve) => grants.push({ epoch: body.epoch, signal, resolve }))
      },
    } as unknown as AccountClient
    const lease = new RoomLease(client, { room: { id: 'room' }, members: [] } as never, {
      hosting: false,
      epoch: 1,
      hostId: 'old',
      invite: 'old',
      expiresAt: Date.now() + 60000,
    })
    lease.attach({ state: { phase: 'connected', host: 'old' }, follow: () => true } as never, {
      updated() {},
      reconnect() {},
      removed() {},
    })
    const load = lease.network().turn!
    const old = Promise.all([load(), load()])
    const followed = await lease['follow']({ room: { epoch: 2, hostId: 'new' }, members: [] } as never)
    const current = load()
    const reply = (url: string, duration: number) => ({
      iceServers: [{ urls: url }],
      expiresAt: Date.now() + duration,
    })
    grants[0].resolve(reply('old', 120000))
    const late = await old
    const another = load()
    grants[1].resolve(reply('new', 120000))
    const fresh = await Promise.all([current, another, load()])
    lease['credentials'] = undefined
    const expired = load()
    grants[2].resolve(reply('expired', -1))
    const unavailable = await Promise.all([expired, load()])
    const suppressed = await load()
    lease['unavailableUntil'] = 0
    const last = load()
    await lease.close()
    grants.at(-1)!.resolve(reply('closed', 120000))
    return {
      followed,
      late,
      fresh,
      unavailable,
      suppressed,
      closed: await last,
      after: await load(),
      requests: grants.map(({ epoch, signal }) => [epoch, signal.aborted]),
      cached: !!lease['credentials'],
    }
  })
  expect(result).toEqual({
    followed: true,
    late: [[], []],
    fresh: Array(3).fill([{ urls: 'new' }]),
    unavailable: [[], []],
    suppressed: [],
    closed: [],
    after: [],
    requests: [
      [1, true],
      [2, true],
      [2, true],
      [2, true],
    ],
    cached: false,
  })
})

test('a failed center cannot keep fast publish or roster timers running', async ({ page }) => {
  await page.clock.install()
  await page.goto('/mark.svg')
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1500))
  const handle = await page.evaluateHandle(async () => {
    const { RoomLease } = await import('/src/rooms/roomLease.ts')
    const calls = { publish: 0, renew: 0, offline: true }
    const details = {
      room: { id: 'demo', parentId: 'squad', epoch: 1, hostId: 'me', updatedAt: 0 },
      members: [],
    }
    const client = {
      center: 'wss://example.org/ws',
      details: async () => details,
      async call(action: string) {
        if (action === 'rooms/release') return
        if (action === 'rooms/publish') calls.publish++
        if (action === 'rooms/renew') calls.renew++
        if (calls.offline) throw Error('offline')
        return { epoch: 1, members: [], devices: [] }
      },
    } as unknown as AccountClient
    const lease = new RoomLease(client, details as never, {
      hosting: true,
      lease: 'hidden',
      epoch: 1,
      hostId: 'me',
      expiresAt: Date.now() + 60000,
    })
    const room = {
      state: { code: 'a'.repeat(22), signalUrl: client.center, members: [{}], max: 4 },
      membershipSnapshot: () => () => {},
      setRoom() {},
    }
    lease.attach(room as never, { updated() {}, reconnect() {}, removed() {} })
    return { calls, lease, room }
  })
  await page.clock.runFor(35999)
  expect(await handle.evaluate(({ calls }) => calls)).toMatchObject({ publish: 5, renew: 2 })
  await handle.evaluate(({ calls }) => {
    calls.offline = false
  })
  await page.clock.runFor(1)
  expect(await handle.evaluate(({ calls }) => calls)).toMatchObject({ publish: 6, renew: 3 })
  await handle.evaluate(({ calls, lease, room }) => {
    calls.offline = true
    room.state.members.push({})
    lease.changed()
  })
  await page.clock.runFor(11000)
  expect(await handle.evaluate(({ calls }) => calls.renew)).toBe(4)
  await handle.evaluate(({ lease }) => lease.close())
  await page.clock.runFor(30000)
  expect(await handle.evaluate(({ calls }) => calls)).toMatchObject({ publish: 6, renew: 4 })
})
