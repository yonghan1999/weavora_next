import { expect, test } from '@playwright/test'
import type { Kind, RelaySwitch } from '../../src/relay/relaySwitch'
import type { Link } from '../../src/rtc/rtcLink'

declare global {
  interface Window {
    switchTest: {
      Kind: typeof Kind
      relay: RelaySwitch
      frames: string[]
      counts: number[]
      online: Set<string>
      gaming: Set<string>
      blocked: Set<string>
      send: (from: string, to: string, kind: number, size?: number) => void
      connect: (low: string, high: string) => void
    }
  }
}

test.beforeEach(async ({ page }) => {
  const time = Date.now()
  await page.clock.install({ time })
  await page.clock.pauseAt(time + 5000)
  await page.goto('/mark.svg')
  await page.evaluate(async () => {
    const path = '/src/relay/relaySwitch.ts'
    const { Kind, RelaySwitch, readFrame }: typeof import('../../src/relay/relaySwitch') = await import(path)
    const online = new Set('BCDEFG')
    const gaming = new Set<string>()
    const blocked = new Set<string>()
    const counts: number[] = []
    const frames: string[] = []
    const direct = (id: string) => {
      const to = id[0]
      if (!online.has(to)) return
      return {
        sendRelay(data: Uint8Array, fast: boolean) {
          if (blocked.has(to)) return false
          const frame = readFrame(data.slice().buffer, fast)
          if (!frame?.delivery || frame.id !== frame.id[0].repeat(22)) throw Error('Invalid delivery')
          if (frame.body.some((byte) => byte !== 42)) throw Error('Changed payload')
          const kind = Object.keys(Kind).find((name) => Kind[name as keyof typeof Kind] === frame.kind)
          frames.push(`${frame.id[0]}>${to} ${kind} ${frame.body.length}`)
          return true
        },
      } as Link
    }
    const relay = new RelaySwitch(
      direct,
      (id) => gaming.has(id[0]),
      (n) => counts.push(n),
    )
    const send = (from: string, to: string, kind: number, size = 32) =>
      relay.forward(from.repeat(22), to.repeat(22), kind, new Uint8Array(size).fill(42))
    function connect(low: string, high: string) {
      send(low, high, Kind.offer)
      send(high, low, Kind.answer)
    }
    window.switchTest = { Kind, relay, frames, counts, online, gaming, blocked, send, connect }
  })
})

test('only negotiated pairs deliver one hop with authenticated origins and mutual game consent', async ({
  page,
}) => {
  const result = await page.evaluate(() => {
    const { Kind, send, gaming, frames, counts } = window.switchTest
    send('C', 'B', Kind.offer)
    send('B', 'B', Kind.offer)
    send('C', 'B', Kind.answer)
    send('B', 'C', Kind.control)
    send('B', 'C', Kind.offer)
    send('B', 'C', Kind.offer)
    send('B', 'C', Kind.answer)
    send('B', 'C', Kind.voice)
    send('C', 'B', Kind.answer)
    send('C', 'B', Kind.answer)
    send('B', 'C', Kind.control | 128) // an already delivered frame must never be routed again
    send('B', 'C', Kind.control)
    send('C', 'B', Kind.voice)
    gaming.add('B')
    send('B', 'C', Kind.game, 100)
    send('C', 'B', Kind.game, 100)
    gaming.add('C')
    send('B', 'C', Kind.game, 1500)
    gaming.delete('B')
    send('B', 'C', Kind.game, 100)
    send('C', 'B', Kind.game, 100)
    return { frames, counts }
  })
  expect(result).toEqual({
    frames: ['B>C offer 32', 'C>B answer 32', 'B>C control 32', 'C>B voice 32', 'B>C game 1500'],
    counts: [1],
  })
})

test('four slots include pending offers and leave, stop and shutdown invalidate routes', async ({ page }) => {
  const result = await page.evaluate(() => {
    const { Kind, relay, send, connect, frames, counts, online } = window.switchTest
    connect('B', 'C')
    connect('B', 'D')
    for (const id of 'EFG') send('B', id, Kind.offer)
    const full = { load: relay.load, last: frames.at(-1) }
    online.delete('C')
    send('C', 'B', Kind.control)
    send('B', 'C', Kind.control)
    const disconnected = { load: relay.load, last: frames.at(-1) }
    online.add('C')
    send('B', 'C', Kind.control)
    connect('B', 'G')
    send('G', 'B', Kind.stop, 22)
    relay.drop('D'.repeat(22))
    send('B', 'D', Kind.control)
    const pending = relay.load
    relay.drop()
    send('E', 'B', Kind.answer)
    return {
      full,
      disconnected,
      pending,
      load: relay.load,
      counts,
      leaked: frames.filter((f) => f.includes('control')),
    }
  })
  expect(result).toEqual({
    full: { load: 4, last: 'G>B stop 22' },
    disconnected: { load: 3, last: 'C>B stop 22' },
    pending: 2,
    load: 0,
    counts: [1, 2, 1, 2, 1, 0],
    leaked: [],
  })
})

