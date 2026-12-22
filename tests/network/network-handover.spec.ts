import { expect } from '@playwright/test'
import { enter, player, setup } from '../fixtures/clubPlayers'
import { test } from '../fixtures/clubServer'

// Inject only the browser's connection-state notifications. Membership,
// signed signaling, direct channels and game packets use the loopback fixtures.
test('a brief guest-to-guest outage keeps the direct socket and a sustained one releases it', async ({
  club,
  page,
  browser,
}) => {
  const [second, third] = await Promise.all([browser.newPage(), browser.newPage()])
  try {
    await second.clock.install()
    const [owner, left, right] = await Promise.all([
      player(club, page, 'Alice'),
      player(club, second, 'Bob'),
      player(club, third, 'Carol'),
    ])
    const id = await setup(owner, left, right)
    const a = await enter(owner, id)
    const b = await enter(left, id)
    const c = await enter(right, id)
    const target = await c.evaluate(({ room }) => room.state.me)
    await expect.poll(() => b.evaluate(({ room }, id) => room.canShare(id), target)).toBe(true)
    for (const peer of [b, c]) await peer.evaluate(({ room }) => room.flags({ game: true }))
    const original = await b.evaluateHandle(({ room, events }, id) => {
      const link = room['links'].get(id)!
      const track = link.remoteTrack
      return {
        disconnect() {
          Object.defineProperty(link.pc, 'connectionState', { value: 'disconnected', configurable: true })
          link.onState!()
          window.dispatchEvent(new Event('online'))
        },
        recover() {
          Reflect.deleteProperty(link.pc, 'connectionState')
          link.onState!()
        },
        state: () => ({
          same: room['links'].get(id) === link && link.remoteTrack === track,
          closed: link.closed,
          missed: room['directMisses'].has(id),
          relay: room['relay'].using(id) || room['relay'].negotiating(id),
          turn: events.turn,
        }),
      }
    }, target)
    const status = () => original.evaluate((s) => s.state())
    const healthy = { same: true, closed: false, missed: false, relay: false, turn: 0 }
    await original.evaluate((s) => s.disconnect())
    await second.clock.fastForward(1000)
    expect(await status()).toEqual(healthy)
    await original.evaluate((s) => s.recover())
    await second.clock.fastForward(5000)
    expect(await status()).toEqual(healthy)
    await expect
      .poll(async () => {
        await b.evaluate(({ room }, id) => room.game(id, new Uint8Array(96).fill(19)), target)
        return c.evaluate(({ events }) => events.received.includes(19))
      })
      .toBe(true)
    await original.evaluate((s) => s.disconnect())
    // Let the 600 ms network refresh run before the 3.5 s disconnect grace.
    // A single fastForward would coalesce both timers at the wake-up time.
    await second.clock.runFor(5000)
    expect(await status()).toMatchObject({ closed: true, same: false, missed: true, turn: 0 })
    for (const peer of [c, b, a]) await peer.evaluate((s) => s.close())
  } finally {
    await Promise.all([second.close(), third.close()])
  }
})

test('network and room-entry changes cannot start a second admission while the host link recovers', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage()
  try {
    const [owner, guest] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
    const id = await setup(owner, guest)
    const a = await enter(owner, id)
    const b = await enter(guest, id)
    const original = await b.evaluateHandle(({ room, lease, events }) => {
      const host = room.state.host
      const link = room['links'].get(host)!
      const address = room.state.members.find((m) => m.id === room.state.me)!.ip
      Object.defineProperty(link.pc, 'connectionState', { value: 'disconnected', configurable: true })
      link.onState!()
      window.dispatchEvent(new Event('online'))
      const duplicate = !!room['guest']
      // Emulate missing an entry rotation and receiving it through the center.
      room['route']!.code = 'x'.repeat(22)
      room.refreshEntry(lease.invite)
      return {
        duplicate,
        recover() {
          Reflect.deleteProperty(link.pc, 'connectionState')
          link.onState!()
        },
        fail() {
          Object.defineProperty(link.pc, 'connectionState', { value: 'failed', configurable: true })
          link.onState!()
          return link.closed
        },
        state: () => ({
          connected: room.state.phase === 'connected' && room.state.host === host,
          same: room['links'].get(host) === link,
          admitting: !!room['guest'],
          entry: room['route']?.code === lease.invite.split('#')[1],
          address: room.state.members.find((m) => m.id === room.state.me)?.ip === address,
          turn: events.turn,
        }),
      }
    })
    const status = () => original.evaluate((s) => s.state())
    const stable = { connected: true, same: true, admitting: false, entry: true, address: true, turn: 0 }
    expect(await original.evaluate((s) => s.duplicate)).toBe(false)
    expect(await status()).toEqual({ ...stable, connected: false })
    await original.evaluate((s) => s.recover())
    await expect.poll(status).toEqual(stable)
    // A terminal failure must still redial the original host without waiting.
    expect(await original.evaluate((s) => s.fail())).toBe(true)
    await expect.poll(status, { timeout: 14000 }).toEqual({ ...stable, same: false })
    for (const peer of [b, a]) await peer.evaluate((s) => s.close())
  } finally {
    await other.close()
  }
})

test('a confirmed successor retires the recovering former host and keeps the surviving direct link', async ({
  club,
  page,
  browser,
}) => {
  const [second, third] = await Promise.all([browser.newPage(), browser.newPage()])
  try {
    const [owner, left, right] = await Promise.all([
      player(club, page, 'Alice'),
      player(club, second, 'Bob'),
      player(club, third, 'Carol'),
    ])
    const id = await setup(owner, left, right)
    const a = await enter(owner, id)
    const b = await enter(left, id)
    const c = await enter(right, id)
    const ids = await Promise.all([b, c].map((s) => s.evaluate(({ room }) => room.state.me)))
    const observers = await Promise.all(
      [b, c].map(async (s, i) => {
        const peer = ids[1 - i]
        await expect.poll(() => s.evaluate(({ room }, id) => room.canShare(id), peer)).toBe(true)
        return s.evaluateHandle(({ room, lease }, peer) => {
          const epoch = lease.claim.epoch
          const host = room.state.host
          const old = room['links'].get(host)!
          const direct = room['links'].get(peer)!
          return {
            disconnect() {
              Object.defineProperty(old.pc, 'connectionState', { value: 'disconnected', configurable: true })
              old.onState!()
            },
            switched: () => lease.claim.epoch === epoch + 1,
            state: () => ({
              retired: old.closed && !room['links'].has(host),
              retained: direct.active && !direct.closed && room['links'].get(peer) === direct,
              coordinator: room.state.host === (lease.host ? room.state.me : peer),
            }),
          }
        }, peer)
      }),
    )
    // The center can confirm the transfer before the old socket delivers bye.
    // Hold Room.leave to exercise the grace window on both surviving clients.
    await a.evaluate(({ lease }) => lease.close(true))
    await Promise.all(observers.map((s) => s.evaluate((o) => o.disconnect())))
    await expect
      .poll(() => Promise.all(observers.map((s) => s.evaluate((o) => o.switched()))))
      .toEqual([true, true])
    for (const s of observers)
      expect(await s.evaluate((o) => o.state())).toEqual({ retired: true, retained: true, coordinator: true })
    await b.evaluate(({ room }) => room.send('after handover'))
    await expect
      .poll(() => c.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'after handover')))
      .toBe(true)
    for (const peer of [a, c, b]) await peer.evaluate((s) => s.close())
  } finally {
    await Promise.all([second.close(), third.close()])
  }
})
