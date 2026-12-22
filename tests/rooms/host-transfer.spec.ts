import { expect, test, type Page } from '@playwright/test'

// Different browser contexts have independent persistent device keys. Creating
// another Room in the same tab retains that device identity after a kick.
async function player(page: Page, name: string) {
  await page.goto('/mark.svg')
  const client = await page.evaluateHandle(async (name) => {
    const path = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
    const context = new AudioContext()
    const track = context.createMediaStreamDestination().stream.getAudioTracks()[0]
    const audio = new Map<string, MediaStreamTrack>()
    const detached = new Set<string>()
    const packets: [string, number, number][] = []
    const room = new Room(
      { name, avatar: '' },
      { allowLocal: true, stun: [], lan: '', server: '', track },
      () => {},
      (id, track) => {
        if (track) audio.set(id, track)
        else {
          detached.add(id)
          audio.delete(id)
        }
      },
      (id, packet) => packets.push([id, packet.length, packet[0]]),
    )
    return { room, audio, detached, packets }
  }, name)
  const id = await client.evaluate(({ room }) => room.state.me)
  return { id, client, page }
}

type Player = Awaited<ReturnType<typeof player>>
const password = 'team-only'

async function reply(host: Player, guest: Player, pass = password) {
  const invite = await host.client.evaluate(({ room }) => room.offer())
  return guest.client.evaluate(
    async ({ room }, { invite, pass }) => {
      await room.join(invite, pass)
      return room.state.answer
    },
    { invite, pass },
  )
}

async function join(host: Player, guest: Player, pass = password) {
  const answer = await reply(host, guest, pass)
  await host.client.evaluate(({ room }, s) => room.accept(s), answer)
  await expect
    .poll(() => guest.client.evaluate(({ room }) => room.state.phase))
    .toBe(pass === password ? 'connected' : 'closed')
}

async function ready(members: Player[], host: Player | null, max = 3) {
  const ids = members.map((p) => p.id).sort()
  await Promise.all(
    members.map((p) =>
      expect
        .poll(
          () =>
            p.client.evaluate(({ room, audio }) => ({
              phase: room.state.phase,
              host: room.state.host,
              name: room.state.name,
              locked: room.state.locked,
              max: room.state.max,
              members: room.state.members.map((m) => (m.status === 'connected' ? m.id : m.status)).sort(),
              audio: [...audio.keys()].sort(),
            })),
          { timeout: 15_000 },
        )
        .toEqual({
          phase: 'connected',
          host: host?.id ?? '',
          name: 'Test room',
          locked: true,
          max,
          members: ids,
          audio: ids.filter((id) => id !== p.id),
        }),
    ),
  )
}

async function leave(host: Player) {
  await host.client.evaluate(({ room }) => room.leave())
  await expect
    .poll(() => host.client.evaluate(({ room, audio }) => [room.state.phase, audio.size]))
    .toEqual(['closed', 0])
}

async function ips(p: Player) {
  return p.client.evaluate(({ room }) => Object.fromEntries(room.state.members.map((m) => [m.id, m.ip])))
}

async function loseHost(a: Player) {
  // Simulate a transport shutdown without handoff, bye, or any graceful leave.
  await a.client.evaluate(({ room }) => room['close'](''))
}

async function checkPeerLinks(b: Player, c: Player, addresses: Record<string, string>) {
  for (const [from, to] of [
    [b, c],
    [c, b],
  ]) {
    expect(await ips(from)).toEqual({ [b.id]: addresses[b.id], [c.id]: addresses[c.id] })
    expect(
      await from.client.evaluate(
        ({ room, audio, detached }, id) => [
          room.state.members.filter((m) => m.game).length,
          audio.get(id)?.readyState,
          detached.has(id),
        ],
        to.id,
      ),
    ).toEqual([2, 'live', false])
    await from.client.evaluate(({ room }, id) => room.game(id, new Uint8Array(128).fill(9)), to.id)
    await expect.poll(() => to.client.evaluate(({ packets }) => packets)).toEqual([[from.id, 128, 9]])
  }
}

async function holdOffer(b: Player, c: Player) {
  // Only the lower ID prepares the mesh offer. Delay that step without
  // affecting the invitation, the signed SDP or the resulting transports.
  const [dialer, peer] = b.id < c.id ? [b, c] : [c, b]
  return dialer.client.evaluateHandle(({ room }, id) => {
    let started = false
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const create = room['link'].bind(room)
    room['link'] = (target) => {
      const link = create(target)
      if (target === id) {
        const describe = link.describe.bind(link)
        link.describe = async (...args) => {
          started = true
          await wait
          return describe(...args)
        }
      }
      return link
    }
    let offered = false
    const relay = room['relay']
    const exchange = relay.exchange.bind(relay)
    relay.exchange = (target, text) => {
      const sent = exchange(target, text)
      if (sent && target === id) offered = true
      return sent
    }
    return { started: () => started, release, offered: () => offered }
  }, peer.id)
}