test('bursts are shared, high load defers new pairs and congestion drops only unreliable traffic', async ({
  page,
}) => {
  const burst = await page.evaluate(() => {
    const { Kind, send, connect, frames, gaming } = window.switchTest
    connect('B', 'C')
    connect('B', 'D')
    for (const id of 'BCD') gaming.add(id)
    frames.length = 0
    for (const id of 'CD') for (let n = 0; n < 100; n++) send('B', id, Kind.game, 1520)
    return ['C', 'D'].map((id) => frames.filter((f) => f === `B>${id} game 1520`).length)
  })
  // Two pairs share a 64 KiB game burst, including the 23-byte header.
  expect(burst).toEqual([21, 21])
  await page.clock.fastForward(100)
  const busy = await page.evaluate(() => {
    const { Kind, send, frames, relay } = window.switchTest
    relay.tick()
    frames.length = 0
    send('B', 'E', Kind.offer)
    send('C', 'B', Kind.game, 100)
    return { frames, load: relay.load }
  })
  expect(busy).toEqual({ frames: ['E>B stop 22', 'C>B game 100'], load: 2 })
  await page.clock.fastForward(1000)
  const recovered = await page.evaluate(() => {
    const { Kind, send, connect, blocked, frames, relay } = window.switchTest
    relay.tick()
    frames.length = 0
    connect('B', 'E')
    blocked.add('E')
    send('B', 'E', Kind.voice)
    const afterVoice = relay.load
    send('B', 'E', Kind.control)
    return { frames, afterVoice, afterControl: relay.load }
  })
  expect(recovered).toEqual({
    frames: ['B>E offer 32', 'E>B answer 32', 'E>B stop 22'],
    afterVoice: 3,
    afterControl: 2,
  })
})

test('a short image burst preserves ordered delivery for the last recipient and allows other pairs to continue', async ({
  page,
}) => {
  const result = await page.evaluate(() => {
    const { Kind, send, connect, frames, relay } = window.switchTest
    connect('B', 'C')
    connect('B', 'D')
    frames.length = 0
    for (const id of 'CCCD') send('B', id, Kind.control, 40_000)
    send('B', 'D', Kind.control, 50)
    send('B', 'C', Kind.control)
    return { frames, load: relay.load }
  })
  expect(result).toEqual({
    frames: [...Array(3).fill('B>C control 40000'), 'B>C control 32'],
    load: 2,
  })
  await page.clock.runFor(250)
  expect(await page.evaluate(() => window.switchTest.frames.slice(-2))).toEqual([
    'B>D control 40000',
    'B>D control 50',
  ])
})

test('deep queues close just the flooded route and queued messages never outlive a departure', async ({
  page,
}) => {
  const before = await page.evaluate(() => {
    const { Kind, send, connect, frames, relay } = window.switchTest
    connect('B', 'C')
    connect('B', 'D')
    connect('B', 'E')
    frames.length = 0
    for (const id of 'CCCDDDE') send('B', id, Kind.control, 40000)
    const load = relay.load
    relay.drop('E'.repeat(22))
    return { load, active: relay.load, frames }
  })
  expect(before).toEqual({
    load: 2,
    active: 1,
    frames: [
      ...Array(3).fill('B>C control 40000'),
      'D>B stop 22',
      'B>D stop 22',
      'E>B stop 22',
      'B>E stop 22',
    ],
  })
  await page.clock.runFor(3000)
  expect(await page.evaluate(() => window.switchTest.frames)).toEqual(before.frames)
})

test('unanswered offers and active routes with a silent leg expire independently', async ({ page }) => {
  await page.evaluate(() => {
    const { Kind, send, connect } = window.switchTest
    connect('B', 'C')
    send('B', 'D', Kind.offer)
  })
  await page.clock.fastForward(6001)
  expect(
    await page.evaluate(() => {
      const { relay, send, Kind } = window.switchTest
      relay.tick()
      send('D', 'B', Kind.answer)
      send('B', 'C', Kind.control)
      return relay.load
    }),
  ).toBe(1)
  await page.clock.fastForward(10000)
  expect(
    await page.evaluate(() => {
      const { relay, counts } = window.switchTest
      relay.tick()
      return { load: relay.load, counts }
    }),
  ).toEqual({ load: 0, counts: [1, 0] })
})

