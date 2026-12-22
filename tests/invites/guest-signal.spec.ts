import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import type { Signal } from '../../src/rtc/rtcSignal'

declare global {
  interface Window {
    turnSignal: Signal
    turnEvents: string[]
    turnResult: Promise<RTCIceServer[]>
  }
}

const endpoint = 'wss://center.example.test/ws'
const code = 'abcdefghijklmnopqrstuv'
const iceServers = [{ urls: 'turn:relay.example.test:3478', username: 'u', credential: 'p' }]

test('a temporary mesh request stops on departure and ignores a mismatched approval', async ({ page }) => {
  const sockets: WebSocketRoute[] = []
  const frames: unknown[] = []
  const challenge = 'A'.repeat(26)
  await page.routeWebSocket(endpoint, (ws) => {
    sockets.push(ws)
    ws.onMessage((raw) => {
      frames.push(JSON.parse(String(raw)))
      ws.send(JSON.stringify({ type: 'meshChallenge', id: challenge }))
    })
  })
  await page.goto('/mark.svg')
  for (const cancel of [true, false]) {
    await page.evaluate(
      async ({ endpoint, code, cancel }) => {
        const path = '/src/rtc/rtcSignal.ts'
        const { requestMeshTurn }: typeof import('../../src/rtc/rtcSignal') = await import(path)
        const abort = new AbortController()
        window.turnEvents = []
        window.turnResult = requestMeshTurn(
          endpoint,
          code,
          (id) => {
            window.turnEvents.push(id)
            if (cancel) abort.abort()
            return true
          },
          abort.signal,
          () => window.turnEvents.push('timeout'),
        )
      },
      { endpoint, code, cancel },
    )
    await expect.poll(() => page.evaluate(() => window.turnEvents)).toEqual([challenge])
    if (!cancel)
      sockets[1].send(
        JSON.stringify({
          type: 'turn',
          id: 'B'.repeat(26),
          expiresAt: Date.now() + 180000,
          iceServers,
        }),
      )
    expect(await page.evaluate(() => window.turnResult)).toEqual([])
    expect(await page.evaluate(() => window.turnEvents)).toEqual([challenge])
  }
  expect(frames).toEqual(Array(2).fill({ type: 'meshTurn', room: expect.any(String) }))
  expect(JSON.stringify(frames)).not.toContain(code)
})

async function start(page: Page, { host = false, trusted = true, advertised = true } = {}) {
  const frames: { type: string; id?: string; guestTurn?: boolean }[] = []
  const sockets: WebSocketRoute[] = []
  await page.routeWebSocket(endpoint, (ws) => {
    sockets.push(ws)
    ws.onMessage((raw) => {
      const frame = JSON.parse(String(raw))
      frames.push(frame)
      if (frame.type === 'turn') return
      ws.send(
        JSON.stringify({
          type: host ? 'created' : 'joined',
          room: frame.room,
          id: host ? undefined : 'guest',
          guestTurn: advertised ? true : undefined,
        }),
      )
    })
  })
  await page.goto('/mark.svg')
  await page.evaluate(
    async ({ endpoint, code, host, trusted }) => {
      const path = '/src/rtc/rtcSignal.ts'
      const { Signal }: typeof import('../../src/rtc/rtcSignal') = await import(path)
      window.turnEvents = []
      window.turnSignal = new Signal(endpoint, code, host, {
        guestTurn: trusted,
        ready: () => window.turnEvents.push('ready'),
        peer: (id) => window.turnEvents.push(id),
        drop: (id) => window.turnEvents.push('drop:' + id),
        error: () => window.turnEvents.push('error'),
        message: () => window.turnEvents.push('message'),
      })
    },
    { endpoint, code, host, trusted },
  )
  const events = () => page.evaluate(() => window.turnEvents)
  await expect.poll(events).toEqual(['ready'])
  expect(frames[0].type).toBe(host ? 'create' : 'join')
  expect(frames[0].guestTurn).toBe(trusted || undefined)
  expect(JSON.stringify(frames[0])).not.toContain(code)
  const send = (frame: object) => sockets.at(-1)!.send(JSON.stringify(frame))
  const reply = (id: string, expiresAt = Date.now() + 180000) =>
    send({ type: 'turn', id, expiresAt, iceServers })
  return { frames, sockets, events, send, reply }
}

for (const trusted of [true, false]) {
  test(`guest TURN requires both client trust and server capability (trusted=${trusted})`, async ({
    page,
  }) => {
    const { frames } = await start(page, { trusted, advertised: !trusted })
    expect(await page.evaluate(() => window.turnSignal.canTurn)).toBe(false)
    expect(await page.evaluate(() => window.turnSignal.turn('guest'))).toEqual([])
    expect(frames).toHaveLength(1)
  })
}

test('guest requests only its own credentials, once and on demand', async ({ page }) => {
  const { frames, reply, events } = await start(page)
  expect(await page.evaluate(() => window.turnSignal.canTurn)).toBe(true)
  expect(await page.evaluate(() => window.turnSignal.turn('other'))).toEqual([])
  expect(frames).toHaveLength(1)
  expect(
    await page.evaluate(() => {
      window.turnResult = window.turnSignal.turn('guest')
      return window.turnResult === window.turnSignal.turn('guest')
    }),
  ).toBe(true)
  await expect.poll(() => frames.slice(1)).toEqual([{ type: 'turn', id: 'guest' }])
  reply('other', 0)
  reply('guest')
  expect(await page.evaluate(() => window.turnResult)).toEqual(iceServers)
  expect(await page.evaluate(() => window.turnSignal.turn('guest'))).toEqual([])
  expect(await events()).toEqual(['ready'])
})

