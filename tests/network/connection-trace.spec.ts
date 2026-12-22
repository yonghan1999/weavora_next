import { expect, test } from '@playwright/test'
import { ConnectionTrace } from '../../src/network/connectionTrace'
import type { Link } from '../../src/rtc/rtcLink'

function checkingLink(
  trace: ConnectionTrace,
  stats: () => Promise<Map<string, unknown>>,
  turn = false,
  started = true,
) {
  const pc = Object.assign(new EventTarget(), { getStats: stats, iceConnectionState: 'checking' })
  const link = {
    pc,
    turn,
    peer: 'private-peer',
    game: new EventTarget(),
    file: new EventTarget(),
    screen: new EventTarget(),
  } as unknown as Link
  trace.observe(link, (ip) => (ip.startsWith('10.') ? undefined : ip))
  if (started) pc.dispatchEvent(new Event('iceconnectionstatechange'))
  return link
}

function pairs(count = 3) {
  const pair = {
    type: 'candidate-pair',
    transportId: 'transport',
    localCandidateId: 'local4',
    remoteCandidateId: 'remote4',
    state: 'in-progress',
    requestsSent: count,
    requestsReceived: 0,
    responsesSent: 0,
    responsesReceived: 0,
    toJSON: () => 'private-json',
  }
  return new Map<string, unknown>([
    ['transport', { type: 'transport', selectedCandidatePairId: 'private-id' }],
    ['local4', { address: '203.0.113.1', candidateType: 'srflx', port: 54321 }],
    ['remote4', { address: 'hidden.local', candidateType: 'host' }],
    ['remote6', { ip: '2001:db8::1', candidateType: 'prflx' }],
    ['first', { ...pair, id: 'first' }],
    ['second', { ...pair, id: 'second', requestsSent: 1, responsesSent: undefined }],
    [
      'private-id',
      {
        ...pair,
        id: 'private-id',
        state: 'succeeded',
        localCandidateId: 'missing',
        remoteCandidateId: 'remote6',
        responsesReceived: 1,
      },
    ],
    ['redacted', { type: 'candidate-pair', remoteCandidateId: 'remote4', requestsSent: 'private' }],
  ])
}

test('ICE summaries group visible checks by address family, omit missing counts and remove identifiers', async () => {
  const trace = new ConnectionTrace()
  const link = checkingLink(trace, async () => pairs())
  for (const address of ['10.0.0.2', '203.0.113.1', '203.0.113.2', '2001:db8::1'])
    link.pc.dispatchEvent(
      Object.assign(new Event('icecandidate'), {
        candidate: { address, protocol: 'udp', type: 'srflx', url: 'private-url' },
      }),
    )
  trace.record('path.release', link)
  link.closed = true
  await Promise.resolve()
  const report = trace.report()
  const { events, checks } = JSON.parse(report)
  expect(report).not.toMatch(/private|203\.0|2001:db8|54321|hidden\.local/)
  expect(events.filter((e: { event: string }) => e.event === 'ice.gathered')).toEqual([
    expect.objectContaining({ v4: 1, srflx: 1 }),
    expect.objectContaining({ v6: 1, srflx: 1 }),
  ])
  expect(checks).toEqual([
    {
      ms: expect.any(Number),
      path: 1,
      family: 4,
      pairs: 2,
      requestsSent: 4,
      requestsReceived: 0,
      responsesReceived: 0,
      prflx: 0,
      selected: 0,
      succeeded: 0,
    },
    {
      ms: expect.any(Number),
      path: 1,
      family: 6,
      pairs: 1,
      requestsSent: 3,
      requestsReceived: 0,
      responsesSent: 0,
      responsesReceived: 1,
      prflx: 1,
      selected: 1,
      succeeded: 1,
    },
    { ms: expect.any(Number), path: 1, family: 0, pairs: 1 },
  ])
  trace.close()
})

test('ICE summary captures late checks on release and ignores stale reads, empty teardown and stopped traces', async () => {
  const trace = new ConnectionTrace()
  let resolve!: (stats: Map<string, unknown>) => void
  const deferred = new Promise<Map<string, unknown>>((done) => {
    resolve = done
  })
  let reads = 0
  const old = checkingLink(trace, () => (++reads === 1 ? deferred : Promise.resolve(pairs(12))))
  let second = 0
  const next = checkingLink(trace, async () => (++second === 1 ? pairs(6) : new Map([['transport', {}]])))
  await expect.poll(() => JSON.parse(trace.report()).checks.length).toBe(3)
  trace.record('path.release', old)
  trace.record('channel.control', next)
  next.channelOpened = true
  trace.record('path.release', next)
  resolve(pairs(999))
  await Promise.resolve()
  const { checks } = JSON.parse(trace.report())
  expect(reads).toBe(2)
  expect(second).toBe(2)
  expect(checks.filter((row: { family: number }) => row.family === 4)).toEqual([
    expect.objectContaining({ path: 2, requestsSent: 7 }),
    expect.objectContaining({ path: 1, requestsSent: 13 }),
  ])
  trace.record(
    'path.release',
    checkingLink(trace, async () => pairs(42)),
  )
  trace.close()
  await Promise.resolve()
  expect(JSON.parse(trace.report()).checks).toEqual([])
})

