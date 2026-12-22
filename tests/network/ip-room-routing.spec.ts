import { expect } from '@playwright/test'
import type { AccountClient } from '../../src/account/account'
import { simulateInternet } from '../fixtures/internetFixture'
import { test } from '../fixtures/signald'

const center = 'ws://101.42.1.164:18080/ws'

test('a saved room claim cannot grant IP mode or switch away from the opted-in IP and port', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const accepted = await page.evaluate(async (center) => {
    const resource = '/src/rooms/roomLease.ts'
    const { RoomLease }: typeof import('../../src/rooms/roomLease') = await import(resource)
    const secure = 'wss://example.org/ws'
    const claim = async (base: string, ipTest: boolean, url: string) => {
      const client = {
        center: base,
        ipTest,
        details: async () => ({ members: [] }),
        call: async () => ({ hosting: false, invite: url + '#' + 'a'.repeat(22) }),
      } as unknown as AccountClient
      try {
        const lease = await RoomLease.acquire(client, 'room', new AbortController().signal)
        return lease.ipTest ? lease.center : 'secure'
      } catch (e) {
        if ((e as { code?: string }).code === 'invalid_request') return false
        throw e
      }
    }
    return Promise.all([
      claim(secure, false, secure),
      claim(secure, false, center),
      claim(center, false, center),
      claim(center, true, center),
      claim(center, true, center.replace('18080', '18081')),
      claim(center, true, center.replace('101.42.1.164', '8.8.8.8')),
      claim(center, true, secure),
      claim(center, true, center.replace('ws:', 'wss:')),
      claim('ws://example.org/ws', true, 'ws://example.org/ws'),
    ])
  }, center)
  expect(accepted).toEqual(['secure', false, false, center, false, false, false, false, false])
})

test('IP room recovery, succession and rotation stay on one endpoint despite stale guest preferences', async ({
  page,
  signald,
}) => {
  const lookups: string[] = []
  await page.route('**/v1/nodes', (route) => {
    lookups.push(route.request().url())
    return route.abort()
  })
  // Only the real loopback signal socket is reachable in this fixture.
  await simulateInternet([page], signald.url, center)
  await page.goto('/mark.svg')
  const session = await page.evaluateHandle(async (center) => {
    const resource = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(resource)
    const identity = '/src/rtc/rtcIdentity.ts'
    const { deviceKey, nonce }: typeof import('../../src/rtc/rtcIdentity') = await import(identity)
    const track = new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0]
    const hostId = 'a'.repeat(32)
    const guestId = 'b'.repeat(32)
    const empty = () => {}
    const player = (userId: string, invite: string) =>
      new Room(
        { name: userId.slice(0, 1), avatar: '' },
        {
          server: 'wss://node.example.org/ws',
          directory: 'auto',
          track,
          lan: '',
          stun: [],
          admission: {
            ipTestCenter: center,
            userId,
            hostId,
            invite,
            proof: async () => nonce(),
            verify: async () => ({ userId: guestId, muted: false }),
          },
        },
        empty,
        empty,
        empty,
      )
    const host = player(hostId, '')
    host.create('room', 3)
    const key = await deviceKey()
    let guest: typeof host
    return {
      host,
      async join() {
        const invite = center + '#' + host.state.code
        guest = player(guestId, invite)
        await guest.join(invite)
      },
      guest: () => guest,
      recover() {
        guest['detachHost']()
        const other = center.replace('18080', '18081') + '#' + nonce()
        const code = guest['route']!.code
        guest.refreshEntry(other)
        const stayed = guest['route']!.url === center && guest['route']!.code === code
        const replacement = nonce()
        guest.refreshEntry(center + '#' + replacement)
        const rotated = guest['route']!.code === replacement
        const next = {
          hostId: guestId,
          localKey: key,
          hostKey: key,
          members: [{ userId: guestId, deviceKey: key, muted: false }],
          hosting: true,
        }
        const foreign = guest.follow({ ...next, invite: other })
        const becameHost = guest.follow({ ...next, invite: '' })
        return { stayed, rotated, foreign, becameHost }
      },
      async close() {
        await guest?.leave(true)
        await host.leave(true)
        track.stop()
      },
    }
  }, center)
  try {
    await expect.poll(() => session.evaluate((s) => s.host.state.signalUrl)).toBe(center)
    await session.evaluate((s) => s.join())
    await expect.poll(() => session.evaluate((s) => s.guest().state.phase)).toBe('connected')
    expect(await session.evaluate((s) => s.recover())).toEqual({
      stayed: true,
      rotated: true,
      foreign: false,
      becameHost: true,
    })
    await expect.poll(() => session.evaluate((s) => !!s.guest().state.code)).toBe(true)
    const first = await session.evaluate((s) => {
      const room = s.guest()
      const code = room.state.code
      room.revoke()
      return code
    })
    await expect
      .poll(() =>
        session.evaluate((s, first) => {
          const state = s.guest().state
          return state.code && state.code !== first && state.signalUrl
        }, first),
      )
      .toBe(center)
    expect(lookups).toEqual([])
  } finally {
    await session.evaluate((s) => s.close())
  }
})
