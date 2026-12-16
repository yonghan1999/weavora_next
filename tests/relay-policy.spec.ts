import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.goto('/mark.svg')
})

test('only bounded load and unique peer measurements enter the relay table', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const path = '/src/relayPolicy.ts'
    const { parseReport, maxRate }: typeof import('../src/relayPolicy') = await import(path)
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
    const path = '/src/relayPolicy.ts'
    const { rankRoutes, maxRate }: typeof import('../src/relayPolicy') = await import(path)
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
    const path = '/src/relayPolicy.ts'
    const { rankRoutes, maxRate }: typeof import('../src/relayPolicy') = await import(path)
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
    const path = '/src/relayPolicy.ts'
    const { rankRoutes }: typeof import('../src/relayPolicy') = await import(path)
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
    const path = '/src/relayPolicy.ts'
    const { rankRoutes }: typeof import('../src/relayPolicy') = await import(path)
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