test('host isolates simultaneous requests and releases them on departure, expiry and stop', async ({
  page,
}) => {
  const { frames, send, reply, events } = await start(page, { host: true })
  const ids = ['left', 'expired', 'active', 'pending']
  for (const id of ids) send({ type: 'peer', id })
  await expect.poll(events).toEqual(['ready', ...ids])
  const results = page.evaluate((ids) => Promise.all(ids.map((id) => window.turnSignal.turn(id))), ids)
  await expect.poll(() => frames.slice(1).map((f) => f.id)).toEqual(ids)
  send({ type: 'left', id: 'left' })
  reply('left')
  reply('expired', 1)
  reply('active')
  send({ type: 'peer', id: 'another' })
  await expect.poll(events).toContain('another')
  await page.evaluate(() => window.turnSignal.stop())
  expect(await results).toEqual([[], [], iceServers, []])
  expect(await page.evaluate(() => window.turnSignal.canTurn)).toBe(false)
})

test('unanswered requests time out, and a retry cannot reuse the last socket', async ({ page }) => {
  await page.clock.install()
  const { frames, reply, sockets, events } = await start(page)
  const request = () => page.evaluate(() => window.turnSignal.turn('guest'))
  const silent = request()
  await expect.poll(() => frames.length).toBe(2)
  await page.clock.fastForward(3100)
  expect(await silent).toEqual([])
  reply('guest')
  expect(await request()).toEqual([])
  await sockets[0].close()
  await expect.poll(events).toContain('error')
  expect(await page.evaluate(() => window.turnSignal.canTurn)).toBe(false)
  await page.clock.fastForward(1100)
  await expect.poll(events).toEqual(['ready', 'error', 'ready'])
  const pending = request()
  await expect.poll(() => frames.length).toBe(4)
  await sockets[1].close()
  expect(await pending).toEqual([])
})

test('temporary relays stay on the invitation host unless a configured WSS service delegates them', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/rtc/rtcTurn.ts'
    const { guestRelayServers }: typeof import('../../src/rtc/rtcTurn') = await import(path)
    const ws = 'ws://9.9.9.9:18080/ws'
    const configured = new Set([ws, 'wss://join.example/ws'])
    const calls: string[] = []
    async function load(url: string, canTurn = true) {
      const signal = {
        url,
        canTurn,
        turn: async (id: string) => {
          calls.push(id)
          return [
            {
              username: 'short-lived',
              credential: 'example',
              urls: [
                'turn:9.9.9.9:3479?transport=udp',
                'turn:9.9.9.9:3479?transport=tcp',
                'turn:9.9.9.9:65536',
                'turn:9.9.9.9.example:3479',
                'turns:relay.example:5349',
                'turn:9.9.9.9@relay.example:3479',
                'turn:127.0.0.1:3478',
              ],
            },
          ]
        },
      }
      return (await guestRelayServers(signal, 'guest', configured)).flatMap((server) => server.urls)
    }
    return {
      plaintext: await load(ws),
      unlisted: await load('wss://relay.example/ws'),
      otherPort: await load('wss://join.example:8443/ws'),
      delegated: await load('wss://join.example/ws'),
      local: await load('ws://127.0.0.1/ws'),
      disabled: await load(ws, false),
      calls,
    }
  })
  expect(result.plaintext).toEqual(['turn:9.9.9.9:3479?transport=udp', 'turn:9.9.9.9:3479?transport=tcp'])
  expect(result.unlisted).toEqual(['turns:relay.example:5349'])
  expect(result.otherPort).toEqual([])
  expect(result.delegated).toContain('turns:relay.example:5349')
  expect(result.local).toEqual([])
  expect(result.disabled).toEqual([])
  expect(result.calls).toEqual(Array(4).fill('guest'))
})

test('temporary relay failures report the stage without exposing the invite or credentials', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const { guestRelayServers } = await import('/src/rtc/rtcTurn.ts')
    const { explainFailure } = await import('/src/rtc/rtcFailure.ts')
    const { Link } = await import('/src/rtc/rtcLink.ts')
    const { setLanguage } = await import('/src/i18n.ts')
    setLanguage('zh-CN')
    const link = new Link([], true)
    link.round = 3
    link.answerAccepted = true
    const out: string[] = []
    try {
      for (const [url, servers] of [
        ['ws://127.0.0.1/ws', []],
        ['ws://9.9.9.9/ws', []],
        [
          'ws://9.9.9.9/ws',
          [{ urls: 'turn:relay.example:3478', username: 'private-name', credential: 'private-token' }],
        ],
      ] as const) {
        await guestRelayServers(
          { url, canTurn: true, turn: async () => [...servers] },
          'guest',
          new Set(),
          (reason) => out.push(explainFailure(link, false, false, reason).advice),
        )
      }
      return out
    } finally {
      link.close()
    }
  })
  expect(result).toHaveLength(3)
  expect(result[0]).toContain('这份邀请暂时无法使用')
  expect(result[1]).toContain('电脑时间')
  expect(result[2]).toContain('未通过检查')
  expect(result.join('')).not.toMatch(/private-|relay\.example|9\.9\.9\.9|127\.0\.0\.1/)
})
