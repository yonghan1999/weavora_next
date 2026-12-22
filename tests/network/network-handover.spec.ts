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
        member: () => {
          const m = room.state.members.find((m) => m.id === id)!
          return { status: m.status, generation: m.gameGeneration }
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
    const initial = await original.evaluate((s) => s.member())
    expect(initial.generation).toBeGreaterThan(0)
    await original.evaluate((s) => s.disconnect())
    await second.clock.fastForward(1000)
    expect(await status()).toEqual(healthy)
    expect(await original.evaluate((s) => s.member())).toEqual({ ...initial, status: 'reconnecting' })
    await original.evaluate((s) => s.recover())
    const restored = await original.evaluate((s) => s.member())
    expect(restored.status).toBe('connected')
    expect(restored.generation).toBeGreaterThan(initial.generation!)
    await second.clock.fastForward(5000)
    expect(await status()).toEqual(healthy)
    expect(await original.evaluate((s) => s.member())).toEqual(restored)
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

test('an isolated game channel failure restores both directions without a second seat or authorization', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage()
  try {
    const [owner, playerB] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
    const id = await setup(owner, playerB)
    const host = await enter(owner, id)
    const guest = await enter(playerB, id)
    const [a, b] = await Promise.all(
      [host, guest].map((s) =>
        s.evaluate(({ room }) => {
          room.flags({ game: true })
          return room.state.me
        }),
      ),
    )
    const ready = () =>
      Promise.all(
        [host, guest].map((s) =>
          s.evaluate(({ room }) => room.state.members.map((m) => [m.id, m.status, m.game])),
        ),
      )
    const pair = [
      [a, 'connected', true],
      [b, 'connected', true],
    ]
    await expect.poll(ready).toEqual([pair, pair])
    const generation = await guest.evaluate(({ room }) => {
      const peer = room.state.members[0]
      const generation = peer.gameGeneration
      // Even a valid room member cannot publish a route generation.
      room['peerMessage'](peer.id, { type: 'user', user: { ...peer, gameGeneration: -1 } })
      return [generation, room.state.members[0].gameGeneration, 'gameGeneration' in room['list']()[0]]
    })
    expect(generation).toEqual([expect.any(Number), generation[0], false])
    const previous = await guest.evaluateHandle(({ room }) => {
      const link = room['links'].get(room.state.host)!
      link.game.close()
      return link
    })
    await expect.poll(() => previous.evaluate((link) => link.closed)).toBe(true)
    await expect.poll(ready, { timeout: 14000 }).toEqual([pair, pair])
    expect(await guest.evaluate(({ room }) => room.state.members[0].gameGeneration)).toBeGreaterThan(
      Number(generation[0]),
    )
    for (const [sender, receiver, id] of [
      [host, guest, b],
      [guest, host, a],
    ] as const) {
      await expect
        .poll(async () => {
          await sender.evaluate(({ room }, id) => room.game(id, new Uint8Array(96).fill(37)), id)
          return receiver.evaluate(({ events }) => events.received.includes(37))
        })
        .toBe(true)
      expect(await sender.evaluate(({ room, events }) => [room['links'].size, events.turn])).toEqual([1, 0])
    }
    for (const s of [guest, host]) await s.evaluate((s) => s.close())
  } finally {
    await other.close()
  }
})

test('a full saved room accepts only a verified return from the reserved device', async ({
  club,
  page,
  browser,
}) => {
  const [second, third] = await Promise.all([browser.newPage(), browser.newPage()])
  try {
    const [owner, bob] = await Promise.all([player(club, page, 'Alice'), player(club, second, 'Bob')])
    const id = await setup(owner, bob)
    await owner.evaluate(
      ({ client }, roomId) => client.call('rooms/update', { roomId, name: 'Full', max: 2 }),
      id,
    )
    const host = await enter(owner, id)
    const old = await enter(bob, id)
    const seat = await old.evaluate(async ({ room, lease }) => {
      const self = room.state.members.find((m) => m.id === room.state.me)!
      await lease.close()
      room['close']('') // no bye: the host reserves this seat during reconnect grace
      return { id: self.id, ip: self.ip, accountId: self.accountId }
    })
    await expect.poll(() => host.evaluate(({ room }) => room.state.members[1]?.status)).toBe('reconnecting')
    const other = await player(club, third, 'Bob', 'login')
    const wrong = await other.evaluateHandle((p, id) => p.enter(id), id)
    await expect.poll(() => wrong.evaluate(({ room }) => room.state.error)).toContain('房间人数已满')
    await wrong.evaluate((s) => s.close())
    expect(await host.evaluate(({ room }) => room.state.members[1].id)).toEqual(seat.id)
    const back = await bob.evaluateHandle((p, id) => p.enter(id), id)
    await expect.poll(() => back.evaluate(({ room }) => room.state.phase)).not.toBe('joining')
    expect(await back.evaluate(({ room }) => [room.state.phase, room.state.error])).toEqual(['connected', ''])
    const fresh = await back.evaluate(({ room }) => room.state.me)
    expect(fresh).not.toBe(seat.id)
    for (const s of [back, host]) {
      const members = await s.evaluate(({ room }) => room.state.members)
      expect(members).toHaveLength(2)
      expect(members[1]).toMatchObject({ ...seat, id: fresh, status: 'connected', game: false })
    }
    for (const s of [back, host]) await s.evaluate((s) => s.close())
  } finally {
    await Promise.all([second.close(), third.close()])
  }
})

