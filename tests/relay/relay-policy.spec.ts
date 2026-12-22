import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.goto('/mark.svg')
})

test('only bounded load and unique peer measurements enter the relay table', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const path = '/src/relay/relayPolicy.ts'
    const { parseReport, maxRate }: typeof import('../../src/relay/relayPolicy') = await import(path)
    const id = 'A'.repeat(22)
    const report = { pairs: 1, rate: 0.5, peers: [{ id, ping: 0, loss: 0.5, name: 'extra' }] }
    const invalid = [
      null,
      {},
      { ...report, rebalance: true },
      ...[-1, 1.2, 5, '0'].map((pairs) => ({ ...report, pairs })),
      ...[-1, Infinity, NaN, maxRate * 2 + 1].map((rate) => ({ ...report, rate })),
      ...[
        null,
        [null],
        [{ id: 'short' }],
        [{ id }, { id }],
        [{ id, ping: -1 }],
        [{ id, ping: null }],
        [{ id, loss: '0' }],
        [{ id, loss: 101 }],
        Array.from({ length: 12 }, (_, n) => ({ id: String(n).padStart(22, '0') })),
      ].map((peers) => ({ ...report, peers })),
    ]
    return {
      rejects: invalid.every((bad) => parseReport(bad) === undefined),
      valid: parseReport(report),
      fresh: !!parseReport({ ...report, peers: [{ id }] }),
    }
  })
  expect(result).toEqual({
    rejects: true,
    valid: { pairs: 1, rate: 0.5, peers: [{ id: 'A'.repeat(22), ping: 0, loss: 0.5 }] },
    fresh: true,
  })
})

test('both direct legs must qualify and new pairs cannot take the reserved capacity', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const path = '/src/relay/relayPolicy.ts'
    const { rankRoutes, maxRate }: typeof import('../../src/relay/relayPolicy') = await import(path)
    const route = (id: string, ping = 10, loss = 0, pairs = 0, rate = 0) => ({
      id,
      leg: { ping: 50, loss: 1 },
      report: { peers: [{ id: 'C', ping, loss }], pairs, rate },
    })
    return rankRoutes('B', 'C', [
      route('B'),
      route('C'),
      { ...route('missing'), report: { peers: [], pairs: 0, rate: 0 } },
      route('slow', 251),
      route('lossy', 50, 7.1),
      route('limit', 250, 7),
      route('full', 5, 0, 4),
      route('busy', 5, 0, 1, maxRate * 0.8),
      route('loaded', 10, 0, 1, maxRate / 2), // +40
      route('bad-loss', 10, 3), // +36
      route('one-pair', 10, 0, 1), // +24
      route('idle', 30), // +20
      route('fast', 10),
      { ...route('unknown'), leg: {} },
    ])
  })
  expect(result).toEqual(['fast', 'idle', 'one-pair', 'bad-loss', 'loaded', 'unknown', 'limit'])
})

test('an active pair ignores its own load and small differences but can migrate or lose a bad relay', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const path = '/src/relay/relayPolicy.ts'
    const { rankRoutes, maxRate }: typeof import('../../src/relay/relayPolicy') = await import(path)
    const route = (id: string, ping: number, pairs: number, rate: number) => ({
      id,
      leg: { ping, loss: 0 },
      report: { peers: [{ id: 'C', ping: 20, loss: 0 }], pairs, rate, rebalance: 'C' },
    })
    const rank = (ping: number, pairs: number, rate = 0) =>
      rankRoutes('B', 'C', [route('D', 10, 0, 0), route('A', ping, pairs, rate)], 'A')
    return [rank(10, 1, maxRate), rank(45, 1), rank(46, 1), rank(10, 4, maxRate), rank(281, 1)]
  })
  expect(result).toEqual([['A', 'D'], ['A', 'D'], ['D', 'A'], ['D', 'A'], ['D']])
})

test('equal routes distribute by peer pair independent of member order and who dials', async ({ page }) => {
  const counts = await page.evaluate(async () => {
    const path = '/src/relay/relayPolicy.ts'
    const { rankRoutes }: typeof import('../../src/relay/relayPolicy') = await import(path)
    const counts: Record<string, number> = {}
    for (let i = 0; i < 100; i++) {
      const me = String(i).padStart(22, '0')
      const peer = 'C'.repeat(22)
      const choices = ['A', 'D'].map((id) => ({
        id: id.repeat(22),
        leg: {},
        report: { peers: [{ id: peer }, { id: me }], pairs: 0, rate: 0 },
      }))
      const [first] = rankRoutes(me, peer, choices)
      if (rankRoutes(peer, me, choices.reverse())[0] !== first) throw Error('asymmetric tie')
      counts[first[0]] = (counts[first[0]] ?? 0) + 1
    }
    return counts
  })
  expect(counts.A).toBeGreaterThan(30)
  expect(counts.D).toBeGreaterThan(30)
})