test('leaving a manually invited room preserves peer links, game addresses, chat and admission on successive departures', async ({
  browser,
  page,
}) => {
  const guests = await Promise.all(['B', 'C', 'D'].map(() => browser.newPage()))
  try {
    const a = await player(page, 'A')
    const [b, c, d] = await Promise.all(guests.map((p, i) => player(p, ['B', 'C', 'D'][i])))
    await a.client.evaluate(({ room }, password) => room.create('Test room', 3, password), password)
    await join(a, b)
    await join(a, c)
    await ready([a, b, c], a)
    const addresses = await ips(a)
    // A guest has valid DTLS channels to both the host and another guest.
    // Its claim to be host must be ignored on both, even before a real transfer.
    await b.client.evaluate(({ room }) => {
      for (const link of room['links'].values()) {
        if (!link.send({ type: 'handoff', host: room.state.me, token: 't'.repeat(22) }))
          throw Error('channel closed')
      }
      room.send('before')
    })
    for (const { client } of [b, c]) await client.evaluate(({ room }) => room.flags({ game: true }))
    for (const { client } of [a, b, c])
      await expect
        .poll(() =>
          client.evaluate(({ room }) => [
            room.state.members.filter((m) => m.game).length,
            room.state.messages.some((m) => m.text === 'before'),
            room.state.host,
          ]),
        )
        .toEqual([2, true, a.id])

    await leave(a)
    await expect
      .poll(() => b.client.evaluate(({ room }, ids) => ids.includes(room.state.host), [b.id, c.id]), {
        timeout: 10_000,
      })
      .toBe(true)
    const selected = await b.client.evaluate(({ room }) => room.state.host)
    const [host, peer] = selected === b.id ? [b, c] : [c, b]
    await ready([b, c], host)
    expect(addresses[host.id]).not.toMatch(/\.1$/)
    await checkPeerLinks(b, c, addresses)
    await peer.client.evaluate(({ room }) => room.send('after'))
    for (const { client } of [b, c])
      await expect
        .poll(() =>
          client.evaluate(({ room }) =>
            room.state.messages.filter((m) => m.from).map((m) => [m.from, m.text]),
          ),
        )
        .toEqual([
          [b.id, 'before'],
          [peer.id, 'after'],
        ])
    await expect(peer.client.evaluate(({ room }) => room.offer())).rejects.toThrow(/房主/)
    await join(host, d, 'wrong')
    expect(await d.client.evaluate(({ room }) => room.state.error)).toContain('密码')
    const newcomer = await player(d.page, 'D')
    await join(host, newcomer)
    await ready([host, peer, newcomer], host)
    const updated = await ips(newcomer)
    expect(updated).toMatchObject({ [b.id]: addresses[b.id], [c.id]: addresses[c.id] })
    expect(new Set(Object.values(updated)).size).toBe(3)
    await expect(host.client.evaluate(({ room }) => room.offer())).rejects.toThrow(/人数已满/)

    await host.client.evaluate(({ room }, id) => room.kick(id), newcomer.id)
    await expect.poll(() => newcomer.client.evaluate(({ room }) => room.state.error)).toContain('移出')
    await ready([host, peer], host)
    await leave(host)
    await ready([peer], peer)
    expect(await ips(peer)).toEqual({ [peer.id]: addresses[peer.id] })
    const retry = await player(d.page, 'Renamed')
    const answer = await reply(peer, retry)
    await expect(peer.client.evaluate(({ room }, s) => room.accept(s), answer)).rejects.toThrow(/移出/)
    await ready([peer], peer)
    await leave(peer)
  } finally {
    await Promise.all(guests.map((page) => page.close()))
  }
})

