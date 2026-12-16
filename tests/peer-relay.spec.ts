import { expect, test as base, type Page } from '@playwright/test'

async function player(page: Page, name: string, ping?: number) {
  await page.route('**/relay-test', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Relay</title>' }),
  )
  await page.goto('/relay-test')
  return page.evaluateHandle(
    async ({ name, ping }) => {
      const rtc = '/src/rtc.ts'
      const audio = '/src/audio.ts'
      const transport = '/src/rtcTransport.ts'
      const relaySwitch = '/src/relaySwitch.ts'
      const { Kind }: typeof import('../src/relaySwitch') = await import(relaySwitch)
      const { Room }: typeof import('../src/rtc') = await import(rtc)
      const { Voice, audioDefaults }: typeof import('../src/audio') = await import(audio)
      const { withoutCandidates }: typeof import('../src/rtcTransport') = await import(transport)

      const tracks = new Set<string>()
      const errors: string[] = []
      const packets: [string, number, number][] = []
      const voice = new Voice(
        { ...audioDefaults, muted: name === 'A' || name === 'D' },
        (error) => errors.push(error),
        (muted) => room.flags({ muted }),
      )
      const room = new Room(
        { name, avatar: '' },
        { allowLocal: true, stun: [], server: '', lan: '', track: voice.track },
        () => {},
        (id, track) => {
          if (track) tracks.add(id)
          else tracks.delete(id)
          voice.remote(id, track)
        },
        (id, packet) =>
          packets.push([id, packet.length, packet.every((n) => n === packet[0]) ? packet[0] : -1]),
      )
      await voice.open()

      if (name === 'A') room.create('Relay', 5)

      let forwarded = 0
      let voiceFrameBytes = 0
      const blocked = new Set<string>()
      let stalled: import('../src/rtcLink').Link | undefined
      const samples = new Map<string, number>()
      const create = room['link'].bind(room)
      room['link'] = (peer) => {
        const link = create(peer)
        // Count only frames marked as forwarded, excluding route reports.
        const send = link.sendRelay.bind(link)
        link.sendRelay = (data, fast) => {
          const sent = send(data, fast)
          if (sent && data[0] & 128) forwarded++
          if (sent && data[0] === Kind.voice) voiceFrameBytes = data.byteLength
          return sent
        }
        if (ping !== undefined) {
          // Keep both relays usable but give the non-host D a faster route.
          const stats = link.stats.bind(link)
          link.stats = async () => {
            const measured = await stats()
            samples.set(link.peer, (samples.get(link.peer) ?? 0) + 1)
            return { ...measured, ping }
          }
        }
        if (peer && blocked.has(peer)) {
          // Remove candidates before signing only the isolated pairs' offers and answers.
          // All other connections, authentication and data channels are real.
          const describe = link.describe.bind(link)
          link.describe = async (...args) => {
            const sdp = await describe(...args)
            stalled = link
            return withoutCandidates(sdp)
          }
        }
        return link
      }
      return {
        room,
        tracks,
        packets,
        errors,
        forwarded: () => forwarded,
        voiceFrameBytes: () => voiceFrameBytes,
        samples: (id: string) => samples.get(id) ?? 0,
        latency(ms: number) {
          ping = ms
          samples.clear()
        },
        member: (id: string) => room.state.members.find((m) => m.id === id),
        audible: (id: string) => voice.level(id) > 0.1,
        block(id: string) {
          blocked.add(id)
        },
        stalled: () => !!stalled,
        restore() {
          blocked.clear()
          // End just this attempt without waiting out ICE. Room controls the retry.
          stalled?.onClose?.()
        },
      }
    },
    { name, ping },
  )
}