test('candidate gathering errors stay separate from TURN credential timeouts and are never serialized raw', async () => {
  const trace = new ConnectionTrace()
  const direct = checkingLink(trace, async () => {
    throw Error('private')
  })
  let turnReads = 0
  const turn = checkingLink(
    trace,
    async () => {
      turnReads++
      return pairs()
    },
    true,
  )
  for (const link of [direct, turn]) {
    link.pc.dispatchEvent(
      Object.assign(new Event('icecandidateerror'), {
        errorCode: 701,
        errorText: 'private-url',
        address: 'private-address',
      }),
    )
    trace.record('path.release', link)
  }
  trace.record('turn.timeout')
  await Promise.resolve()
  const report = trace.report()
  const { events, checks } = JSON.parse(report)
  expect(report).not.toContain('private')
  expect(turnReads).toBe(0)
  expect(checks).toEqual([])
  expect(events.filter((e: { event: string }) => e.event === 'ice.unreachable')).toMatchObject([
    { path: 1 },
    { path: 2, turn: 1 },
  ])
  expect(events.filter((e: { event: string }) => e.event === 'turn.timeout')).toHaveLength(1)
  trace.close()
})

test('ICE summary history stays bounded through repeated failed attempts', async () => {
  const trace = new ConnectionTrace()
  for (let i = 0; i < 90; i++)
    trace.record(
      'path.release',
      checkingLink(trace, async () => pairs(i)),
    )
  await Promise.resolve()
  const report = trace.report()
  expect(Buffer.byteLength(report)).toBeLessThanOrEqual(256 * 1024)
  const checks = JSON.parse(report).checks
  expect(checks).toHaveLength(64 * 3)
  expect(checks[0].path).toBe(27)
  expect(checks.at(-1).path).toBe(90)
  trace.close()
})

test('an applied empty description can report no pairs, warm sockets never trigger a read', async () => {
  const trace = new ConnectionTrace()
  let reads = 0
  const read = async () => {
    reads++
    return new Map([['transport', { type: 'transport' }]])
  }
  const warm = checkingLink(trace, read, false, false)
  trace.record('path.release', warm)
  const direct = checkingLink(trace, read, false, false)
  trace.record('description.applied', direct)
  trace.record('path.release', direct)
  await Promise.resolve()
  expect(reads).toBe(1)
  expect(JSON.parse(trace.report()).checks).toEqual([
    { ms: expect.any(Number), path: 2, family: 0, pairs: 0 },
  ])
  trace.close()
})

test('both peers expose the selected candidate pair from Chromium without raw ICE fields', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const peers = await page.evaluateHandle(async () => {
    const path = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
    const ctx = new AudioContext()
    const track = ctx.createMediaStreamDestination().stream.getAudioTracks()[0]
    const noop = () => {}
    const rooms = ['host', 'guest'].map(
      (name) =>
        new Room(
          { name, avatar: '' },
          { stun: [], server: '', lan: '', allowLocal: true, track },
          noop,
          noop,
          noop,
        ),
    )
    const [host, guest] = rooms
    host.create('test', 2, '')
    await guest.join(await host.offer())
    await host.accept(guest.state.answer)
    return { rooms, ctx }
  })
  try {
    await expect
      .poll(() =>
        peers.evaluate(({ rooms }) =>
          rooms.every((room) => {
            const { checks, paths } = JSON.parse(room.diagnosticReport())
            return checks.some(
              (row: Record<string, number>) =>
                row.path === paths[0]?.path &&
                row.selected === 1 &&
                row.succeeded > 0 &&
                Object.values(row).every((value) => Number.isSafeInteger(value) && value >= 0),
            )
          }),
        ),
      )
      .toBe(true)
  } finally {
    await peers.evaluate(async ({ rooms, ctx }) => {
      await Promise.all(rooms.map((room) => room.leave(true)))
      await ctx.close()
    })
  }
})

