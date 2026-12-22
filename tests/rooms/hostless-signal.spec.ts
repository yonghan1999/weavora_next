import { expect, type Page } from '@playwright/test'
import { test } from '../fixtures/signald'

async function client(page: Page, name: string, server: string) {
  await page.clock.install()
  // Room in isolation. There are no application pagehide or leave handlers.
  await page.goto('/mark.svg')
  return page.evaluateHandle(
    async ({ name, server }) => {
      const path = '/src/rtc/rtc.ts'
      const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
      const audio = new AudioContext()
      const tone = audio.createOscillator()
      const output = audio.createMediaStreamDestination()
      tone.connect(output)
      tone.start()
      const track = output.stream.getAudioTracks()[0]
      const tracks = new Map<string, MediaStreamTrack>()
      const packets: [string, number][] = []
      const room = new Room(
        { name, avatar: '' },
        { server, allowLocal: true, lan: '', stun: [], track },
        () => {},
        (id, remote) => (remote ? tracks.set(id, remote) : tracks.delete(id)),
        (id, packet) => packets.push([id, packet[0]]),
      )
      return { room, tracks, packets }
    },
    { name, server },
  )
}

type Client = Awaited<ReturnType<typeof client>>

async function observe(player: Client, id: string) {
  return player.evaluateHandle(({ room, tracks }, id) => {
    const link = room['links'].get(id)!
    const track = tracks.get(id)!
    const addresses = new Map(room.state.members.map((m) => [m.id, m.ip]))
    return {
      async audio() {
        const stats = await link.pc.getStats()
        return (
          [...stats.values()].find(
            (r) => r.type === 'inbound-rtp' && r.kind === 'audio' && r.trackIdentifier === track.id,
          )?.packetsReceived ?? 0
        )
      },
      state: () => ({
        phase: room.state.phase,
        host: room.state.host,
        unchanged:
          room['links'].get(id) === link &&
          link.control.readyState === 'open' &&
          tracks.get(id) === track &&
          track.readyState === 'live',
        members: room.state.members.length,
        players: room.state.members.filter((m) => m.status === 'connected').length,
        stable: room.state.members
          .filter((m) => m.id === id || m.id === room.state.me)
          .filter((m) => m.ip === addresses.get(m.id) && m.game).length,
        publishing: !!(room.state.code || room.state.lanCode || room.state.number || room.state.invite),
      }),
    }
  }, id)
}