test('only one pair moves to spread load, while a slow end-to-end path always counts', async ({ page }) => {
  const winners = await page.evaluate(async () => {
    const path = '/src/relay/relayPolicy.ts'
    const { rankRoutes }: typeof import('../../src/relay/relayPolicy') = await import(path)
    const peers = ['C', 'D', 'E', 'F'].map((id) => ({ id, ping: 15, loss: 0 }))
    const rank = (peer: string, measured: number) =>
      rankRoutes(
        'B',
        peer,
        [
          {
            id: 'A',
            leg: { ping: 15, loss: 0 },
            report: { peers, pairs: 4, rate: 0, rebalance: 'D' },
            measured,
          },
          { id: 'G', leg: { ping: 15, loss: 0 }, report: { peers, pairs: 0, rate: 0 } },
        ],
        'A',
      )
    return [peers.map((p) => rank(p.id, 30)[0]), rank('C', 100), rank('F', 301)]
  })
  expect(winners).toEqual([['A', 'G', 'A', 'A'], ['G', 'A'], ['G']])
})

test('two-helper reports use fresh, bounded non-recursive neighbour measurements', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const path = '/src/relay/relayPolicy.ts'
    const { parseReport, rankRoutes }: typeof import('../../src/relay/relayPolicy') = await import(path)
    const [a, b, c, d, e] = [...'ABCDE'].map((s) => s.repeat(22))
    const peer = (id: string) => ({ id, ping: 20, loss: 0, jitter: 1, pressure: 0 })
    const bridge = { id: d, peers: [peer(b)], pairs: 1, rate: 0, age: 6700 }
    const report = { peers: [peer(d)], pairs: 0, rate: 0, bridges: [bridge] }
    const bad = [
      null,
      [...report.bridges, bridge],
      [{ ...bridge, id: e }],
      [{ ...bridge, age: -1 }],
      [{ ...bridge, age: 10001 }],
      [{ ...bridge, bridges: [bridge] }],
      [{ ...bridge, pairs: 5 }],
      [{ ...bridge, peers: [peer(b), peer(b)] }],
      [{ ...bridge, peers: [{ ...peer(b), jitter: Infinity }] }],
      [{ ...bridge, peers: [{ ...peer(b), pressure: -1 }] }],
    ]
    const route = (age: number) =>
      rankRoutes(a, b, [{ id: c, leg: peer(c), report: parseReport(report)!, age }])
    return {
      rejected: bad.every((bridges) => !parseReport({ ...report, bridges })),
      fresh: route(3300),
      stale: route(3301),
      id: c + '/' + d,
    }
  })
  expect(results.rejected).toBeTruthy()
  expect(results.fresh).toEqual([results.id])
  expect(results.stale).toEqual([])
})

test('prefer one good helper and reject loops, overcommitment and bad quality on any leg', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const path = '/src/relay/relayPolicy.ts'
    const { rankRoutes, maxRate }: typeof import('../../src/relay/relayPolicy') = await import(path)
    const leg = { ping: 10, loss: 0.5, jitter: 2 }
    const middle = { id: 'D', ...leg }
    const last = { id: 'B', ...leg }
    const report = { peers: [middle], pairs: 0, rate: 0 }
    const next = { id: 'D', peers: [last], pairs: 0, rate: 0, age: 0 }
    const chain = { id: 'C', leg, report: { ...report, bridges: [next] } }
    const single = (id: string, q: object) => ({
      id,
      leg,
      report: { ...report, peers: [{ ...last, ...q }] },
    })
    const rejects = [
      { ...chain, leg: { ...leg, ping: 281 } },
      { ...chain, report: { ...chain.report, peers: [{ ...middle, loss: 7.1 }] } },
      { ...chain, report: { ...chain.report, pairs: 4 } },
      ...[
        { peers: [{ ...last, jitter: 87 }] },
        { peers: [{ ...last, pressure: 100 }] },
        { rate: maxRate * 0.8 },
        { pairs: 4 },
        ...['A', 'B', 'C'].map((id) => ({ id })),
      ].map((change) => ({
        ...chain,
        report: {
          ...report,
          peers: [{ ...middle, ...('id' in change ? { id: change.id } : {}) }],
          bridges: [{ ...next, ...change }],
        },
      })),
    ]
    return {
      all: rankRoutes('A', 'B', [
        chain,
        single('E', { ping: 23 }),
        single('F', { ping: 10, jitter: 23 }),
        single('G', { ping: 12, pressure: 75 }),
      ]),
      // If D is replaced by B, C is still a legitimate single helper,
      // but a route A -> C -> B -> B would revisit its endpoint.
      rejected: rejects.every((candidate) => !rankRoutes('A', 'B', [candidate]).some((s) => s.includes('/'))),
    }
  })
  expect(result).toEqual({ all: ['E', 'F', 'G', 'C/D'], rejected: true })
})