test('load balancing nominates one pair at a time and rotates the turn', async ({ page }) => {
  const read = () =>
    page.evaluate(() => {
      const { relay } = window.switchTest
      relay.tick()
      return [...'BCDE'].map((id) => relay.rebalance(id.repeat(22))?.[0] ?? '-').join('')
    })
  await page.evaluate(() => {
    const { connect } = window.switchTest
    connect('B', 'C')
    connect('D', 'E')
  })
  expect(await read()).toBe('C---')
  await page.clock.fastForward(14_999)
  expect(await read()).toBe('C---')
  await page.clock.fastForward(1)
  expect(await read()).toBe('--E-')
})

test('voice has reserved bandwidth even during a game burst', async ({ page }) => {
  const tail = await page.evaluate(() => {
    const { connect, gaming, send, Kind, frames } = window.switchTest
    connect('B', 'C')
    gaming.add('B')
    gaming.add('C')
    for (let i = 0; i < 200; i++) send('B', 'C', Kind.game, 1520)
    send('B', 'C', Kind.voice, 120)
    send('C', 'B', Kind.voice, 120)
    return frames.slice(-2)
  })
  expect(tail).toEqual(['B>C voice 120', 'C>B voice 120'])
})

test('four pairs sustain 56 kbit/s in both directions alongside the game budget', async ({ page }) => {
  await page.evaluate(() => {
    const { connect, gaming, send, Kind } = window.switchTest
    const pairs = ['BC', 'DE', 'FG', 'BD']
    for (const [a, b] of pairs) {
      gaming.add(a)
      gaming.add(b)
      connect(a, b)
    }
    // Per 20 ms and direction: 140 B CBR Opus + sequence + AEAD.
    // Game traffic including the routing header totals 419,200 B/s.
    setInterval(() => {
      for (const [a, b] of pairs) {
        send(a, b, Kind.game, 1048 - 23)
        send(b, a, Kind.game, 1048 - 23)
        send(a, b, Kind.voice, 140 + 4 + 20)
        send(b, a, Kind.voice, 140 + 4 + 20)
      }
    }, 20)
  })
  await page.clock.runFor(30_000)
  const counts = await page.evaluate(() => {
    const { frames } = window.switchTest
    return ['voice', 'game'].map((kind) => frames.filter((f) => f.includes(kind)).length)
  })
  expect(counts).toEqual([12_000, 12_000])
})

test('local saturation prevents new forwarding even when a peer ignores the advertised limit', async ({
  page,
}) => {
  const observed = await page.evaluate(() => {
    const { relay, connect, send, frames, Kind } = window.switchTest
    connect('B', 'C')
    relay.setPressure([{ id: 'B'.repeat(22), pressure: 100 }])
    frames.length = 0
    send('B', 'D', Kind.offer)
    send('C', 'B', Kind.voice)
    send('C', 'B', Kind.control)
    return { frames, load: relay.load }
  })
  expect(observed).toEqual({ frames: ['D>B stop 22', 'C>B voice 32', 'C>B control 32'], load: 1 })
})

test('simultaneous game bursts leave all four pairs room for speech and a maximum-size ordered message', async ({
  page,
}) => {
  const observed = await page.evaluate(() => {
    const { connect, gaming, send, Kind, frames, relay } = window.switchTest
    const pairs = ['BC', 'DE', 'FG', 'BD']
    for (const [a, b] of pairs) {
      gaming.add(a)
      gaming.add(b)
      connect(a, b)
    }
    frames.length = 0
    for (const [a, b] of pairs) {
      for (let i = 0; i < 150; i++) send(a, b, Kind.game, 1520)
    }
    const games = pairs.map(([a, b]) => frames.filter((frame) => frame === a + '>' + b + ' game 1520').length)
    for (let i = 0; i < 10; i++) {
      for (const [a, b] of pairs) {
        send(a, b, Kind.voice, 164)
        send(b, a, Kind.voice, 164)
      }
    }
    send('C', 'B', Kind.control, 40000)
    return {
      games,
      voice: frames.filter((frame) => frame.includes('voice')).length,
      ordered: frames.at(-1),
      active: relay.load,
    }
  })
  expect(observed).toEqual({ games: [10, 10, 10, 10], voice: 80, ordered: 'C>B control 40000', active: 4 })
})

test('a delayed stop cannot release a later reservation for the same pair', async ({ page }) => {
  expect(
    await page.evaluate(() => {
      const { relay, Kind, connect } = window.switchTest
      const a = 'B'.repeat(22),
        b = 'C'.repeat(22)
      connect('B', 'C')
      relay.forward(a, b, Kind.stop, new Uint8Array(22).fill(41))
      const active = relay.load
      relay.forward(a, b, Kind.stop, new Uint8Array(22).fill(42))
      return [active, relay.load]
    }),
  ).toEqual([1, 0])
})
