import { chromium, expect, type Page } from '@playwright/test'
import { test } from '../fixtures/signald'
import { simulateInternet } from '../fixtures/internetFixture'
import { gateway, peer, route } from '../fixtures/wanFixture'

const center = 'wss://join.example.org/ws'
const nodes = ['stun:one.example.test:3478', 'stun:two.example.test:3478']

test('a real offline interval invalidates both pooled UDP ports before the reverse exchange', async ({
  page,
  baseURL,
  launchOptions,
  signald,
}) => {
  const browser = await chromium.launch(launchOptions)
  const a = await gateway('8.8.8.8', { slots: 5 })
  const b = await gateway('1.1.1.1', { slots: 5 })
  // Both the first socket and its prewarmed backup are on the old network.
  // Only the new socket after reconnection can pass real DTLS traffic.
  a.blockMappings = b.blockMappings = 2
  a.blockFrom = b.blockFrom = 3
  route(a, b)
  route(b, a)
  try {
    const other = await browser.newPage({ baseURL })
    await other.clock.install()
    const [host, guest] = await Promise.all([
      peer(page, 'Host', a, b, undefined, undefined, signald.url, 'network restored'),
      peer(other, 'Guest', b, a, undefined, undefined, signald.url, 'network restored'),
    ])
    await host.evaluate((p) => p.room.create('Room', 2))
    await expect.poll(() => host.evaluate((p) => !!p.room.state.code)).toBe(true)
    // Pause only the guest's timers so its automatic retry cannot race the
    // test's network notifications. Native ICE and UDP remain live.
    await other.clock.pauseAt(new Date(Date.now() + 2000))
    const code = await host.evaluate((p) => p.room.state.code)
    await guest.evaluate((p, code) => p.joinLink(code, ''), code)
    await expect.poll(() => Math.min(a.mappings[1].internal, b.mappings[1].internal)).toBeGreaterThan(0)
    expect(await guest.evaluate((p) => p.rounds.length)).toBe(1)
    await Promise.all(
      [page, other].map((p) =>
        p.evaluate(() => {
          window.dispatchEvent(new Event('offline'))
          window.dispatchEvent(new Event('online'))
        }),
      ),
    )
    await other.clock.resume()
    await expect.poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 5500 }).toBe('connected')
    for (const gateway of [a, b]) {
      expect(gateway.mappings[1].records).toBe(0)
      expect(gateway.mappings[2].records).toBeGreaterThan(0)
    }
    for (const p of [host, guest]) {
      expect(await p.evaluate((s) => s.rounds.map((r) => r.round))).toEqual([1, 2])
      expect(await p.evaluate((s) => s.relayRequests())).toBe(0)
      expect(await p.evaluate((s) => s.violations)).toEqual([])
      await expect.poll(() => p.evaluate((s) => s.openTransports())).toBe(1)
    }
    await Promise.all([host.evaluate((p) => p.close()), guest.evaluate((p) => p.close())])
  } finally {
    await browser.close()
    a.close()
    b.close()
  }
})

// The working server changes without a browser event on some virtual
// adapters. Give only the chosen route a usable socket. Native ICE, DTLS,
// signed offers and the room handshake still use real loopback connections.
type Change = 'silent' | 'host' | 'guest' | 'both' | 'delayed'

