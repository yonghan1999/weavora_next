import { expect, test, type Page, type WebSocketRoute } from '@playwright/test'
import type { NumberRequest, publishNumber } from '../../src/invites/roomNumber'

const secureCenter = 'wss://center.example.test/numbers'
const url = 'wss://node.example.test/ws'
const plainNode = 'ws://node.example.test/ws'
const number = '123456789'
const code = 'abcdefghijklmnopqrstuv'
const id = 'c'.repeat(32)

declare global {
  interface Window {
    numberHost: ReturnType<typeof publishNumber>
    numberRequest: AbortController
    numberState: {
      requests: NumberRequest[]
      check?: string
      url?: string
      error?: string
      published?: string
    }
    numberAnswer: Promise<string | { code: string; url: string }>
  }
}

// Mock just the coordinator. Both roles use the same browser APIs and real
// Web Crypto as production. These are deliberately separate from TLS tests.
async function start(page: Page, center = secureCenter, node = url) {
  await page.goto('/mark.svg')
  const frames: { type: string; key: string; data?: string; id?: string }[] = []
  const sockets: WebSocketRoute[] = []
  await page.routeWebSocket(center, (ws) => {
    sockets.push(ws)
    ws.onMessage((frame) => frames.push(JSON.parse(String(frame))))
  })
  await page.evaluate(
    async ({ center, url, code }) => {
      const path = '/src/invites/roomNumber.ts'
      const { publishNumber }: typeof import('../../src/invites/roomNumber') = await import(path)
      window.numberState = { requests: [] }
      window.numberHost = publishNumber(center, url, code, (published, requests, error) => {
        Object.assign(window.numberState, { published, requests, error })
      })
    },
    { center, url: node, code },
  )
  await expect.poll(() => frames[0]?.type).toBe('publish')
  const host = sockets[0]
  host.send(JSON.stringify({ type: 'published', number }))
  await expect.poll(() => page.evaluate(() => window.numberState.published)).toBe(number)
  async function join(options: { node?: string; requestId?: string; reflected?: boolean } = {}) {
    const index = frames.length
    await page.evaluate(
      async ({ center, number }) => {
        const path = '/src/invites/roomNumber.ts'
        const { requestNumber }: typeof import('../../src/invites/roomNumber') = await import(path)
        window.numberRequest = new AbortController()
        window.numberState.check = undefined
        window.numberAnswer = requestNumber(
          center,
          number,
          (check, url) => {
            Object.assign(window.numberState, { check, url })
          },
          window.numberRequest.signal,
        ).catch((error) => (error.name === 'AbortError' ? 'cancelled' : error.message))
      },
      { center, number },
    )
    await expect.poll(() => frames[index]?.type).toBe('request')
    const guest = sockets.at(-1)!
    const request = { type: 'request', id: options.requestId || id, key: frames[index].key }
    guest.send(
      JSON.stringify({
        type: 'waiting',
        id: request.id,
        url: options.node || node,
        key: options.reflected ? request.key : frames[0].key,
      }),
    )
    return { request, guest }
  }
  const state = () => page.evaluate(() => window.numberState)
  const answer = () => page.evaluate(() => window.numberAnswer)
  const reply = (allow: boolean) =>
    page.evaluate(
      ({ id, allow }) => {
        window.numberHost.reply(id, allow)
        window.numberHost.reply(id, true)
      },
      { id, allow },
    )
  return { frames, host, join, state, answer, reply }
}

test('a WS center can relay an encrypted approval bound to a WS node', async ({ page }) => {
  const { frames, host, join, state, answer, reply } = await start(
    page,
    'ws://center.example.test/numbers',
    plainNode,
  )
  const { request, guest } = await join()
  host.send(JSON.stringify(request))
  await expect.poll(async () => (await state()).requests[0]?.check).toMatch(/^\d{6}$/)
  await expect.poll(async () => (await state()).check).toBe((await state()).requests[0].check)
  await reply(true)
  await expect.poll(() => frames[2]?.type).toBe('accept')
  expect(JSON.stringify(frames)).not.toContain(code)
  guest.send(JSON.stringify(frames[2]))
  expect(await answer()).toEqual({ code, url: plainNode })
})

