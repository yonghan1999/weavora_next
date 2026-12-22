import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.goto('/mark.svg')
})

test('two-helper wire format refuses ambiguous stages, invalid IDs and channel changes', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const path = '/src/relay/relaySwitch.ts'
    const { Kind, readFrame, sendFrame }: typeof import('../../src/relay/relaySwitch') = await import(path)
    const [a, b, c] = [...'ABC'].map((k) => k.repeat(22))
    const payload = new Uint8Array(44).fill(20)
    let frame = new Uint8Array()
    const link = {
      sendRelay(data: Uint8Array) {
        frame = data.slice()
        return true
      },
    }
    sendFrame(link, Kind.game, b, payload, { via: c })
    const parse = () => readFrame(frame.slice().buffer, true)
    const request = parse()
    const valid =
      request?.kind === Kind.game &&
      request.id === b &&
      request.extra &&
      'via' in request.extra &&
      request.extra.via === c &&
      request.body.length === 44 &&
      !request.delivery
    const rejected = [!readFrame(frame.slice().buffer, false), !readFrame(frame.slice(0, -1).buffer, true)]
    for (const stage of [0x60, 0xa0, 0xe0]) {
      frame[0] = Kind.game | stage
      rejected.push(!parse())
    }
    sendFrame(link, Kind.game, b, payload, { origin: a })
    const mid = parse()
    const transit = mid?.extra && 'origin' in mid.extra && mid.extra.origin === a && !mid.delivery
    frame[25] = 0x2f
    rejected.push(!parse())
    sendFrame(link, Kind.game, b, payload, { via: b })
    rejected.push(!parse())
    return { valid, transit, rejected: rejected.every(Boolean) }
  })
  expect(result).toEqual({ valid: true, transit: true, rejected: true })
})

test('each helper enforces local consent, matches the exact path and releases both reservations', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const path = '/src/relay/relaySwitch.ts'
    const { Kind, RelaySwitch, readFrame, sendFrame }: typeof import('../../src/relay/relaySwitch') = await import(
      path
    )
    const [a, b, c, d, x] = [...'ABCDX'].map((k) => k.repeat(22))
    const games = new Set<string>()
    const delivered: string[] = []
    const forwards: string[] = []
    const switches = new Map<string, InstanceType<typeof RelaySwitch>>()
    const wire = (from: string, to: string) => ({
      sendRelay(packet: Uint8Array, fast: boolean) {
        const frame = readFrame(packet.slice().buffer, fast)
        if (!frame) throw Error('malformed frame')
        if (frame.delivery) {
          const via = frame.extra && 'via' in frame.extra ? frame.extra.via[0] : '-'
          delivered.push([frame.id[0], via, from[0], to[0], frame.kind, frame.body.length].join(''))
        } else {
          forwards.push(from[0] + to[0])
          if (forwards.length > 50) throw Error('loop')
          switches.get(to)?.forward(from, frame.id, frame.kind, frame.body, frame.extra)
        }
        return true
      },
    })
    let fresh = false
    for (const node of [c, d]) {
      const router = new RelaySwitch(
        (id) => wire(node, id),
        (id) => games.has(id),
        () => {},
        (helper, peer) => fresh && ((helper === c && peer === a) || (helper === d && peer === b)),
      )
      switches.set(node, router)
    }
    const load = () => [...switches.values()].map((s) => s.load)
    const send = (from: string, kind: number) => {
      const [one, two, to] = from === a ? [c, d, b] : [d, c, a]
      sendFrame(wire(from, one), kind, to, new Uint8Array(kind === Kind.game ? 64 : 40), { via: two })
    }
    send(a, Kind.offer)
    const stale = load()
    fresh = true
    delivered.length = 0
    send(a, Kind.offer)
    send(b, Kind.answer)
    const active = load()
    const second = switches.get(d)!
    second.tick()
    const nominated = second.delegated(c)
    const privateNomination =
      nominated?.origin === a && nominated.target === b && !second.delegated(b) && !second.rebalance(a)
    send(a, Kind.game)
    games.add(a)
    send(a, Kind.game)
    send(b, Kind.game)
    const pending = [...delivered]
    games.add(b)
    send(a, Kind.game)
    send(b, Kind.game)
    games.clear()
    send(a, Kind.voice)
    // An unrelated direct link cannot join or remove the existing circuit.
    sendFrame(wire(x, d), Kind.control, b, new Uint8Array(33), { origin: a })
    sendFrame(wire(x, d), Kind.stop, b, new Uint8Array(22), { origin: a })
    sendFrame(wire(a, c), Kind.stop, b, new Uint8Array(22))
    const preserved = load()
    const sent = [...delivered]
    switches.get(c)!.drop(a)
    const removed = load()
    send(a, Kind.control)
    return {
      stale,
      active,
      privateNomination,
      pending,
      sent,
      preserved,
      removed,
      after: delivered.slice(sent.length),
    }
  })
  expect(result).toEqual({
    stale: [0, 0],
    active: [1, 1],
    privateNomination: true,
    pending: ['ACDB140', 'BDCA240'],
    sent: ['ACDB140', 'BDCA240', 'ACDB464', 'BDCA464', 'ACDB540'],
    preserved: [1, 1],
    removed: [0, 0],
    after: ['BDCA622', 'ACDB622'],
  })
})

test('the second helper can sustain four double-hop calls and games including the longer headers', async ({
  page,
}) => {
  const time = Date.now()
  await page.clock.install({ time })
  await page.clock.pauseAt(time + 5000)
  const traffic = await page.evaluateHandle(async () => {
    const { Kind, RelaySwitch, readFrame }: typeof import('../../src/relay/relaySwitch') =
      await import('/src/relay/relaySwitch.ts')
    const counts = { delivered: 0, transit: 0, voice: 0, game: 0 }
    const link = {
      sendRelay(bytes: Uint8Array, fast: boolean) {
        if (!fast) return true
        const packet = readFrame(bytes.slice().buffer, fast)
        if (!packet?.extra) throw Error('Lost helper identity')
        if (packet.delivery) counts.delivered++
        else counts.transit++
        if (packet.kind === Kind.voice) counts.voice++
        if (packet.kind === Kind.game) counts.game++
        return true
      },
    }
    const router = new RelaySwitch(
      () => link,
      () => true,
      () => {},
      () => true,
    )
    const relay = 'E'.repeat(22)
    const pairs = [...'ABCD'].map((name, index) => [name.repeat(22), 'FGHI'[index].repeat(22)])
    const setup = new Uint8Array(32)
    for (const [a, b] of pairs) {
      router.forward(relay, b, Kind.offer, setup, { origin: a })
      router.forward(b, a, Kind.answer, setup, { via: relay })
    }
    // 140 B of Opus, 4 B sequence, 20 B authentication, 45 B route.
    // 1,048 B game frame including both endpoint IDs.
    const audio = new Uint8Array(164)
    const game = new Uint8Array(1048 - 45)
    setInterval(() => {
      for (const [a, b] of pairs) {
        router.forward(relay, b, Kind.game, game, { origin: a })
        router.forward(b, a, Kind.game, game, { via: relay })
        router.forward(relay, b, Kind.voice, audio, { origin: a })
        router.forward(b, a, Kind.voice, audio, { via: relay })
      }
    }, 20)
    return () => ({ ...counts, pairs: router.load })
  })
  await page.clock.runFor(10_000)
  expect(await traffic.evaluate((read) => read())).toEqual({
    delivered: 4000,
    transit: 4000,
    voice: 4000,
    game: 4000,
    pairs: 4,
  })
})