test('avoid a poor single helper when two teammates are substantially faster; observe actual encrypted loss', async ({
  page,
}) => {
  const ranked = await page.evaluate(async () => {
    const { rankRoutes }: typeof import('../../src/relay/relayPolicy') = await import('/src/relay/relayPolicy.ts')
    const leg = { ping: 10, loss: 0 }
    const chain = {
      id: 'C',
      leg,
      report: {
        peers: [{ ...leg, id: 'D' }],
        pairs: 0,
        rate: 0,
        bridges: [{ id: 'D', pairs: 0, rate: 0, age: 0, peers: [{ ...leg, id: 'B' }] }],
      },
    }
    const rank = (ping: number, measuredLoss = 0) =>
      rankRoutes(
        'A',
        'B',
        [
          chain,
          { id: 'E', leg, measuredLoss, report: { pairs: 1, rate: 0, peers: [{ id: 'B', ping, loss: 0 }] } },
        ],
        'E',
      )
    return [rank(70), rank(240), rank(20, 10)]
  })
  expect(ranked).toEqual([['E', 'C/D'], ['C/D', 'E'], ['C/D']])
})

test('a busy second helper nominates just one pair, including when first helpers differ', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const { rankRoutes, parseReport }: typeof import('../../src/relay/relayPolicy') =
      await import('/src/relay/relayPolicy.ts')
    const [a, b, c, d, e, f, g, h] = [...'ABCDEFGH'].map((k) => k.repeat(22))
    const leg = { ping: 10, loss: 0 }
    const legTo = (id: string) => ({ ...leg, id })
    function choose(origin: string, target: string, via: string) {
      const route = (id: string, next: string, active: boolean) => ({
        id,
        leg,
        report: {
          peers: [legTo(next)],
          pairs: active ? 1 : 0,
          rate: 0,
          rebalance: target,
          bridges: [
            {
              id: next,
              peers: [legTo(g), legTo(h)],
              age: 10,
              pairs: active ? 4 : 0,
              rate: 0,
              rebalance: active ? g : undefined,
            },
          ],
        },
      })
      const active = via + '/' + e
      return rankRoutes(origin, target, [route(via, e, true), route(c, f, false)], active)[0] === active
    }
    const report = { peers: [legTo(g)], rate: 0, pairs: 1 }
    const invalid = [
      null,
      0,
      { origin: a, target: 'short' },
      { origin: a, target: h },
      { origin: h, target: g },
      { origin: g, target: g },
    ]
    return {
      nominatedStays: choose(a, g, b),
      otherStays: choose(b, h, d),
      rejected: invalid.every((delegated) => !parseReport({ ...report, delegated })),
      valid: !!parseReport({ ...report, delegated: { origin: a, target: g } }),
      invalidBridge: !parseReport({ ...report, bridges: [{ ...report, id: g, age: 0, rebalance: h }] }),
    }
  })
  expect(result).toEqual({
    nominatedStays: false,
    otherStays: true,
    rejected: true,
    valid: true,
    invalidBridge: true,
  })
})

test('encrypted counters distinguish game and voice loss, allow in-flight frames and reset after silence', async ({
  page,
}) => {
  const samples = await page.evaluate(async () => {
    const { DeliveryWindow }: typeof import('../../src/relay/relayPolicy') = await import('/src/relay/relayPolicy.ts')
    const quality = new DeliveryWindow()
    const result = []
    quality.received.voice = 99
    quality.sample({ voice: 100, game: 0 })
    result.push(quality.loss)
    quality.received.voice += 100
    quality.received.game = 75
    quality.sample({ voice: 200, game: 100 })
    result.push(quality.loss)
    quality.acknowledge(45)
    result.push(quality.loss)
    quality.acknowledge(999)
    quality.sample({ voice: 300, game: 100 })
    result.push(quality.loss)
    quality.sample({ voice: 300, game: 120 })
    result.push(quality.loss ?? null)
    quality.sample({ voice: -1, game: NaN })
    quality.received.game += 100
    quality.sample({ voice: 300, game: 220 })
    result.push(quality.loss)
    return result
  })
  expect(samples).toEqual([0, 24, 45, 99, null, 0])
})