test('roster bursts respect mesh backoff, offline pauses new attempts and one network change resumes', async ({
  page,
}) => {
  await page.clock.install({ time: new Date('2026-01-01T00:00:00Z') })
  await page.goto('/mark.svg')
  await page.clock.pauseAt(new Date('2026-01-01T00:00:10Z'))
  const peer = await page.evaluateHandle(async () => {
    const { Room } = await import('/src/rtc/rtc.ts')
    const { nonce } = await import('/src/rtc/rtcIdentity.ts')
    const [me, id, host] = [nonce(), nonce(), nonce()].sort()
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const noop = () => {}
    const room = new Room(
      { name: 'Guest', avatar: '' },
      { stun: [], server: '', lan: '', track },
      noop,
      noop,
      noop,
    )
    room.state.phase = 'connected'
    room.state.me = me
    room.state.host = host
    room.state.members = [{ ...room['me'], id, ip: '', status: 'connecting' }]
    room['keys'].set(id, 'peer')
    let attempts = 0
    room['description'] = async () => {
      attempts++
      throw new Error('interface unavailable')
    }
    return {
      roster: () => room['resumeMesh'](),
      change: (type: string) => room['networkChanged'](new Event(type)),
      state: () => ({ attempts, pending: room['pending'].size, timers: room['lost'].size }),
      async close() {
        room['close']('')
        track.stop()
        await audio.close()
      },
    }
  })
  const state = () => peer.evaluate((p) => p.state())
  for (let i = 0; i < 5; i++) await peer.evaluate((p) => p.roster())
  expect(await state()).toEqual({ attempts: 1, pending: 0, timers: 1 })
  await page.clock.runFor(6100) // 5s ±20%
  expect(await state()).toEqual({ attempts: 2, pending: 0, timers: 1 })
  await page.clock.runFor(5500) // next 10s ±20%, at least 12s since the first failure
  expect((await state()).attempts).toBe(2)
  await peer.evaluate((p) => p.change('offline'))
  await page.clock.runFor(20000)
  await peer.evaluate((p) => p.roster())
  expect(await state()).toEqual({ attempts: 2, pending: 0, timers: 0 })
  await peer.evaluate((p) => {
    for (let i = 0; i < 6; i++) p.change('online')
  })
  await page.clock.runFor(601)
  expect(await state()).toEqual({ attempts: 3, pending: 0, timers: 1 })
  await peer.evaluate((p) => p.close())
  await page.clock.runFor(120000)
  expect(await state()).toEqual({ attempts: 3, pending: 0, timers: 0 })
})

test('a new selected pair on an uninterrupted direct call invalidates only the old game evidence', async ({
  club,
  page,
  browser,
}) => {
  const other = await browser.newPage()
  try {
    const [owner, guest] = await Promise.all([player(club, page, 'Alice'), player(club, other, 'Bob')])
    const id = await setup(owner, guest)
    const host = await enter(owner, id)
    const client = await enter(guest, id)
    const target = await client.evaluate(({ room }) => room.state.me)
    await expect.poll(() => host.evaluate(({ room }, id) => room.canShare(id), target)).toBe(true)
    const generations = await host.evaluate(async ({ room }, id) => {
      const link = room['links'].get(id)!
      const sample = async () => {
        await room['sampleLink'](link)
        return room.state.members.find((m) => m.id === id)?.gameGeneration
      }
      const initial = await sample()
      const stable = await sample()
      const report = await link.pc.getStats()
      const transport = [...report.values()].find(
        (entry) => entry.type === 'transport' && entry.selectedCandidatePairId,
      )
      const pair = report.get(transport.selectedCandidatePairId)
      if (pair?.state !== 'succeeded') throw Error('missing established pair')
      // Simulate the browser selecting a different pair on the same PC.
      const replacement = 'local-test-pair'
      const switched = new Map(report)
      switched.set(transport.id, { ...transport, selectedCandidatePairId: replacement })
      switched.set(replacement, { ...pair, id: replacement, timestamp: pair.timestamp + 1000 })
      const original = link.pc.getStats
      try {
        link.pc.getStats = async () => switched
        const next = await sample()
        return [initial, stable, next, await sample()]
      } finally {
        link.pc.getStats = original
      }
    }, target)
    expect(generations[0]).toBeGreaterThan(0)
    expect(generations[1]).toBe(generations[0])
    expect(generations[2]).toBeGreaterThan(generations[1]!)
    expect(generations[3]).toBe(generations[2])
    await expect.poll(() => host.evaluate(({ room }, id) => room.canShare(id), target)).toBe(true)
    for (const peer of [client, host]) await peer.evaluate((s) => s.close())
  } finally {
    await other.close()
  }
})
