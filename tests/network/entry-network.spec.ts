import { expect } from '@playwright/test'
import type { AccountClient } from '../../src/account/account'
import { enter, player, setup } from '../fixtures/clubPlayers'
import { test } from '../fixtures/clubServer'

test('a dropped room lookup during a route change recovers before the first lease claim', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage()
  try {
    const [owner, guest] = await Promise.all([player(club, page, 'Host'), player(club, other, 'Guest')])
    const id = await setup(owner, guest)
    const a = await enter(owner, id)
    let lookups = 0,
      claims = 0
    await other.route('**/v1/rooms/*', (route) => {
      const url = route.request().url()
      if (!claims && url.endsWith('/rooms/get') && ++lookups === 1) return route.abort('internetdisconnected')
      if (url.endsWith('/rooms/claim')) claims++
      return route.fallback()
    })
    const b = await enter(guest, id)
    expect({ lookups, claims }).toEqual({ lookups: 2, claims: 1 })
    await b.evaluate((s) => s.room.send('joined'))
    await expect
      .poll(() => a.evaluate((s) => s.room.state.messages.some((m) => m.text === 'joined')))
      .toBe(true)
    for (const s of [b, a]) await s.evaluate((s) => s.close())
  } finally {
    await other.close()
  }
})

test('only transient reads retry once, respecting cancellation and single-use room operations', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const outcomes = await page.evaluate(async () => {
    const { ServiceError } = await import('/src/account/account.ts')
    const { RoomLease } = await import('/src/rooms/roomLease.ts')
    const spec = { kind: 'voice' as const, name: 'Room', max: 4 }
    async function entry(mode: string) {
      const controller = new AbortController()
      const calls: string[] = []
      const center = 'wss://example.org/ws'
      const client = {
        center,
        async details(id: string, signal: AbortSignal) {
          calls.push('get')
          const first = calls.filter((s) => s === 'get').length === 1
          if (mode === 'cancel' && first) setTimeout(() => controller.abort(), 35)
          if (mode === 'claim' || mode === 'hall' || (!first && mode !== 'persistent'))
            return { room: { id, parentId: 'squad', kind: spec.kind, online: true } }
          if (mode === 'busy' || mode === 'forbidden' || mode === 'invalid_response')
            throw new ServiceError(mode)
          signal.throwIfAborted()
          throw new ServiceError('ip_test_unavailable')
        },
        async call(path: string) {
          const action = path.slice(6)
          calls.push(action)
          if (mode === action && action !== 'hall') throw new ServiceError('unavailable')
          if (action === 'open') return { id: 'room', claim: { hosting: true, lease: 'local' } }
          if (action === 'release') return { ok: true }
          if (action === 'hall') {
            if (calls.length === 1) throw new ServiceError('unavailable')
            return { activities: [{ ...spec, id: 'room', count: 1, ready: true }] }
          }
          if (action === 'claim') return { hosting: false, invite: center + '#' + 'a'.repeat(22) }
          throw Error(action)
        },
      } as unknown as AccountClient
      try {
        const lease =
          mode === 'new' || mode === 'open' || mode === 'cancel'
            ? await RoomLease.open(client, 'squad', spec, controller.signal)
            : mode === 'hall'
              ? await RoomLease.replacement(client, 'squad', spec, 'room', controller.signal)
              : await RoomLease.acquire(client, 'room', controller.signal)
        await lease.close()
        return [...calls, 'joined']
      } catch (e) {
        return [...calls, e instanceof ServiceError ? e.code : (e as Error).name]
      }
    }
    return Promise.all(
      ['new', 'hall', 'open', 'claim', 'cancel', 'busy', 'forbidden', 'invalid_response', 'persistent'].map(
        entry,
      ),
    )
  })
  expect(outcomes).toEqual([
    ['open', 'get', 'get', 'release', 'joined'],
    ['hall', 'hall', 'get', 'claim', 'joined'],
    ['open', 'unavailable'],
    ['get', 'claim', 'unavailable'],
    ['open', 'get', 'release', 'AbortError'],
    ['get', 'busy'],
    ['get', 'forbidden'],
    ['get', 'invalid_response'],
    ['get', 'get', 'ip_test_unavailable'],
  ])
})