test('the only guest takes over, rejects a reply for the previous host and admits a fresh guest', async ({
  browser,
  page,
}) => {
  const guests = await Promise.all([browser.newPage(), browser.newPage()])
  try {
    const [a, b, c] = await Promise.all([player(page, 'A'), player(guests[0], 'B'), player(guests[1], 'C')])
    await a.client.evaluate(({ room }, password) => room.create('Test room', 3, password), password)
    await join(a, b)
    const stale = await reply(a, c)
    // Exercise the no-wait pagehide path while an invitation is outstanding.
    await a.client.evaluate(({ room }) => room.leave(true))
    await ready([b], b)
    const fresh = await player(guests[1], 'C')
    const answer = await reply(b, fresh)
    await expect(b.client.evaluate(({ room }, s) => room.accept(s), stale)).rejects.toThrow()
    await b.client.evaluate(({ room }, s) => room.accept(s), answer)
    await ready([b, fresh], b)
    await leave(fresh)
    await ready([b], b)
  } finally {
    await Promise.all(guests.map((page) => page.close()))
  }
})

test('leaving during the initial mesh negotiation gives the two guests time to connect', async ({
  browser,
  page,
}) => {
  const guests = await Promise.all([browser.newPage(), browser.newPage()])
  try {
    const [a, b, c] = await Promise.all([player(page, 'A'), player(guests[0], 'B'), player(guests[1], 'C')])
    await a.client.evaluate(({ room }, password) => room.create('Test room', 3, password), password)
    await join(a, b)
    const gate = await holdOffer(b, c)
    await join(a, c)
    await expect.poll(() => gate.evaluate((g) => g.started())).toBe(true)
    await a.client.evaluate(({ room }) => {
      void room.leave()
    })
    await gate.evaluate(({ release }) => window.setTimeout(release, 200))
    await expect.poll(() => a.client.evaluate(({ room }) => room.state.phase)).toBe('closed')
    await ready([b, c], b)
    await c.client.evaluate(({ room }) => room.send('still here'))
    await expect
      .poll(() => b.client.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'still here')))
      .toBe(true)
  } finally {
    await Promise.all(guests.map((page) => page.close()))
  }
})

test('hostless guests retain their direct calls, game and chat without inheriting room authority', async ({
  browser,
  page,
}) => {
  const guests = await Promise.all([browser.newPage(), browser.newPage()])
  try {
    const [a, b, c] = await Promise.all([player(page, 'A'), player(guests[0], 'B'), player(guests[1], 'C')])
    await a.client.evaluate(({ room }, password) => room.create('Test room', 3, password), password)
    await join(a, b)
    await join(a, c)
    await ready([a, b, c], a)
    const addresses = await ips(a)
    await a.client.evaluate(({ room }) => room.send('old host'))
    for (const p of [b, c]) await p.client.evaluate(({ room }) => room.flags({ game: true }))
    for (const p of [b, c])
      await expect
        .poll(() =>
          p.client.evaluate(({ room }) => [
            room.state.members.filter((m) => m.game).length,
            room.state.messages.some((m) => m.text === 'old host'),
          ]),
        )
        .toEqual([2, true])

    await loseHost(a)
    await ready([b, c], null)
    await checkPeerLinks(b, c, addresses)
    for (const [sender, other] of [
      [b, c],
      [c, b],
    ]) {
      await expect(sender.client.evaluate(({ room }) => room.offer())).rejects.toThrow()
      await sender.client.evaluate(({ room }, id) => {
        room.kick(id)
        const link = room['links'].get(id)!
        if (
          !link.send({ type: 'handoff', host: room.state.me, token: 't'.repeat(22) }) ||
          !link.send({ type: 'roster', list: [] })
        )
          throw Error('missing peer channel')
        room.send('still connected')
      }, other.id)
      // The chat follows the forged controls on the same ordered channel.
      await expect
        .poll(() =>
          other.client.evaluate(
            ({ room }, id) => room.state.messages.some((m) => m.from === id && m.text === 'still connected'),
            sender.id,
          ),
        )
        .toBe(true)
    }
    await ready([b, c], null)
    for (const p of [b, c]) {
      expect(
        await p.client.evaluate(({ room }) => {
          const { code, lanCode, number, invite, messages } = room.state
          return [!!(code || lanCode || number || invite), messages.filter((m) => m.from).map((m) => m.from)]
        }),
      ).toEqual([false, [a.id, b.id, c.id]])
    }
    await leave(b)
    await ready([c], null)
    expect(await ips(c)).toEqual({ [c.id]: addresses[c.id] })
    await expect(c.client.evaluate(({ room }) => room.offer())).rejects.toThrow()
    await leave(c)
  } finally {
    await Promise.all(guests.map((page) => page.close()))
  }
})