async function player(page: Page, host: boolean, change: Change) {
  await page.clock.install()
  await page.goto('/mark.svg')
  return page.evaluateHandle(
    async ({ host, change, center, nodes }) => {
      const { Room } = await import('/src/rtc/rtc.ts')
      const { diagnose } = await import('/src/network/stun.ts')
      const { signalInvite } = await import('/src/invites/inviteLink.ts')
      const { withoutCandidates } = await import('/src/rtc/rtcTransport.ts')
      const switches = change === 'both' || change === 'delayed' || change === (host ? 'host' : 'guest')
      let gateway = nodes[0],
        moved = false,
        relayRequests = 0
      const probes: string[] = [],
        sockets: string[] = []
      window.RTCPeerConnection = class extends RTCPeerConnection {
        private probe?: string
        private blocked = false
        constructor(config: RTCConfiguration = {}) {
          const urls = (config.iceServers ?? []).flatMap((s) => s.urls)
          if (urls.some((url) => !nodes.includes(url))) throw Error('Unexpected server')
          // Never hand a test alias or a STUN endpoint to the native browser.
          super({ ...config, iceServers: [] })
          if (config.bundlePolicy !== 'max-bundle') {
            this.probe = urls[0]
            probes.push(urls[0])
          } else {
            sockets.push(urls[0])
            this.blocked = (switches && !moved) || urls[0] !== gateway
          }
        }
        async setLocalDescription(desc?: RTCLocalSessionDescriptionInit) {
          if (!this.probe) return super.setLocalDescription(desc)
          // Both new lookups can complete after the expedited online retry
          // but before the original second-round deadline.
          const working = this.probe === gateway
          setTimeout(
            () => {
              if (this.signalingState === 'closed') return
              if (working)
                this.dispatchEvent(
                  new RTCPeerConnectionIceEvent('icecandidate', {
                    candidate: new RTCIceCandidate({
                      candidate: 'candidate:1 1 udp 1234 8.8.4.4 41850 typ srflx',
                      sdpMLineIndex: 0,
                    }),
                  }),
                )
              this.dispatchEvent(new RTCPeerConnectionIceEvent('icecandidate'))
            },
            change === 'delayed' && moved ? 140 : 15,
          )
        }
        get localDescription() {
          const desc = super.localDescription
          if (!this.blocked || !desc) return desc
          return new RTCSessionDescription({ type: desc.type, sdp: withoutCandidates(desc.sdp) })
        }
        async setRemoteDescription(desc: RTCSessionDescriptionInit) {
          return super.setRemoteDescription(
            this.blocked ? { ...desc, sdp: withoutCandidates(desc.sdp!) } : desc,
          )
        }
      }
      const audio = new AudioContext()
      const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
      const room = new Room(
        { name: host ? 'Host' : 'Guest', avatar: '' },
        {
          stun: nodes,
          track,
          server: center,
          lan: '',
          turn: async () => {
            relayRequests++
            return []
          },
        },
        () => {},
        () => {},
        () => {},
      )
      if (change === 'silent') await diagnose(nodes)
      const warm = room['warmReverse'].bind(room)
      room['warmReverse'] = (first) => {
        warm(first)
        if (!switches || moved) return
        // The pooled reverse socket was gathered on the previous interface.
        // Fire the notification after pooling and before the next signed offer.
        setTimeout(() => {
          moved = true
          gateway = nodes[1]
          probes.length = 0
          if (!host) window.dispatchEvent(new Event('offline'))
          for (let i = 0; i < 5; i++) {
            if (host)
              (navigator as Navigator & { connection: EventTarget }).connection.dispatchEvent(
                new Event('change'),
              )
            else window.dispatchEvent(new Event('online'))
          }
        }, 20)
      }
      return {
        room,
        move() {
          gateway = nodes[1]
          probes.length = 0
        },
        join: (code: string) => room.join(signalInvite(center, code)),
        status: () => ({ probes, sockets, moved, relayRequests }),
        async close() {
          await room.leave(true)
          track.stop()
          await audio.close()
        },
      }
    },
    { host, change, center, nodes },
  )
}

for (const change of ['silent', 'host', 'guest', 'both', 'delayed'] as const) {
  test(
    'room entry after a route change without manual detection, ' + change,
    async ({ page, browser, signald }) => {
      const other = await browser.newPage()
      await simulateInternet([page, other], signald.url, center)
      try {
        const [host, guest] = await Promise.all([player(page, true, change), player(other, false, change)])
        await host.evaluate((p) => p.room.create('Room', 2))
        await expect.poll(() => host.evaluate((p) => !!p.room.state.code)).toBe(true)
        if (change === 'silent') {
          // An already listening host and a guest both have stale rankings.
          await Promise.all([page.clock.fastForward(1800), other.clock.fastForward(1800)])
          for (const p of [host, guest]) await p.evaluate((s) => s.move())
        }
        const code = await host.evaluate((p) => p.room.state.code)
        await guest.evaluate((p, code) => p.join(code), code)
        await expect
          .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 5500 })
          .toBe('connected')
        for (const p of [host, guest]) {
          const state = await p.evaluate((s) => s.status())
          expect(state.relayRequests).toBe(0)
          if (change === 'silent') {
            expect(state.probes).toEqual(nodes)
            expect(state.sockets).toContain(nodes[1])
          } else if (
            change === 'both' ||
            change === 'delayed' ||
            (p === host ? 'host' : 'guest') === change
          ) {
            expect(state.moved).toBe(true)
            expect(state.probes).toEqual(nodes)
            expect(state.sockets).toContain(nodes[1])
            expect(state.sockets.length).toBeGreaterThanOrEqual(3)
          }
          expect(await p.evaluate((s) => s.room.diagnosticReport())).not.toMatch(/example\.test|8\.8\.4\.4/)
        }
        await host.evaluate((p) => p.room.send('ready'))
        await expect
          .poll(() => guest.evaluate((p) => p.room.state.messages.some((m) => m.text === 'ready')))
          .toBe(true)
        for (const p of [guest, host]) await p.evaluate((s) => s.close())
      } finally {
        await other.close()
      }
    },
  )
}

