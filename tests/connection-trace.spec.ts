import { expect, test } from '@playwright/test'
import { ConnectionTrace } from '../src/connectionTrace'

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
    const path = '/src/rtc.ts'
    const { Room }: typeof import('../src/rtc') = await import(path)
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
  } as unknown as import('../src/rtcLink').Link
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