for (const crash of [false, true]) {
  test(
    crash
      ? 'hostless guests keep their existing relay via the last arrival'
      : 'the last arrival succeeds the host when it has the most direct links, retaining its relay',
    async ({ browser, page }) => {
      const guests = await Promise.all([browser.newPage(), browser.newPage(), browser.newPage()])
      try {
        const [a, b, c, d] = await Promise.all([
          player(page, 'A'),
          player(guests[0], 'B'),
          player(guests[1], 'C'),
          player(guests[2], 'D'),
        ])
        // Isolate B and C only. Model a slow A so their initial relay already
        // uses D, which must continue forwarding even after becoming the host.
        for (const [p, blocked] of [
          [b, c.id],
          [c, b.id],
          [a, ''],
        ] as const) {
          await p.client.evaluate(async ({ room }, blocked) => {
            const path = '/src/rtc/rtcTransport.ts'
            const { withoutCandidates }: typeof import('../../src/rtc/rtcTransport') = await import(path)
            const create = room['link'].bind(room)
            room['link'] = (peer) => {
              const link = create(peer)
              if (!blocked) {
                const stats = link.stats.bind(link)
                link.stats = async () => ({ ...(await stats()), ping: 350 })
              } else if (peer === blocked) {
                const describe = link.describe.bind(link)
                link.describe = async (...args) => withoutCandidates(await describe(...args))
              }
              return link
            }
          }, blocked)
        }
        await a.client.evaluate(({ room }, password) => room.create('Test room', 4, password), password)
        for (const p of [b, c, d]) await join(a, p)
        await ready([a, b, c, d], a, 4)
        const checkRelay = async () => {
          await expect.poll(() => d.client.evaluate(({ room }) => room.state.relayPairs)).toBe(1)
          for (const [p, q] of [
            [b, c],
            [c, b],
          ]) {
            expect(
              await p.client.evaluate(({ room, detached }, id) => {
                const peer = room.state.members.find((m) => m.id === id)
                return [peer?.path, peer?.via, detached.has(id)]
              }, q.id),
            ).toEqual(['relay', d.id, false])
          }
        }
        await checkRelay()
        if (crash) await loseHost(a)
        else await leave(a)
        await ready([b, c, d], crash ? null : d, 4)
        await checkRelay()
        await b.client.evaluate(({ room }) => room.send('through D'))
        await expect
          .poll(() =>
            c.client.evaluate(({ room }) =>
              room.state.messages.filter((m) => m.from).map((m) => [m.from, m.text]),
            ),
          )
          .toEqual([[b.id, 'through D']])
        if (crash) {
          for (const p of [b, c]) await p.client.evaluate(({ room }) => room.flags({ game: true }))
          for (const p of [b, c, d])
            await expect
              .poll(() => p.client.evaluate(({ room }) => room.state.members.filter((m) => m.game).length))
              .toBe(2)
          await c.client.evaluate(({ room }, id) => room.game(id, new Uint8Array(100).fill(7)), b.id)
          await expect.poll(() => b.client.evaluate(({ packets }) => packets)).toEqual([[c.id, 100, 7]])
          // Only D can directly hear C leave. B must receive C's authenticated
          // departure over the relay, without treating D as a new host.
          await leave(c)
          await expect
            .poll(
              () => b.client.evaluate(({ room }, id) => room.state.members.some((m) => m.id === id), c.id),
              { timeout: 7500 },
            )
            .toBe(false)
          await ready([b, d], null, 4)
          expect(await d.client.evaluate(({ room }) => room.state.relayPairs)).toBe(0)
        }
      } finally {
        await Promise.all(guests.map((page) => page.close()))
      }
    },
  )
}