test('old probes cannot overwrite a new route, and scores expire even after a silent change', async ({
  page,
}) => {
  await page.clock.install()
  await page.goto('/mark.svg')
  const result = await page.evaluate(async (nodes) => {
    const { diagnose, rankedServers } = await import('/src/network/stun.ts')
    const jobs: (() => void)[] = []
    let route = nodes[0]
    class Probe {
      constructor(private config: RTCConfiguration) {}
      onicecandidate?: (e: unknown) => void
      createDataChannel() {}
      close() {}
      async setLocalDescription() {
        const available = this.config.iceServers![0].urls === route
        jobs.push(() => {
          if (available) this.onicecandidate?.({ candidate: { address: '8.8.4.4', type: 'srflx' } })
          this.onicecandidate?.({ candidate: null })
        })
      }
    }
    Object.defineProperty(window, 'RTCPeerConnection', { value: Probe })
    const old = diagnose(nodes)
    const late = jobs.splice(0)
    window.dispatchEvent(new Event('online'))
    route = nodes[1]
    const now = diagnose(nodes)
    for (const send of jobs.splice(0)) send()
    await now
    const fresh = rankedServers(nodes)
    for (const send of late) send()
    await old
    return [fresh, rankedServers(nodes)]
  }, nodes)
  expect(result).toEqual([[...nodes].reverse(), [...nodes].reverse()])
  await page.clock.fastForward(31_000)
  expect(
    await page.evaluate(async (nodes) => (await import('/src/network/stun.ts')).rankedServers(nodes), nodes),
  ).toEqual(nodes)
})

test('automatic checks respect LAN and opt-out, stop on departure and never probe a local helper', async ({
  page,
}) => {
  await page.clock.install()
  await page.goto('/mark.svg')
  const fixture = await page.evaluateHandle(
    async ({ nodes, center }) => {
      const { Room } = await import('/src/rtc/rtc.ts')
      const requests: string[] = []
      let live = 0
      class SilentProbe {
        constructor(config: RTCConfiguration) {
          requests.push(...config.iceServers!.flatMap((s) => s.urls))
          live++
        }
        createDataChannel() {}
        async setLocalDescription() {}
        close() {
          live--
        }
      }
      Object.defineProperty(window, 'RTCPeerConnection', { value: SilentProbe })
      const audio = new AudioContext()
      const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
      function start(stun: string[], allowLocal = false) {
        const room = new Room(
          { name: 'Host', avatar: '' },
          { stun, track, server: center, lan: '', allowLocal },
          () => {},
          () => {},
          () => {},
        )
        // No signaling or real DNS in this lifecycle test.
        room['publish'] = async () => {}
        room.create('Room', 2)
        return room
      }
      const lan = start(nodes, true)
      const off = start([])
      const local = start(['stun:127.0.0.1:3478', 'stun:[::1]:3479'])
      return {
        state: () => ({ live, requests }),
        start: () => start(nodes),
        async close() {
          for (const room of [lan, off, local]) await room.leave(true)
          track.stop()
          await audio.close()
        },
      }
    },
    { nodes, center },
  )
  const state = () => fixture.evaluate((s) => s.state())
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.clock.fastForward(250)
  expect(await state()).toEqual({ live: 0, requests: [] })
  const host = await fixture.evaluateHandle((s) => s.start())
  expect(await state()).toEqual({ live: 2, requests: nodes })
  await page.evaluate(() => window.dispatchEvent(new Event('offline')))
  expect((await state()).live).toBe(0)
  await page.evaluate(() => {
    for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('online'))
  })
  await page.clock.fastForward(100)
  expect(await state()).toEqual({ live: 2, requests: [...nodes, ...nodes] })
  await host.evaluate((s) => s.leave(true))
  expect((await state()).live).toBe(0)
  await page.clock.fastForward(1600)
  expect((await state()).live).toBe(0)
  await fixture.evaluate((s) => s.close())
})