type Player = Awaited<ReturnType<typeof player>>
const test = base.extend<{
  extra: boolean
  peers: { a: Player; b: Player; c: Player; via: Player; bid: string; cid: string }
}>({
  extra: false,
  peers: async ({ browser, page, extra }, use) => {
    // Separate browser contexts give each player an independent device identity.
    const guests = await Promise.all(Array.from({ length: extra ? 3 : 2 }, () => browser.newPage()))
    try {
      const [a, b, c, d] = await Promise.all([
        player(page, 'A', extra ? 160 : undefined),
        player(guests[0], 'B'),
        player(guests[1], 'C'),
        ...(extra ? [player(guests[2], 'D', 5)] : []),
      ])
      const bid = await b.evaluate(({ room }) => room.state.me)
      const cid = await c.evaluate(({ room }) => room.state.me)
      await b.evaluate(({ block }, id) => block(id), cid)
      await c.evaluate(({ block }, id) => block(id), bid)
      for (const guest of d ? [d, b, c] : [b, c]) {
        await join(a, guest)
        if (d && guest === b) await connected(d, bid)
      }
      for (const guest of [b, c])
        await expect.poll(() => guest.evaluate(({ stalled }) => stalled())).toBe(true)
      await use({ a, b, c, via: d ?? a, bid, cid })
    } finally {
      await Promise.all(guests.map((guest) => guest.close()))
    }
  },
})

async function join(a: Player, guest: Player) {
  const invite = await a.evaluate(({ room }) => room.offer())
  const answer = await guest.evaluate(async ({ room }, invite) => {
    await room.join(invite)
    return room.state.answer
  }, invite)
  await a.evaluate(({ room }, answer) => room.accept(answer), answer)
  await expect.poll(() => guest.evaluate(({ room }) => room.state.phase)).toBe('connected')
}

async function connected(player: Player, id: string, via?: string) {
  const path = via ? 'relay' : expect.stringMatching(/^(direct|nat)$/)
  await expect
    .poll(
      () =>
        player.evaluate(({ member }, id) => {
          const peer = member(id)
          return [peer?.status, peer?.path, peer?.via]
        }, id),
      { timeout: 20000 },
    )
    .toEqual(['connected', path, via])
}

async function hear(player: Player, id: string) {
  await expect
    .poll(() => player.evaluate(({ audible }, id) => audible(id), id), { intervals: [25] })
    .toBe(true)
}

async function relay(b: Player, c: Player, via: Player) {
  const id = await via.evaluate(({ room }) => room.state.me)
  const bid = await b.evaluate(({ room }) => room.state.me)
  const cid = await c.evaluate(({ room }) => room.state.me)
  await Promise.all([connected(b, cid, id), connected(c, bid, id)])
  await Promise.all([hear(b, cid), hear(c, bid)])
  expect(await via.evaluate(({ forwarded }) => forwarded())).toBeGreaterThan(0)
  expect(await via.evaluate(({ room }) => room.state.relayPairs)).toBe(1)
}

async function enableGame(b: Player, c: Player, ...others: Player[]) {
  await Promise.all([b, c].map((guest) => guest.evaluate(({ room }) => room.flags({ game: true }))))
  for (const player of [b, c, ...others])
    await expect
      .poll(() => player.evaluate(({ room }) => room.state.members.filter((m) => m.game).length))
      .toBe(2)
}

async function checkChat(players: Player[], expected: string[][]) {
  for (const player of players) {
    await expect
      .poll(() =>
        player.evaluate(({ room }) =>
          room.state.messages
            .filter((m) => m.from)
            .map((m) => [m.text, m.from, m.name])
            .sort(),
        ),
      )
      .toEqual(expected)
    expect(await player.evaluate(({ errors }) => errors)).toEqual([])
  }
}