test('hostless guests use D to recover a failed direct link and then switch back to direct', async ({
  browser,
  page,
}) => {
  const guests = await Promise.all([browser.newPage(), browser.newPage(), browser.newPage()])
  try {
    const [a, b, c, d] = await Promise.all([
      player(page, 'A'),
      player(guests[0], 'B'),
      player(guests[1], 'C'),
      player(guests[2], 'D'),
    ])
    await a.client.evaluate(({ room }, password) => room.create('Test room', 4, password), password)
    for (const p of [b, c, d]) await join(a, p)
    await ready([a, b, c, d], a, 4)
    await loseHost(a)
    await ready([b, c, d], null, 4)
    const addresses = await ips(d)
    // End only the existing B-C transport. Pause its next signed offer until
    // we have observed working chat on the replacement path via D.
    const gate = await holdOffer(b, c)
    await b.client.evaluate(({ room }, id) => room['links'].get(id)!.control.close(), c.id)
    await expect
      .poll(() => d.client.evaluate(({ room }) => room.state.relayPairs), { timeout: 15_000 })
      .toBe(1)
    for (const [p, q] of [
      [b, c],
      [c, b],
    ]) {
      await expect
        .poll(() =>
          p.client.evaluate(({ room }, id) => room.state.members.find((m) => m.id === id)?.via, q.id),
        )
        .toBe(d.id)
    }
    await b.client.evaluate(({ room }) => room.send('fallback'))
    await expect
      .poll(() => c.client.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'fallback')))
      .toBe(true)
    await gate.evaluate((g) => g.release())
    await expect.poll(() => gate.evaluate((g) => g.offered()), { timeout: 16_000 }).toBe(true)
    await expect.poll(() => d.client.evaluate(({ room }) => room.state.relayPairs)).toBe(0)
    await ready([b, c, d], null, 4)
    for (const [p, q] of [
      [b, c],
      [c, b],
    ]) {
      expect(await p.client.evaluate(({ room }, id) => room['links'].get(id)?.active, q.id)).toBe(true)
      expect(await ips(p)).toEqual(addresses)
    }
    await c.client.evaluate(({ room }) => room.send('recovered'))
    await expect
      .poll(() => b.client.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'recovered')))
      .toBe(true)
  } finally {
    await Promise.all(guests.map((p) => p.close()))
  }
})

for (const transient of [false, true]) {
  test(
    transient
      ? 'a temporary host disconnect restores the original roster without detaching a peer'
      : 'a stale host reservation cannot revive a guest who left after losing only the host link',
    async ({ browser, page }) => {
      const guests = await Promise.all([browser.newPage(), browser.newPage()])
      try {
        const [a, b, c] = await Promise.all([
          player(page, 'A'),
          player(guests[0], 'B'),
          player(guests[1], 'C'),
        ])
        await a.client.evaluate(({ room }, password) => room.create('Test room', 3, password), password)
        await join(a, b)
        await join(a, c)
        await ready([a, b, c], a)
        const addresses = await ips(a)
        const original = await b.client.evaluateHandle(({ room, audio }, id) => {
          const link = room['links'].get(id)
          const track = audio.get(id)
          return () => !!link?.active && room['links'].get(id) === link && audio.get(id) === track
        }, c.id)

        await b.client.evaluate(
          ({ room }, { id, transient }) => {
            const link = room['links'].get(id)!
            if (!transient) return link.control.close()
            Object.defineProperty(link.pc, 'connectionState', { value: 'disconnected', configurable: true })
            link.onState!()
          },
          { id: a.id, transient },
        )
        await expect
          .poll(() => b.client.evaluate(({ room }) => [room.state.phase, room.state.host]))
          .toEqual(['connected', ''])
        if (!transient)
          await expect
            .poll(() =>
              a.client.evaluate(({ room }, id) => room.state.members.find((m) => m.id === id)?.status, b.id),
            )
            .toBe('reconnecting')
        await b.client.evaluate(({ room }) => room.send('peer link'))
        await expect
          .poll(() =>
            c.client.evaluate(
              ({ room, detached }, id) => [
                room.state.host,
                room.state.messages.some((m) => m.from === id && m.text === 'peer link'),
                detached.has(id),
              ],
              b.id,
            ),
          )
          .toEqual([a.id, true, false])
        expect(await original.evaluate((check) => check())).toBe(true)

        if (transient) {
          await b.client.evaluate(({ room }, id) => {
            const link = room['links'].get(id)!
            Reflect.deleteProperty(link.pc, 'connectionState')
            link.onState!()
          }, a.id)
          await ready([a, b, c], a)
          expect(await ips(b)).toEqual(addresses)
          expect(await original.evaluate((check) => check())).toBe(true)
          expect(await c.client.evaluate(({ detached }, id) => detached.has(id), b.id)).toBe(false)
          return
        }

        await leave(b)
        await expect
          .poll(() => c.client.evaluate(({ room }, id) => room.state.members.some((m) => m.id === id), b.id))
          .toBe(false)
        // A cannot see the departure. Its ordered chat proves C has processed
        // a roster containing the still-reserved member before A vanishes.
        expect(
          await a.client.evaluate(({ room }, id) => {
            const status = room.state.members.find((m) => m.id === id)?.status
            room['syncRoster']()
            room.send('after roster')
            return status
          }, b.id),
        ).toBe('reconnecting')
        await expect
          .poll(() =>
            c.client.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'after roster')),
          )
          .toBe(true)
        await loseHost(a)
        await ready([c], null)
        expect(await ips(c)).toEqual({ [c.id]: addresses[c.id] })
      } finally {
        await Promise.all(guests.map((page) => page.close()))
      }
    },
  )
}