test('a WSS center cannot publish a WS target or return one to a guest', async ({ page }) => {
  const { join, answer, state, frames } = await start(page)
  await join({ node: plainNode })
  expect(await answer()).toContain('房主的邀请服务未加密')
  expect((await state()).check).toBeUndefined()
  await page.evaluate(
    async ({ center, node, code }) => {
      const path = '/src/invites/roomNumber.ts'
      const { publishNumber }: typeof import('../../src/invites/roomNumber') = await import(path)
      publishNumber(center, node, code, (_number, _requests, error) => {
        window.numberState.error = error
      })
    },
    { center: secureCenter, node: plainNode, code },
  )
  await expect.poll(async () => (await state()).error).toBeTruthy()
  expect(frames.map((frame) => frame.type)).toEqual(['publish', 'request'])
})

test('only a single explicit approval releases a sealed invitation after matching check digits', async ({
  page,
}) => {
  const { frames, host, join, state, answer, reply } = await start(page)
  const { request, guest } = await join()
  host.send(JSON.stringify(request))
  await expect.poll(async () => (await state()).requests[0]?.check).toMatch(/^\d{6}$/)
  await expect.poll(async () => (await state()).check).toBe((await state()).requests[0].check)
  expect((await state()).url).toBe(url)
  expect(frames).toHaveLength(2)
  await reply(true)
  await expect.poll(() => frames[2]?.type).toBe('accept')
  expect(frames[2].data).toMatch(/^[\w-]{67}$/)
  expect(JSON.stringify(frames)).not.toContain(code)
  guest.send(JSON.stringify(frames[2]))
  await guest.close()
  expect(await answer()).toEqual({ code, url })
  host.send(JSON.stringify(request))
  host.send(JSON.stringify({ ...request, id: 'd'.repeat(32) }))
  await expect.poll(() => frames[3]?.type).toBe('reject')
  expect((await state()).requests).toEqual([])
  expect(frames.filter((frame) => frame.type === 'accept')).toHaveLength(1)
  const second = await join({ requestId: 'e'.repeat(32) })
  second.guest.send(JSON.stringify({ ...frames[2], id: second.request.id }))
  expect(await answer()).toContain('无法验证')
})

for (const mode of ['tampered data', 'changed target', 'rejection']) {
  test('no invitation on ' + mode, async ({ page }) => {
    const { frames, host, join, state, answer, reply } = await start(page)
    const { request, guest } = await join({
      node: mode === 'changed target' ? 'wss://other.example.test/ws' : url,
    })
    host.send(JSON.stringify(request))
    await expect.poll(async () => (await state()).requests.length).toBe(1)
    await reply(mode !== 'rejection')
    await expect.poll(() => frames[2]?.type).toBe(mode === 'rejection' ? 'reject' : 'accept')
    const decision = { ...frames[2] }
    if (mode === 'tampered data') {
      const data = decision.data!
      decision.data = (data.startsWith('a') ? 'b' : 'a') + data.slice(1)
    }
    guest.send(JSON.stringify(decision))
    expect(await answer()).toContain(mode === 'rejection' ? '拒绝' : '无法验证')
    expect(frames).toHaveLength(3)
  })
}

test('malformed node, reflected key or canceled request cannot yield the invitation', async ({ page }) => {
  const { host, join, frames, state, answer } = await start(page)
  for (const node of ['wss://127.0.0.1/ws', url + '?bad', 'wss://a@b.example/ws']) {
    await join({ node })
    expect(await answer()).toContain('无法验证')
  }
  await join({ reflected: true })
  expect(await answer()).toContain('无法验证')
  const { request } = await join()
  host.send(JSON.stringify(request))
  await expect.poll(async () => (await state()).requests.length).toBe(1)
  await page.evaluate(() => window.numberRequest.abort())
  expect(await answer()).toBe('cancelled')
  host.send(JSON.stringify({ type: 'left', id }))
  await expect.poll(async () => (await state()).requests.length).toBe(0)
  await page.evaluate((id) => window.numberHost.reply(id, true), id)
  expect(frames.some((frame) => frame.type === 'accept')).toBe(false)
})

test('approval times out locally, with no stale credential sent after the deadline', async ({ page }) => {
  await page.clock.install()
  const { frames, host, join, state, answer, reply } = await start(page)
  const { request } = await join()
  host.send(JSON.stringify(request))
  await expect.poll(async () => (await state()).requests.length).toBe(1)
  await expect.poll(async () => (await state()).check).toMatch(/^\d{6}$/)
  await page.clock.fastForward(61_000)
  expect(await answer()).toContain('超时')
  expect((await state()).requests).toEqual([])
  await reply(true)
  expect(frames).toHaveLength(2)
})