test('B and C exchange voice, messages, profile updates and game packets via A until eviction', async ({
  peers: { a, b, c, bid, cid },
}) => {
  await relay(b, c, a)
  // B and C each send the same microphone to A directly and to one
  // another via A. The relay encoder must not lower the direct Opus rate.
  const aid = await a.evaluate(({ room }) => room.state.me)
  for (const player of [b, c]) {
    await expect
      .poll(() =>
        player.evaluate(async ({ room, voiceFrameBytes }, id) => {
          const stats = await room['links'].get(id)!.pc.getStats()
          const audio = [...stats.values()].find((r) => r.type === 'outbound-rtp' && r.kind === 'audio')
          if (!audio?.packetsSent) return
          return [stats.get(audio.codecId)?.clockRate, audio.targetBitrate, voiceFrameBytes()]
        }, aid),
      )
      // 56 kbit/s at 20 ms per frame plus sequence, encryption and routing.
      .toEqual([48000, 256000, 140 + 4 + 20 + 23])
  }
  // A relay is never permission to use another player's upload for bulk data.
  await expect(
    b.evaluate(({ room }, id) => room.files.send(id, new File(['x'], 'test.bin')), cid),
  ).rejects.toThrow(/直连/)
  await expect(c.evaluate(({ room }, id) => room.screens.start([id]), bid)).rejects.toThrow(/直连/)
  await b.evaluate(({ room }) => room.profile({ name: 'Bee', avatar: '' }))
  await enableGame(b, c, a)
  await expect
    .poll(() => c.evaluate(({ member }, id) => member(id), bid))
    .toMatchObject({ name: 'Bee', muted: false, game: true })
  await b.evaluate(({ room }, id) => {
    // A peer can seal arbitrary data, but this path grants no authority to
    // change membership, evict the recipient, or impersonate the host.
    const relay = room['relay']
    const session = relay['peers'].get(id)!.active!
    relay['send'](session, { type: 'roster', list: [] })
    relay['send'](session, { type: 'bye', kicked: true })
    relay['send'](session, { type: 'chat', from: room.state.host, text: 'signed by B' })
    room.send('from B')
    room.game(id, new Uint8Array(1500).fill(7))
  }, cid)
  await c.evaluate(({ room }, id) => {
    room.send('from C')
    room.game(id, new Uint8Array(20).fill(9))
  }, bid)
  await expect.poll(() => b.evaluate(({ packets }) => packets)).toEqual([[cid, 20, 9]])
  await expect.poll(() => c.evaluate(({ packets }) => packets)).toEqual([[bid, 1500, 7]])
  expect(await a.evaluate(({ packets }) => packets)).toEqual([])
  const messages = [
    ['from B', bid, 'Bee'],
    ['from C', cid, 'C'],
  ]
  await checkChat([a, b], messages)
  await checkChat([c], [...messages, ['signed by B', bid, 'Bee']])
  expect(await c.evaluate(({ room }) => [room.state.phase, room.state.members.length])).toEqual([
    'connected',
    3,
  ])
  await a.evaluate(({ room }, id) => room.kick(id), cid)
  await expect
    .poll(() => c.evaluate(({ room, tracks }) => [room.state.phase, tracks.size]))
    .toEqual(['closed', 0])
  for (const player of [a, b])
    await expect
      .poll(() => player.evaluate(({ member, tracks }, id) => [!!member(id), tracks.has(id)], cid))
      .toEqual([false, false])
  expect(await a.evaluate(({ room }) => room.state.relayPairs ?? 0)).toBe(0)
})

test('a background retry restores direct traffic and stops host forwarding', async ({
  peers: { a, b, c, bid, cid },
}) => {
  await relay(b, c, a)
  await Promise.all([b, c].map((guest) => guest.evaluate(({ restore }) => restore())))
  await b.evaluate(({ room }) => room.send('during retry'))
  await expect
    .poll(() => c.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'during retry')))
    .toBe(true)
  await Promise.all([connected(b, cid), connected(c, bid)])
  await expect.poll(() => a.evaluate(({ room }) => room.state.relayPairs ?? 0)).toBe(0)
  const count = await a.evaluate(({ forwarded }) => forwarded())
  await Promise.all([hear(b, cid), hear(c, bid)])
  await enableGame(b, c)
  await b.evaluate(({ room }, id) => room.game(id, new Uint8Array(100).fill(5)), cid)
  await expect.poll(() => c.evaluate(({ packets }) => packets)).toEqual([[bid, 100, 5]])
  expect(await a.evaluate(({ forwarded }) => forwarded())).toBe(count)
})

