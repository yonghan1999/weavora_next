import { expect, test, type Browser, type Page } from '@playwright/test'
import type { RelayCrypto } from '../../src/relay/relayCrypto'

declare global {
  interface Window {
    relayCrypto: RelayCrypto
    newRelay: (room?: string, me?: string, peer?: string, peerKey?: string) => RelayCrypto
  }
}

// Separate profiles give each player their own real IndexedDB signing key.
async function players(b: Page, browser: Browser) {
  const c = await browser.newPage()
  async function identity(page: Page) {
    await page.goto('/mark.svg')
    return page.evaluate(async () => {
      const path = '/src/rtc/rtcIdentity.ts'
      return (await import(path)).deviceKey() as Promise<string>
    })
  }
  const [bk, ck] = await Promise.all([identity(b), identity(c)])
  expect(bk).not.toBe(ck)
  async function prepare(page: Page, local: string, remote: string, key: string) {
    await page.evaluate(
      async ({ local, remote, key }) => {
        const path = '/src/relay/relayCrypto.ts'
        const { RelayCrypto }: typeof import('../../src/relay/relayCrypto') = await import(path)
        window.newRelay = (room = 'R'.repeat(22), me = local, peer = remote, peerKey = key) =>
          new RelayCrypto(room, me, peer, peerKey)
        window.relayCrypto = window.newRelay()
      },
      { local: local.repeat(22), remote: remote.repeat(22), key },
    )
  }
  await Promise.all([prepare(b, 'B', 'C', ck), prepare(c, 'C', 'B', bk)])
  return { b, c, bk, ck }
}

test('relay proofs bind both players, both devices, room, roles and offer', async ({ page, browser }) => {
  const { b, c, bk, ck } = await players(page, browser)
  await expect(c.evaluate(() => window.relayCrypto.offer())).rejects.toThrow()
  const offer = await b.evaluate(() => window.relayCrypto.offer())
  expect(Buffer.byteLength(offer)).toBeLessThanOrEqual(1024)
  await expect(b.evaluate(() => window.relayCrypto.offer())).rejects.toThrow()
  await expect(b.evaluate(() => window.relayCrypto.seal('game', new Uint8Array(1)))).rejects.toThrow()
  const wrongRecipient = await b.evaluate(
    (key) => window.newRelay(undefined, undefined, undefined, key).offer(),
    bk,
  )
  const rejected = await c.evaluate(
    async ({ offer, wrongRecipient, ck }) => {
      const results = await Promise.allSettled([
        window.newRelay('X'.repeat(22)).answer(offer),
        window.newRelay(undefined, 'D'.repeat(22)).answer(offer),
        window.newRelay(undefined, undefined, 'A'.repeat(22)).answer(offer),
        window.newRelay(undefined, undefined, undefined, ck).answer(offer),
        window.newRelay().answer(wrongRecipient),
        window.newRelay().answer(offer.slice(0, -1) + (offer.endsWith('A') ? 'Q' : 'A')),
        window.newRelay().answer('A'.repeat(1025)),
      ])
      return results.every((r) => r.status === 'rejected')
    },
    { offer, wrongRecipient, ck },
  )
  expect(rejected).toBe(true)
  const answer = await c.evaluate((offer) => window.relayCrypto.answer(offer), offer)
  expect(Buffer.byteLength(answer)).toBeLessThanOrEqual(1024)
  await expect(b.evaluate((offer) => window.relayCrypto.accept(offer), offer)).rejects.toThrow()
  const accepted = await b.evaluate(async (answer) => {
    const outcomes = await Promise.allSettled([
      window.relayCrypto.accept(answer),
      window.relayCrypto.accept(answer),
    ])
    return outcomes.filter((r) => r.status === 'fulfilled').length
  }, answer)
  expect(accepted).toBe(1)
  await expect(c.evaluate((offer) => window.relayCrypto.answer(offer), offer)).rejects.toThrow()
  const reply = await c.evaluate(async () => [
    ...(await window.relayCrypto.seal('control', new Uint8Array([1, 2]))),
  ])
  expect(reply.length).toBeLessThanOrEqual(2 + 48)
  expect(
    await b.evaluate(
      async (reply) => [...(await window.relayCrypto.open('control', new Uint8Array(reply)))],
      reply,
    ),
  ).toEqual([1, 2])
})