for (const outage of ['room withdrawn', 'server offline'] as const) {
  test(
    'existing peers stay connected when the host disappears and cannot reconnect (' + outage + ')',
    async ({ page, browser, signald }) => {
      const [hostPage, other] = await Promise.all([browser.newPage(), browser.newPage()])
      try {
        const [host, b, c] = await Promise.all([
          client(hostPage, 'A', signald.url),
          client(page, 'B', signald.url),
          client(other, 'C', signald.url),
        ])
        await host.evaluate(({ room }) => room.create('Keep playing', 4, 'test'))
        await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
        const invite = signald.url + '#' + (await host.evaluate(({ room }) => room.state.code))
        const peers = [b, c]
        for (const p of peers) {
          await p.evaluate(({ room }, invite) => room.join(invite, 'test'), invite)
          await expect.poll(() => p.evaluate(({ room }) => room.state.phase)).toBe('connected')
          await p.evaluate(({ room }) => room.flags({ game: true }))
        }
        for (const p of peers) {
          await expect
            .poll(() =>
              p.evaluate(
                ({ room, tracks }) =>
                  tracks.size === 2 &&
                  room.state.members.filter((m) => m.game && m.status === 'connected').length === 2,
              ),
            )
            .toBe(true)
        }
        const [bid, cid] = await Promise.all(peers.map((p) => p.evaluate(({ room }) => room.state.me)))
        const legs = await Promise.all([observe(b, cid), observe(c, bid)])
        for (const leg of legs) await expect.poll(() => leg.evaluate((p) => p.audio())).toBeGreaterThan(0)
        if (outage === 'server offline') {
          await signald.stop()
          await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(false)
        }
        // Destroy the host context without Room.leave(). No successor is appointed.
        await hostPage.close()
        if (outage === 'room withdrawn') {
          const outsider = await browser.newPage()
          try {
            const d = await client(outsider, 'D', signald.url)
            await d.evaluate(({ room }, invite) => room.join(invite, 'test'), invite)
            await expect.poll(() => d.evaluate(({ room }) => room.state.phase)).toBe('closed')
          } finally {
            await outsider.close()
          }
        }
        const expected = {
          phase: 'connected',
          host: '',
          unchanged: true,
          members: 2,
          players: 2,
          stable: 2,
          publishing: false,
        }
        for (const leg of legs)
          await expect.poll(() => leg.evaluate((p) => p.state()), { timeout: 12000 }).toEqual(expected)
        await b.evaluate(({ room }, id) => {
          room.send('while retrying')
          room.game(id, new Uint8Array(100).fill(7))
        }, cid)
        await expect.poll(() => c.evaluate(({ packets }) => packets)).toEqual([[bid, 7]])

        // Advance well beyond the signaling timeout. The mesh has its own lifetime.
        for (const ms of [4_000, 40_000, 120_000]) {
          await Promise.all([page.clock.fastForward(ms), other.clock.fastForward(ms)])
        }
        const before = await Promise.all(legs.map((leg) => leg.evaluate((p) => p.audio())))
        await b.evaluate(({ room }, id) => {
          const link = room['links'].get(id)!
          link.send({ type: 'handoff', host: room.state.me, token: room.state.me })
          link.send({ type: 'roster', list: [] })
          room.kick(id)
          room.revoke()
          room.send('still playing')
        }, cid)
        await c.evaluate(({ room }, id) => {
          room.game(id, new Uint8Array(100).fill(9))
        }, bid)
        await expect.poll(() => b.evaluate(({ packets }) => packets)).toEqual([[cid, 9]])
        await expect
          .poll(() =>
            c.evaluate(
              ({ room }, id) => room.state.messages.filter((m) => m.from === id).map((m) => m.text),
              bid,
            ),
          )
          .toEqual(['while retrying', 'still playing'])
        for (const [i, leg] of legs.entries()) {
          await expect.poll(() => leg.evaluate((p) => p.audio())).toBeGreaterThan(before[i])
          expect(await leg.evaluate((p) => p.state())).toEqual(expected)
        }
        if (outage === 'server offline') {
          // A second crash cannot send a bye. Only that member expires.
          await b.evaluate(({ room }) => room['close'](''))
          await expect
            .poll(() =>
              c.evaluate(({ room }) => room.state.members.find((m) => m.id !== room.state.me)?.status),
            )
            .toBe('reconnecting')
          await other.clock.fastForward(5000)
          await other.clock.fastForward(120_000)
        } else await b.evaluate(({ room }) => room.leave())
        await expect
          .poll(() =>
            c.evaluate(({ room }) => [
              room.state.phase,
              room.state.host,
              room.state.members.map((m) => m.id),
              room.state.messages.some((m) => m.text === 'still playing'),
            ]),
          )
          .toEqual(['connected', '', [cid], true])
        await c.evaluate(({ room }) => room.leave())
        for (const p of peers)
          expect(await p.evaluate(({ room, tracks }) => [room.state.phase, tracks.size])).toEqual([
            'closed',
            0,
          ])
      } finally {
        await hostPage.close()
        await other.close()
      }
    },
  )
}

test('reconnecting to the original host still rejects a reassigned game address', async ({
  browser,
  page,
  signald,
}) => {
  const other = await browser.newPage()
  try {
    const host = await client(page, 'A', signald.url)
    const guest = await client(other, 'B', signald.url)
    await host.evaluate(({ room }) => room.create('Pinned addresses', 2))
    await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
    const invite = signald.url + '#' + (await host.evaluate(({ room }) => room.state.code))
    await guest.evaluate(({ room }, value) => room.join(value), invite)
    await expect.poll(() => guest.evaluate(({ room }) => room.state.phase)).toBe('connected')

    // Keep the original room, identity, invitation and signed reconnect intact.
    // Only change the returning host's IP in the second welcome.
    await host.evaluate(({ room }) => {
      const create = room['link'].bind(room)
      room['link'] = (peer) => {
        const link = create(peer)
        const send = link.send.bind(link)
        link.send = (packet) => {
          if ('type' in packet && packet.type === 'welcome' && 'list' in packet && Array.isArray(packet.list))
            packet.list[0].ip = packet.list[0].ip.replace(/\.1$/, '.12')
          return send(packet)
        }
        return link
      }
    })
    await guest.evaluate(({ room }) => room['links'].get(room.state.host)!.control.close())
    await expect
      .poll(() => guest.evaluate(({ room }) => room.state.phase), { timeout: 12_000 })
      .toBe('closed')
    const rejected = await guest.evaluate(({ room, tracks }) => [
      room.state.error,
      room.state.members.length,
      tracks.size,
    ])
    expect(rejected).toEqual([expect.stringContaining('房间信息无效'), 0, 0])
  } finally {
    await other.close()
  }
})