test('trace exports only bounded numeric fields and one-use path correlations', async () => {
  const a = new ConnectionTrace(),
    b = new ConnectionTrace()
  a.begin(true)
  b.begin(false)
  const path = { peer: 'secret-A', round: 1, turn: false }
  const other = { ...path, peer: 'secret-B' }
  const call = '1234567890ABCDEFGHIJKL'
  await Promise.all([a.correlate(path, call), b.correlate(other, call)])
  const forbidden = [
    'secret-A',
    'secret-B',
    call,
    '203.0.113.1',
    '2001:db8::1',
    'wss://secret',
    'c2VjcmV0',
    'SDP',
    'password',
  ]
  const bad = forbidden.join('.')
  for (const trace of [a, b]) {
    for (let i = 0; i < 650; i++) {
      const input = { count: i, raw: bad, evil: { bad }, toJSON: () => bad }
      trace.record('ice.applied', path, input)
      trace.sample(other, input)
      trace.count('secret-B', 'sent')
      trace.record(bad as never, path)
      trace.count('secret-A', bad as never)
    }
    trace.candidates(
      path,
      true,
      'a=candidate:1 1 udp 1 203.0.113.1 54321 typ srflx\r\na=candidate:2 1 udp 1 2001:db8::1 99 typ host',
    )
    trace.record('path.winner', path, { count: bad as never, level: NaN })
    const out = trace.report()
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(256 * 1024)
    expect(forbidden.some((value) => out.includes(value))).toBe(false)
    const parsed = JSON.parse(out)
    expect(parsed.events).toHaveLength(512)
    expect(parsed.samples).toHaveLength(60)
    expect(parsed.game[0].sent).toBe(650)
    expect(parsed.events.at(-2)).toMatchObject({ v4: 1, v6: 1, host: 1, srflx: 1 })
    expect(parsed.events.at(-1)).not.toHaveProperty('count')
    expect(parsed.dropped).toBeGreaterThan(0)
  }
  const correlation = (t: ConnectionTrace) => JSON.parse(t.report()).paths[0].trace
  expect(correlation(a)).toBe(correlation(b))
  await b.correlate(other, call.split('').reverse().join(''))
  expect(correlation(a)).not.toBe(correlation(b))
  const closing = a.correlate(path, call)
  a.close()
  await closing
  a.record('room.failed')
  a.count('a', 'sent')
  expect(JSON.parse(a.report())).toMatchObject({ events: [], paths: [], samples: [], game: [] })
})

test('same signed session on both ends; rejected admission is previewable without invitation, credentials or player data', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/rtc/rtc.ts'
    const { Room }: typeof import('../../src/rtc/rtc') = await import(path)
    const ctx = new AudioContext()
    const track = ctx.createMediaStreamDestination().stream.getAudioTracks()[0]
    const noop = () => {}
    const [host, guest] = ['sentinel-A', 'sentinel-B'].map(
      (name) =>
        new Room(
          { name, avatar: '' },
          { stun: [], server: '', lan: '', allowLocal: true, track },
          noop,
          noop,
          noop,
        ),
    )
    host.create('private-room', 2, 'private-password')
    const offer = await host.offer()
    await guest.join(offer, 'wrong-secret')
    const answer = guest.state.answer
    await host.accept(answer)
    for (let i = 0; i < 150 && guest.state.phase !== 'closed'; i++)
      await new Promise((r) => setTimeout(r, 40))
    const reports = [host, guest].map((r) => r.diagnosticReport())
    const parsed = reports.map((raw) => JSON.parse(raw))
    const safe = reports.every(
      (raw) =>
        ![
          'sentinel',
          'private-',
          'wrong-secret',
          host.state.me,
          offer,
          answer,
          '127.0.0.1',
          'ice-ufrag',
          'fingerprint',
        ].some((key) => raw.includes(key)),
    )
    const paired = !!parsed[0].paths.length && parsed[0].paths[0].trace === parsed[1].paths[0]?.trace
    const denied = parsed.map((r) => r.events.some((e: { event: string }) => e.event === 'admission.denied'))
    await Promise.all([host.leave(true), guest.leave(true)])
    await ctx.close()
    return { safe, paired, denied, cleared: [host, guest].every((r) => !r.diagnosticReport()) }
  })
  expect(result).toEqual({ safe: true, paired: true, denied: [true, true], cleared: true })
})

test('clock probes consume one response per path and ignore forged origins and duplicates', () => {
  const trace = new ConnectionTrace(),
    out: Record<string, unknown>[] = []
  const link = {
    peer: 'private',
    turn: false,
    send: (p: Record<string, unknown>) => out.push(p),
  } as unknown as import('../../src/rtc/rtcLink').Link
  trace.sync(link)
  trace.sync(link)
  for (const start of [-1, Infinity, 0, 1]) trace.clock(link, { type: 'tracePing', start })
  expect(out.map((p) => p.type)).toEqual(['tracePing', 'tracePong'])
  const { start } = out[0]
  trace.clock(link, { type: 'tracePong', start: -1, remote: 27 })
  trace.clock(link, { type: 'tracePong', start, remote: Infinity })
  for (let i = 0; i < 2; i++) trace.clock(link, { type: 'tracePong', start, remote: 250 })
  const { events } = JSON.parse(trace.report())
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ event: 'clock.sample', offsetMinusMs: 0 })
  expect(events[0].uncertaintyMs).toBeGreaterThanOrEqual(1)
})