test('a replayed offer cannot reuse session keys, and stale answers cannot replace a new attempt', async ({
  page,
  browser,
}) => {
  const { b, c } = await players(page, browser)
  const offer = await b.evaluate(() => window.relayCrypto.offer())
  const answer = await c.evaluate((offer) => window.relayCrypto.answer(offer), offer)
  await b.evaluate((answer) => window.relayCrypto.accept(answer), answer)
  const old = await b.evaluate(async () => [
    ...(await window.relayCrypto.seal('control', new Uint8Array([1]))),
  ])
  await expect(
    c.evaluate(
      async ({ offer, old }) => {
        const candidate = window.newRelay()
        await candidate.answer(offer)
        await candidate.open('control', new Uint8Array(old))
      },
      { offer, old },
    ),
  ).rejects.toThrow()
  const fresh = await b.evaluate(() => (window.relayCrypto = window.newRelay()).offer())
  await expect(b.evaluate((answer) => window.relayCrypto.accept(answer), answer)).rejects.toThrow()
  const reply = await c.evaluate((fresh) => (window.relayCrypto = window.newRelay()).answer(fresh), fresh)
  await b.evaluate((reply) => window.relayCrypto.accept(reply), reply)
  await expect(
    c.evaluate((old) => window.relayCrypto.open('control', new Uint8Array(old)), old),
  ).rejects.toThrow()
  await c.clock.setFixedTime(new Date(Date.now() + 16 * 60_000))
  await expect(c.evaluate((offer) => window.newRelay().answer(offer), offer)).rejects.toThrow()
})

test('relay frames authenticate direction, kind, sequence and payload before advancing replay windows', async ({
  page,
  browser,
}) => {
  const { b, c } = await players(page, browser)
  const offer = await b.evaluate(() => window.relayCrypto.offer())
  const answer = await c.evaluate((offer) => window.relayCrypto.answer(offer), offer)
  await b.evaluate((answer) => window.relayCrypto.accept(answer), answer)
  const packets = await b.evaluate(async () => {
    const send = async (kind: 'game' | 'voice' | 'control') => [
      ...(await window.relayCrypto.seal(kind, new Uint8Array([7]))),
    ]
    const games = await Promise.all(Array.from({ length: 258 }, () => send('game')))
    return { games, voice: await send('voice'), first: await send('control'), second: await send('control') }
  })
  await expect(
    b.evaluate((frame) => window.relayCrypto.open('game', new Uint8Array(frame)), packets.games[0]),
  ).rejects.toThrow()
  const result = await c.evaluate(async ({ games, voice, first, second }) => {
    async function open(kind: 'game' | 'voice' | 'control', data: number[]) {
      const view = new Uint8Array([0, ...data, 0]).subarray(1, data.length + 1)
      return window.relayCrypto.open(kind, view).then(
        (data) => data[0],
        () => false,
      )
    }
    const forged = games[0].slice()
    forged[0] ^= 0x40
    const corrupt = voice.slice()
    corrupt[4] ^= 1
    return {
      invalid: [
        await open('game', forged),
        await open('voice', corrupt),
        await open('voice', games[0]),
        await open('game', []),
      ],
      valid: [
        await open('game', games[0]),
        await open('voice', voice),
        await open('game', games[257]),
        await open('game', games[2]),
      ],
      stale: [await open('game', games[1]), await open('game', games[2]), await open('voice', voice)],
      racing: (await Promise.all([open('game', games[3]), open('game', games[3])])).filter(Boolean),
      ordered: [await open('control', second), await open('control', first)],
    }
  }, packets)
  expect(result).toEqual({
    invalid: [false, false, false, false],
    valid: [7, 7, 7, 7],
    stale: [false, false, false],
    racing: [7],
    ordered: [7, false],
  })
})
