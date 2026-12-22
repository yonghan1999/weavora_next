import { simulateInternet } from '../fixtures/internetFixture'
import { expect, type Page } from '@playwright/test'
import { test } from '../fixtures/signald'

const scenarios = ['code', 'lanCode', 'online', 'relay'] as const
type Route = (typeof scenarios)[number]
const onlineNode = 'wss://node.weavora.test/ws'

async function player(page: Page, name: string, url: string, route: Route) {
  await page.goto('/mark.svg')
  return page.evaluateHandle(
    async ({ name, url, route }) => {
      const rtc = '/src/rtc/rtc.ts'
      const { Room }: typeof import('../../src/rtc/rtc') = await import(rtc)
      const track = new AudioContext().createMediaStreamDestination().stream.getAudioTracks()[0]
      const room = new Room(
        { name, avatar: '' },
        {
          allowLocal: route !== 'online',
          stun: [],
          server: route !== 'lanCode' ? url : '',
          lan: route === 'lanCode' ? url : '',
          track,
        },
        () => {},
        () => {},
        () => {},
      )
      const code = () => (route === 'lanCode' ? room.state.lanCode : room.state.code)
      const hostLink = () => room['links'].get(room.state.host)
      let old: RTCDataChannel | undefined
      return {
        room,
        code,
        join: (key: string) => room.join(url + '#' + key, 'test'),
        connected: (n: number) =>
          room.state.phase === 'connected' &&
          room.state.members.length === n &&
          room.state.members.every((m) => m.status === 'connected'),
        self: () => room.state.members.find((m) => m.id === room.state.me)!.ip,
        disconnect() {
          old = hostLink()!.control
          old.close()
        },
        restored() {
          const link = hostLink()
          return !!link?.active && link.control !== old && link.control.readyState === 'open'
        },
      }
    },
    { name, url, route },
  )
}

type Player = Awaited<ReturnType<typeof player>>

async function connected(...players: Player[]) {
  for (const p of players)
    await expect
      .poll(() => p.evaluate(({ connected }, n) => connected(n), players.length), { timeout: 12_000 })
      .toBe(true)
}

async function isolate(p: Player, other: Player) {
  const id = await other.evaluate(({ room }) => room.state.me)
  return p.evaluateHandle(async ({ room }, id) => {
    const path = '/src/rtc/rtcTransport.ts'
    const { withoutCandidates }: typeof import('../../src/rtc/rtcTransport') = await import(path)
    const create = room['link'].bind(room)
    room['link'] = (peer) => {
      const link = create(peer)
      if (peer === id) {
        const describe = link.describe.bind(link)
        link.describe = async (...args) => withoutCandidates(await describe(...args))
      }
      return link
    }
    return () => {
      room['link'] = create
    }
  }, id)
}

for (const route of scenarios) {
  test(
    'host transfer renews invitations and reconnects guests on the same node (' + route + ')',
    async ({ browser, page, signald }) => {
      // Each profile has a distinct signing identity.
      const pages = await Promise.all([1, 2, 3].map(() => browser.newPage()))
      try {
        const url = route === 'online' ? onlineNode : signald.url
        if (route === 'online') await simulateInternet([page, ...pages], signald.url, onlineNode)
        const [a, b, c, d] = await Promise.all(
          [page, ...pages].map((p, i) => player(p, 'ABCD'[i], url, route)),
        )
        await a.evaluate(({ room }) => room.create('Transfer', 4, 'test'))
        await expect.poll(() => a.evaluate(({ code }) => !!code())).toBe(true)
        const first = await a.evaluate(({ code }) => code())
        // In this variant the departing host is also the sole relay.
        // Suppress only B-C mesh candidates until the transfer starts.
        const blocked = route === 'relay' ? await Promise.all([isolate(b, c), isolate(c, b)]) : []
        for (const p of [b, c]) {
          await p.evaluate(({ join }, key) => join(key), first)
          await expect.poll(() => p.evaluate(({ room }) => room.state.phase)).toBe('connected')
        }
        await connected(a, b, c)
        const original = await Promise.all([b, c].map((p) => p.evaluate(({ self }) => self())))
        if (route === 'relay') {
          await expect.poll(() => a.evaluate(({ room }) => room.state.relayPairs)).toBe(1)
          for (const gate of blocked) await gate.evaluate((release) => release())
        }
        await a.evaluate(({ room }) => room.leave())
        await connected(b, c)
        const [host, guest] = (await b.evaluate(({ room }) => room.state.me === room.state.host))
          ? [b, c]
          : [c, b]
        const successor = await host.evaluate(({ room }) => room.state.me)
        await expect
          .poll(() => host.evaluate(({ code }, old) => !!code() && code() !== old, first))
          .toBe(true)
        const next = await host.evaluate(({ code }) => code())
        expect(await guest.evaluate(({ room }) => !!room.state.code || !!room.state.lanCode)).toBe(false)
        expect(await host.evaluate(({ room }) => [!!room.state.code, !!room.state.lanCode])).toEqual([
          route !== 'lanCode',
          route === 'lanCode',
        ])
        await expect.poll(() => guest.evaluate(({ restored }) => restored()), { timeout: 12_000 }).toBe(true)

        // The departed host's old code must no longer authorize new joins.
        const stale = await player(page, 'Stale', url, route)
        await stale.evaluate(({ join }, key) => join(key), first)
        await expect.poll(() => stale.evaluate(({ room }) => room.state.phase)).toBe('closed')
        await d.evaluate(({ join }, key) => join(key), next)
        await connected(host, guest, d)

        // A former mesh leg must now act like an admitted host link. Rotate
        // credentials again and break it so only the latest code can recover.
        await host.evaluate(({ room }) => room.revoke())
        await expect.poll(() => host.evaluate(({ code }, old) => !!code() && code() !== old, next)).toBe(true)
        await host.evaluate(({ room }) => room.send('rotated'))
        await expect
          .poll(() => guest.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'rotated')))
          .toBe(true)
        await guest.evaluate(({ disconnect }) => disconnect())
        await expect.poll(() => guest.evaluate(({ restored }) => restored()), { timeout: 12_000 }).toBe(true)
        await connected(host, guest, d)
        for (const p of [host, guest, d]) {
          const state = await p.evaluate(({ room }) => ({
            host: room.state.host,
            addresses: room.state.members.map((m) => m.ip),
          }))
          expect(state.host).toBe(successor)
          expect(state.addresses).toEqual(expect.arrayContaining(original))
          expect(new Set(state.addresses).size).toBe(3)
        }
        expect(await Promise.all([b, c].map((p) => p.evaluate(({ self }) => self())))).toEqual(original)
        await guest.evaluate(({ room }) => room.send('reconnected'))
        for (const p of [host, d])
          await expect
            .poll(() => p.evaluate(({ room }) => room.state.messages.some((m) => m.text === 'reconnected')))
            .toBe(true)
      } finally {
        await Promise.all(pages.map((p) => p.close()))
      }
    },
  )
}