test.describe('four players', () => {
  test.use({ extra: true })
  test('move from D to A only after a sustained latency increase while D stays online', async ({
    peers: { a, b, c, via: d, bid, cid },
  }) => {
    await relay(b, c, d)
    const did = await d.evaluate(({ room }) => room.state.me)
    await d.evaluate(({ latency }) => latency(260))
    // One full reporting interval elapsed since the first higher measurement.
    await expect
      .poll(() => d.evaluate(({ samples }, id) => samples(id), bid), { timeout: 8000 })
      .toBeGreaterThanOrEqual(2)
    expect(await b.evaluate(({ member }, id) => member(id)?.via, cid)).toBe(did)
    expect(await c.evaluate(({ member }, id) => member(id)?.via, bid)).toBe(did)

    await relay(b, c, a)
    await expect.poll(() => d.evaluate(({ room }) => room.state.relayPairs)).toBe(0)
    await Promise.all([connected(d, bid), connected(d, cid)])
    await b.evaluate(({ room }) => room.send('from B'))
    await c.evaluate(({ room }) => room.send('from C'))
    await checkChat(
      [a, b, c, d],
      [
        ['from B', bid, 'B'],
        ['from C', cid, 'C'],
      ],
    )
  })

  test('a regular teammate D relays first and A takes over when D leaves', async ({
    peers: { a, b, c, via: d, bid, cid },
  }) => {
    await relay(b, c, d)
    expect(await a.evaluate(({ room }) => room.state.relayPairs ?? 0)).toBe(0)
    await enableGame(b, c, d, a)
    await c.evaluate(({ room }, id) => room.game(id, new Uint8Array(100).fill(3)), bid)
    await expect.poll(() => b.evaluate(({ packets }) => packets)).toEqual([[cid, 100, 3]])
    await d.evaluate(({ room }) => room.leave())
    await relay(b, c, a)
    await b.evaluate(({ room }, id) => {
      room.send('after D left')
      room.game(id, new Uint8Array(100).fill(4))
    }, cid)
    await expect.poll(() => c.evaluate(({ packets }) => packets)).toEqual([[bid, 100, 4]])
    await expect
      .poll(() =>
        c.evaluate(
          ({ room }, id) => room.state.messages.filter((m) => m.from === id).map((m) => m.text),
          bid,
        ),
      )
      .toEqual(['after D left'])
  })
})

test.describe('five players', () => {
  test.use({ extra: true })
  test('three blocked pairs share two similarly fast relays without moving all pairs at once', async ({
    peers: { a, b, c, via: d, bid, cid },
    browser,
  }) => {
    test.setTimeout(65_000)
    const page = await browser.newPage()
    try {
      const e = await player(page, 'E')
      const eid = await e.evaluate(({ room }) => room.state.me)
      for (const other of [b, c]) await other.evaluate(({ block }, id) => block(id), eid)
      await e.evaluate(({ block }, ids) => ids.forEach(block), [bid, cid])
      await join(a, e)
      const load = () => Promise.all([a, d].map((v) => v.evaluate(({ room }) => room.state.relayPairs ?? 0)))
      // D's second leg starts 155 ms faster. B, C and E can reach only A and D.
      await expect.poll(load, { timeout: 20_000 }).toEqual([0, 3])
      await d.evaluate(({ latency }) => latency(160))
      await expect.poll(load, { timeout: 23_000 }).toEqual([1, 2])
      const sample = () => d.evaluate(({ samples }, id) => samples(id), bid)
      const n = await sample()
      await expect.poll(sample, { timeout: 15_000 }).toBeGreaterThanOrEqual(n + 3)
      expect(await load()).toEqual([1, 2])
      for (const p of [b, c, e]) {
        const rtts = await p.evaluate(({ room }) =>
          room.state.members.filter((m) => m.path === 'relay').map((m) => m.relayPing),
        )
        expect(rtts).toEqual([expect.any(Number), expect.any(Number)])
      }
      await e.evaluate(({ room }) => room.send('balanced'))
      await checkChat([a, b, c, d, e], [['balanced', eid, 'E']])
    } finally {
      await page.close()
    }
  })
})
