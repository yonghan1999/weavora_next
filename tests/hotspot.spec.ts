import { gameHeader } from '../src/gameDelivery'
import { createHmac } from 'node:crypto'
import { testTurnUrl, turnTransport } from './turnConfig'
import { chromium, expect } from '@playwright/test'
import { test } from './signald'
import { test as centerTest } from './clubServer'
import { datagram, gateway, peer, route, socket, type NAT } from './wanFixture'

// Model a carrier that uses different public ports for STUN and the home
// peer. The mobile firewall only accepts return traffic from a destination
// it contacted. A restrictive home router also checks the exact source port.
// All packets stay on loopback. Only the signed SDP contains public aliases.
async function cellularRoute(home: NAT, mobile: NAT, strict: boolean, jitter = false) {
  const loopback = '127.0.0.1'
  const mapped = await Promise.all(mobile.mappings.map(() => socket(loopback)))
  const contacted = new Map<number, Set<number>>()
  const sent = (from: number, to: number) => {
    let ports = contacted.get(from)
    if (!ports) contacted.set(from, (ports = new Set()))
    ports.add(to)
  }
  let discarded = 0,
    delivered = 0
  let offline = false
  const queue = new Set<ReturnType<typeof setTimeout>>()
  const missed = new Set<number>()
  // Model changing radio latency and one lost connectivity check in each
  // direction. Keep simulated outages on the UDP path, not the app clock.
  function forward(source: (typeof mapped)[number], data: Buffer, port: number) {
    if (offline) return
    if (!jitter) {
      source.send(data, port, loopback)
      delivered++
      return
    }
    const id = source.address().port
    if (
      !missed.has(id) &&
      data.length >= 20 &&
      data.readUInt16BE(0) === 1 &&
      data.readUInt32BE(4) === 0x2112a442
    ) {
      missed.add(id)
      return
    }
    const timer = setTimeout(
      () => {
        queue.delete(timer)
        if (offline) return
        source.send(data, port, loopback)
        delivered++
      },
      [41, 53, 58, 49, 70, 67, 51][(delivered + queue.size) % 7],
    )
    queue.add(timer)
  }
  for (const target of home.mappings) {
    target.external.on('message', (data, remote) => {
      if (remote.address !== loopback) return
      const index = mobile.mappings.findIndex((m) => m.internal === remote.port)
      if (index < 0) return
      const source = mapped[index]
      const port = source.address().port
      sent(port, target.external.address().port)
      if (!target.internal || (strict && !contacted.get(target.external.address().port)?.has(port))) {
        discarded++
        return
      }
      forward(source, data, target.internal)
    })
  }
  for (const [i, target] of mobile.mappings.entries()) {
    for (const endpoint of [target.external, mapped[i]]) {
      endpoint.on('message', (data, remote) => {
        if (remote.address !== loopback) return
        const source = home.mappings.find((m) => m.internal === remote.port)
        if (!source) return
        const port = source.external.address().port
        sent(port, endpoint.address().port)
        if (!target.internal || !contacted.get(endpoint.address().port)?.has(port)) {
          discarded++
          return
        }
        forward(source.external, data, target.internal)
      })
    }
  }
  return {
    interrupt(value: boolean) {
      offline = value
    },
    get lostChecks() {
      return missed.size
    },
    recover() {
      strict = false
    },
    get discarded() {
      return discarded
    },
    get delivered() {
      return delivered
    },
    close() {
      offline = true
      for (const timer of queue) clearTimeout(timer)
      mapped.forEach((s) => s.close())
    },
  }
}

type Player = Awaited<ReturnType<typeof peer>>

// The data channel can open while getStats still reports the selected
// candidate pair as in-progress. Wait for one complete, successful sample.
async function expectTurnPair(player: Player) {
  await expect
    .poll(() => player.evaluate((p) => p.selected()))
    .toMatchObject({
      state: 'succeeded',
      local: { candidateType: 'relay', relayProtocol: turnTransport },
      remote: { candidateType: 'relay' },
    })
}

async function play(sender: Player, receiver: Player, family: 'IPv4' | 'IPv6') {
  await expect.poll(() => sender.evaluate((p) => p.room.state.members.every((m) => m.game))).toBe(true)
  const f = await sender.evaluate(({ room }) => room.state.members.find((m) => m.id === room.state.me)!)
  const to = await receiver.evaluate(({ room }) => room.state.members.find((m) => m.id === room.state.me)!)
  const bytes = datagram(f.ip, to.ip)
  await sender.evaluate(
    ({ room }, p) => {
      room.send('network test')
      room.game(p.id, new Uint8Array(p.bytes))
    },
    { id: to.id, bytes },
  )
  await expect.poll(() => receiver.evaluate((p) => p.packets)).toEqual([{ id: f.id, bytes }])
  // RTC counts the envelope, receipts and validation traffic too.
  await expect
    .poll(() => receiver.evaluate(async (p) => (await p.received()).receivedBytes))
    .toBeGreaterThanOrEqual(bytes.length + gameHeader)
  await expect
    .poll(() =>
      receiver.evaluate((p) =>
        p.room.state.messages.some((m) => m.text === 'network test' && m.from !== p.room.state.me),
      ),
    )
    .toBe(true)
  await expect
    .poll(() => receiver.evaluate((p) => p.received()), { timeout: 10000 })
    .toMatchObject({ opus: true, remoteTone: true, receivedBytes: expect.any(Number), path: 'nat', family })
}

for (const homeHosts of [true, false]) {
  for (const scenario of [
    'only home advertised',
    'carrier changes port',
    'radio dropout',
    'strict port filtering',
    'hidden IPv6',
    'primary IPv6 only',
    'late IPv6',
    'desktop IPv6',
    'first mapping missing',
  ]) {
    test(
      'hotspot, ' + (homeHosts ? 'home' : 'mobile') + ' hosts, ' + scenario,
      async ({ page, baseURL, launchOptions, signald }) => {
        const second = await chromium.launch(launchOptions)
        const unlisted = scenario === 'only home advertised'
        const blocked = scenario === 'strict port filtering'
        const radio = scenario === 'radio dropout'
        const hidden = scenario === 'hidden IPv6'
        const late = scenario === 'late IPv6'
        const delay = { delayFirst: late, delayMs: 5150 }
        const desktop = scenario === 'desktop IPv6'
        const dual = desktop || late || hidden || scenario === 'primary IPv6 only'
        const transient = scenario === 'first mapping missing'
        const home = await gateway('8.8.8.8', { slots: 6, allowInbound: unlisted })
        const mobile = await gateway(unlisted ? '' : '1.1.1.1', { slots: 6 })
        const special =
          !unlisted && !transient ? await cellularRoute(home, mobile, dual || blocked, radio) : undefined
        if (!special) {
          route(mobile, home)
          route(home, mobile)
        }
        const home6 = dual
          ? await gateway('2400:3200::1', { ...delay, slots: 6, allowInbound: hidden })
          : undefined
        const mobile6 = dual ? await gateway('2400:3200::2', { ...delay, slots: 6 }) : undefined
        if (home6 && mobile6) {
          // In one case the second signed IPv6 socket is blocked and only
          // the primary's original, separately authenticated mapping can work.
          if (!hidden && !desktop) home6.blockFrom = mobile6.blockFrom = 1
          route(home6, mobile6)
          route(mobile6, home6)
        }
        try {
          const other = await second.newPage({ baseURL })
          if (blocked) await other.clock.install()
          const homeClient = await peer(
            homeHosts ? page : other,
            homeHosts ? 'Host' : 'Guest',
            home,
            mobile,
            home6,
            mobile6,
            signald.url,
            transient || desktop ? scenario : undefined,
          )
          const mobileClient = await peer(
            homeHosts ? other : page,
            homeHosts ? 'Guest' : 'Host',
            mobile,
            home,
            mobile6,
            home6,
            signald.url,
            scenario,
          )
          const [host, guest] = homeHosts ? [homeClient, mobileClient] : [mobileClient, homeClient]
          await host.evaluate(({ room }) => room.create('test', 2, 'room'))
          await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
          const code = await host.evaluate(({ room }) => room.state.code)
          await guest.evaluate((p, code) => p.joinLink(code, 'room'), code)
          if (blocked) {
            for (let i = 1; i <= 3; i++) {
              await expect.poll(() => guest.evaluate((p) => p.rounds.length)).toBe(i)
              await expect.poll(() => host.evaluate((p) => p.rounds.length)).toBe(i)
              await expect.poll(() => special!.discarded).toBeGreaterThan(0)
              await other.clock.fastForward(12_100)
            }
            await expect.poll(() => guest.evaluate((p) => p.room.state.phase)).toBe('closed')
            expect(await guest.evaluate((p) => p.room.state.issue?.candidates)).toContain('IPv4')
            expect(await guest.evaluate((p) => p.room.state.issue?.advice)).toContain(
              '这次没有可用的服务器中转',
            )
            expect(special!.delivered).toBe(0)
            for (const p of [host, guest]) {
              expect(await p.evaluate((p) => p.rounds.map((r) => r.round))).toEqual([1, 2, 3])
              await expect.poll(() => p.evaluate((p) => p.openTransports())).toBe(0)
            }
            return
          }
          await expect
            .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: late ? 16500 : 10500 })
            .toBe('connected')
          if (radio) {
            expect(special!.lostChecks).toBeGreaterThanOrEqual(2)
            const previous = await guest.evaluateHandle((p) => [...p.room['links'].values()][0].pc)
            const members = () => guest.evaluate((p) => p.room.state.members.map((m) => [m.id, m.ip]))
            const addresses = await members()
            // Cover both a new join and an ongoing call. Force a real ICE
            // disconnect, including the interval when the host is detached.
            if (homeHosts) {
              for (const p of [host, guest])
                await expect.poll(() => p.evaluate(async (p) => (await p.received()).remoteTone)).toBe(true)
            }
            special!.interrupt(true)
            await expect
              .poll(() => guest.evaluate((p) => !!p.room['offlineHost']), { timeout: 15000 })
              .toBe(true)
            expect(await previous.evaluate((pc) => pc.connectionState)).toBe('disconnected')
            special!.interrupt(false)
            await expect.poll(members, { timeout: 10000 }).toEqual(addresses)
            expect(await previous.evaluate((pc) => pc.connectionState)).toBe('connected')
          }
          // Signaling is never a data path.
          await signald.stop()
          for (const p of [host, guest]) {
            expect(await p.evaluate((p) => p.room.state.members.length)).toBe(2)
            expect(await p.evaluate((p) => p.violations)).toEqual([])
            expect(await p.evaluate((p) => p.supplements())).toBe(late ? 1 : 0)
            expect(await p.evaluate((p) => p.localChecks())).toBe(desktop ? 2 : 0)
            expect(await p.evaluate((p) => p.openTransports())).toBe(1)
            // The reverse attempt now overlaps the delayed first mapping.
            // Only that original socket can carry packets in the late case.
            if (late) expect(await p.evaluate((p) => p.originalWon())).toBe(true)
            const rounds = await p.evaluate((p) => p.rounds.map((r) => r.round))
            // Losing the first check in both directions can now overlap a second direct port.
            if (radio) {
              expect([[1], [1, 2]]).toContainEqual(rounds)
              expect(await p.evaluate((p) => p.relayRequests())).toBe(0)
            } else expect(rounds).toEqual(transient || late ? [1, 2] : [1])
            await p.evaluate(({ room }) => room.flags({ game: true, muted: false }))
          }
          await expect
            .poll(() => homeClient.evaluate((p) => p.selected()))
            .toMatchObject({
              state: 'succeeded',
              remote: { candidateType: transient || (dual && !hidden) ? 'srflx' : 'prflx' },
            })
          if (dual) {
            expect(special!.delivered).toBe(0)
            expect(Math.min(home6!.records, mobile6!.records)).toBeGreaterThan(0)
          } else if (special) expect(special.delivered).toBeGreaterThan(0)
          await Promise.all([
            play(host, guest, dual ? 'IPv6' : 'IPv4'),
            play(guest, host, dual ? 'IPv6' : 'IPv4'),
          ])
        } finally {
          await second.close()
          special?.close()
          home.close()
          mobile.close()
          home6?.close()
          mobile6?.close()
        }
      },
    )
  }
}

for (const scenario of [
  'late initial reply',
  'late reverse reply',
  'unavailable relay',
  'slow handshake',
  'signaling lost during handshake',
  'signaling lost during stalled handshake',
  'last transport fails',
  'last transport times out',
  'late during credentials',
  'reverse installation failure',
  'network restored',
]) {
  test('hotspot reconnection, ' + scenario, async ({ page, baseURL, launchOptions, signald }) => {
    const second = await chromium.launch(launchOptions)
    const a = await gateway('8.8.8.8', { slots: 5 })
    const b = await gateway('1.1.1.1', { slots: 5 })
    const lateFirst = scenario === 'late initial reply'
    const grant = scenario === 'late during credentials'
    const lateSecond = scenario === 'late reverse reply' || grant
    const missing = scenario === 'unavailable relay'
    const failedInstall = scenario === 'reverse installation failure'
    const last = scenario.startsWith('last transport')
    const stalled = scenario === 'signaling lost during stalled handshake'
    const interrupted = stalled || scenario === 'signaling lost during handshake'
    const handshaking = last || interrupted || scenario === 'slow handshake'
    const online = scenario === 'network restored'
    // Only the intended round can pass. Keep real end-to-end ICE and DTLS.
    a.blockMappings = b.blockMappings = lateFirst ? 0 : missing || grant || failedInstall ? 2 : 1
    a.blockFrom = b.blockFrom = a.blockMappings + 1
    if (handshaking) a.holdHandshake = b.holdHandshake = true
    route(a, b)
    route(b, a)
    try {
      const other = await second.newPage({ baseURL })
      await other.clock.install()
      const host = await peer(page, 'Host', a, b, undefined, undefined, signald.url, scenario)
      const guest = await peer(other, 'Guest', b, a, undefined, undefined, signald.url, scenario)
      await host.evaluate(({ room }) => room.create('Mobile', 2, ''))
      await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
      const code = await host.evaluate(({ room }) => room.state.code)
      await guest.evaluate((p, code) => p.joinLink(code, ''), code)
      const rounds = async (n: number) => {
        for (const p of [host, guest])
          await expect.poll(() => p.evaluate((item) => item.rounds.length)).toBe(n)
      }
      await rounds(1)
      await expect.poll(() => a.blocked).toBeGreaterThan(0)
      const cameBack = () =>
        other.evaluate(() => {
          for (let i = 0; i < 5; i++) window.dispatchEvent(new Event('online'))
        })
      if (online) await cameBack()
      else await other.clock.fastForward(4600)
      await rounds(2)
      if (lateFirst) await host.evaluate((p) => p.delayed())
      if (online) await cameBack()
      if (failedInstall) await rounds(3)
      else if (lateSecond || missing) {
        if (!lateSecond) await expect.poll(() => a.mappings[1].opened && b.mappings[1].opened).toBe(true)
        await other.clock.fastForward(lateSecond ? 20100 : 12100)
        if (grant) {
          await expect.poll(() => guest.evaluate((p) => p.relayRequests())).toBe(1)
          await guest.evaluate((p) => p.delayed())
          await expect.poll(() => a.mappings[1].opened && b.mappings[1].opened).toBe(true)
          await guest.evaluate((p) => p.releaseCredentials())
        }
        await rounds(3)
        if (grant) {
          // The second answer arrived after its timer had elapsed while the
          // third request was getting credentials. Its old 12 s timer must
          // not abort the third request's 20 s answer window.
          await other.clock.fastForward(12100)
          expect(await guest.evaluate((p) => p.room.state.phase)).toBe('joining')
          await guest.evaluate((p) => p.delayed())
        } else if (lateSecond) await guest.evaluate((p) => p.delayed())
      } else if (handshaking) {
        await expect.poll(() => a.handshakes + b.handshakes).toBeGreaterThan(0)
        await expect.poll(() => guest.evaluate((p) => p.directHandshake())).toBe(true)
        if (interrupted) {
          await expect.poll(() => host.evaluate((p) => p.directHandshake())).toBe(true)
          await guest.evaluate((p) => p.disconnect())
          await expect.poll(() => guest.evaluate((p) => p.room['guest']?.['socket'] === undefined)).toBe(true)
          if (stalled) {
            a.blockFrom = b.blockFrom = 5
            await other.clock.fastForward(2600)
            await expect.poll(() => guest.evaluate((p) => p.sessions())).toBe(2)
            await expect.poll(() => a.mappings[2].opened && b.mappings[2].opened).toBe(true)
          }
        } else await other.clock.fastForward(12100)
        expect(await guest.evaluate((p) => p.relayRequests())).toBe(0)
        if (last) {
          await rounds(3)
          await expect.poll(() => a.mappings[2].opened && b.mappings[2].opened).toBe(true)
          if (scenario === 'last transport fails') {
            await guest.evaluate(({ room }) => {
              const final = [...room['pending']].find((path) => path.round === 3)!
              final.pc.close()
              final.onClose?.()
            })
          } else await other.clock.fastForward(12100)
          expect(await guest.evaluate((p) => p.room.state.phase)).toBe('joining')
        }
        a.holdHandshake = b.holdHandshake = false
      }
      await expect.poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 8500 }).toBe('connected')
      expect(Math.min(a.records, b.records)).toBeGreaterThan(0)
      if (interrupted) expect(await guest.evaluate((p) => p.sessions())).toBe(stalled ? 2 : 1)
      await signald.stop()
      // Resume just one webview after its room timer has expired. The
      // live direct link should confirm the roster without signaling.
      await other.clock.fastForward(61000)
      await guest.evaluate(({ room }) => room.send('Still here'))
      await expect.poll(() => host.evaluate((p) => p.room.state.messages.at(-1)?.text)).toBe('Still here')
      for (const p of [host, guest]) {
        // Only the guest clock was advanced. The host's handshake grace
        // on the old signaling session still expires in real time.
        await expect.poll(() => p.evaluate((p) => p.openTransports()), { timeout: 4000 }).toBe(1)
        expect(await p.evaluate((p) => p.relayRequests())).toBe((missing || grant) && p === guest ? 1 : 0)
        expect(await p.evaluate((p) => p.violations)).toEqual([])
      }
      await expect.poll(() => guest.evaluate(({ room }) => room['rosterDeadline'] > Date.now())).toBe(true)
      if (online) {
        // A genuinely stalled peer gets just one probe, not an indefinite
        // extension of room membership while its socket appears open.
        const previous = await guest.evaluateHandle(({ room }) => room['links'].get(room.state.host)!)
        await host.evaluate(({ room }) => {
          room['syncRoster'] = () => {}
        })
        await other.clock.fastForward(61000)
        expect(await previous.evaluate((link) => link.closed)).toBe(false)
        await other.clock.fastForward(3100)
        expect(await previous.evaluate((link) => link.closed)).toBe(true)
      }
    } finally {
      await second.close()
      a.close()
      b.close()
    }
  })
}

for (const mode of ['home', 'mobile', 'silent recovery'] as const) {
  const homeHosts = mode === 'home'
  const silent = mode === 'silent recovery'
  test(
    'strict hotspot only uses coturn after two direct tries, then returns to direct, host=' +
      (homeHosts ? 'home' : 'mobile') +
      (silent ? ' after a failed background retry without a network event' : ''),
    async ({ page, baseURL, launchOptions, signald }) => {
      const port = Number(process.env.WEAVORA_TEST_TURN_PORT || 0)
      const secret = process.env.WEAVORA_TEST_TURN_SECRET
      test.skip(!port || !secret, 'Run with the isolated coturn fixture')
      test.setTimeout(silent ? 150000 : 65000)
      const server = (name: string) => {
        const username = Math.floor(Date.now() / 1000 + 600) + ':mobile-test-' + name
        return {
          urls: testTurnUrl(port),
          username,
          credential: createHmac('sha1', secret!).update(username).digest('base64'),
        }
      }
      const second = await chromium.launch(launchOptions)
      const home = await gateway('8.8.8.8', { slots: 6 })
      const mobile = await gateway('1.1.1.1', { slots: 6 })
      const carrier = await cellularRoute(home, mobile, true)
      const [a, b] = homeHosts ? [home, mobile] : [mobile, home]
      try {
        const other = await second.newPage({ baseURL })
        if (!silent) await other.clock.install()
        const host = await peer(page, 'Host', a, b, undefined, undefined, signald.url, undefined, server('a'))
        const guest = await peer(
          other,
          'Guest',
          b,
          a,
          undefined,
          undefined,
          signald.url,
          undefined,
          server('b'),
        )
        const players = [host, guest]
        await host.evaluate(({ room }) => room.create('test', 2, 'room'))
        await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
        const code = await host.evaluate(({ room }) => room.state.code)
        await guest.evaluate((p, code) => p.joinLink(code, 'room'), code)
        let rejected = 0
        for (const round of [1, 2]) {
          for (const p of players) {
            await expect.poll(() => p.evaluate((p) => p.rounds.length), { timeout: 20000 }).toBe(round)
            expect(await p.evaluate((p) => p.relayRequests())).toBe(0)
          }
          await expect.poll(() => carrier.discarded).toBeGreaterThan(rejected)
          rejected = carrier.discarded
          if (!silent) await other.clock.fastForward(round === 1 ? 4600 : 12100)
        }
        await expect
          .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: silent ? 30000 : 20000 })
          .toBe('connected')
        expect(carrier.delivered).toBe(0)
        for (const p of players) {
          expect(await p.evaluate((p) => p.rounds.map((r) => r.round))).toEqual([1, 2, 3])
          expect(await p.evaluate((p) => p.relayRequests())).toBe(1)
          await expectTurnPair(p)
          await p.evaluate(({ room }) => room.flags({ game: true, muted: false }))
        }
        await signald.stop()
        const original = await guest.evaluate((p) => p.room.state.members.map((m) => [m.id, m.ip]))
        await guest.evaluate((p) => p.room.send('via fallback'))
        await expect.poll(() => host.evaluate((p) => p.room.state.messages.at(-1)?.text)).toBe('via fallback')
        for (const p of players)
          await expect
            .poll(() => p.evaluate((p) => p.received()), { timeout: 8000 })
            .toMatchObject({ path: 'turn', opus: true, remoteTone: true })
        if (silent) {
          // A carrier can change its filtering without any OS notification.
          // Keep the first background probe blocked until it is discarded,
          // and verify the active relay still works before allowing a retry.
          const probe = () => host.evaluate((p) => p.room['upgrades'].size)
          await expect.poll(probe, { timeout: 24000 }).toBe(1)
          await expect.poll(probe, { timeout: 32000, intervals: [180, 350] }).toBe(0)
          expect(carrier.delivered).toBe(0)
          for (const p of players) {
            await expectTurnPair(p)
          }
          await guest.evaluate((p) => p.room.send('still connected'))
          await expect
            .poll(() => host.evaluate((p) => p.room.state.messages.at(-1)?.text))
            .toBe('still connected')
        }
        carrier.recover()
        if (!silent)
          for (const p of players)
            await p.evaluate(() => {
              window.dispatchEvent(new Event('online'))
            })
        await expect.poll(() => carrier.delivered, { timeout: silent ? 56000 : 10000 }).toBeGreaterThan(0)
        for (const p of players) {
          await expect.poll(() => p.evaluate((p) => p.openTransports()), { timeout: 12000 }).toBe(1)
          await expect
            .poll(() => p.evaluate((p) => p.selected()))
            .toMatchObject({
              state: 'succeeded',
              remote: { candidateType: expect.stringMatching(/^(?:srflx|prflx)$/) },
            })
          expect(await p.evaluate((p) => p.relayRequests())).toBe(1)
          expect(await p.evaluate((p) => p.violations)).toEqual([])
        }
        expect(await guest.evaluate((p) => p.room.state.members.map((m) => [m.id, m.ip]))).toEqual(original)
        await Promise.all([play(host, guest, 'IPv4'), play(guest, host, 'IPv4')])
      } finally {
        await second.close()
        carrier.close()
        home.close()
        mobile.close()
      }
    },
  )
}

test('hotspot keeps a slow live IPv4 handshake if the browser rejects every extra IPv6 address', async ({
  page,
  baseURL,
  launchOptions,
  signald,
}) => {
  const second = await chromium.launch(launchOptions)
  const a = await gateway('8.8.8.8')
  const b = await gateway('1.1.1.1')
  const v6 = await gateway('2400:3200::1')
  a.holdHandshake = b.holdHandshake = true
  route(a, b)
  route(b, a)
  try {
    const other = await second.newPage({ baseURL })
    await other.clock.install()
    const host = await peer(page, 'Host', a, b, v6, undefined, signald.url)
    const guest = await peer(other, 'Guest', b, a, undefined, v6, signald.url, 'reject extra family')
    await host.evaluate(({ room }) => room.create('test', 2))
    await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
    await guest.evaluate((p, c) => p.joinLink(c, ''), await host.evaluate((p) => p.room.state.code))
    await expect.poll(() => a.handshakes + b.handshakes).toBeGreaterThan(0)
    await other.clock.fastForward(2550)
    await expect.poll(() => guest.evaluate((p) => p.rejected())).toBe(1)
    expect(await guest.evaluate((p) => p.openTransports())).toBe(1)
    a.holdHandshake = b.holdHandshake = false
    await expect.poll(() => guest.evaluate((p) => p.room.state.phase)).toBe('connected')
    for (const p of [host, guest]) {
      expect(await p.evaluate((p) => p.rounds.map((r) => r.round))).toEqual([1])
      expect(await p.evaluate((p) => p.violations)).toEqual([])
    }
  } finally {
    await second.close()
    a.close()
    b.close()
    v6.close()
  }
})

// Exercise the same number exchange as NumberJoin, without leaking the
// invitation to the runner or starting any ICE before both peers agree.
async function joinByNumber(host: Player, guest: Player, center: string) {
  await expect.poll(() => host.evaluate(({ room }) => room.state.number)).toMatch(/^\d{9}$/)
  const number = await host.evaluate(({ room }) => room.state.number!)
  const request = await guest.evaluateHandle(
    async (player, { center, number }) => {
      const path = '/src/roomNumber.ts'
      const { requestNumber }: typeof import('../src/roomNumber') = await import(path)
      let check = ''
      const result = requestNumber(
        new URL('/numbers', center).href,
        number,
        (value) => {
          check = value
        },
        new AbortController().signal,
      )
      return {
        check: () => check,
        connect: async () => player.joinApproved(await result, 'room'),
      }
    },
    { center, number },
  )
  await expect.poll(() => request.evaluate((r) => r.check())).toMatch(/^\d{6}$/)
  const check = await request.evaluate((r) => r.check())
  await expect
    .poll(() => host.evaluate(({ room }, check) => room.state.requests?.[0]?.check === check, check))
    .toBe(true)
  expect(await guest.evaluate((p) => p.sessions())).toBe(0)
  for (const p of [host, guest]) {
    expect(await p.evaluate((p) => p.openTransports())).toBe(0)
    expect(await p.evaluate((p) => p.relayRequests())).toBe(0)
  }
  await host.evaluate(({ room }) => room.decide(room.state.requests![0].id, true))
  await request.evaluate((r) => r.connect())
}

for (const scenario of [
  'automatic invite',
  'approved number',
  'untrusted WS invite',
  'WS without direct candidates',
  'host cannot allocate a relay',
  'working direct path',
  'unsupported center',
]) {
  centerTest.describe(() => {
    const supported = scenario !== 'unsupported center'
    const direct = scenario === 'working direct path'
    const empty = scenario === 'WS without direct candidates'
    const hostFails = scenario === 'host cannot allocate a relay'
    const relay = supported && !direct
    centerTest.use({ guestTurn: supported })
    centerTest('anonymous center, ' + scenario, async ({ page, baseURL, launchOptions, club }) => {
      const port = Number(process.env.WEAVORA_TEST_TURN_PORT)
      centerTest.skip(!port || !process.env.WEAVORA_TEST_TURN_SECRET, 'Run with the isolated coturn fixture')
      centerTest.setTimeout(65000)
      const service = {
        signal: club.signal,
        publicUrl: empty || scenario === 'untrusted WS invite' ? 'ws://9.9.9.9:18080/ws' : club.center,
        turnUrl: testTurnUrl(port),
      }
      const second = await chromium.launch(launchOptions)
      const a = await gateway('8.8.8.8', { slots: 6 })
      const b = await gateway('1.1.1.1', { slots: 6 })
      // A center with no guest TURN must preserve the third direct attempt.
      a.blockMappings = b.blockMappings = direct ? 0 : relay ? 6 : 2
      route(a, b)
      route(b, a)
      try {
        const other = await second.newPage({ baseURL })
        await other.clock.install()
        const fault = empty ? 'empty direct rounds' : undefined
        const host = await peer(
          page,
          'Host',
          a,
          b,
          undefined,
          undefined,
          service,
          hostFails ? 'unavailable relay' : fault,
        )
        const guest = await peer(other, 'Guest', b, a, undefined, undefined, service, fault)
        const players = [host, guest]
        await host.evaluate(({ room }) => room.create('test', 2, 'room'))
        await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
        if (scenario === 'approved number') await joinByNumber(host, guest, club.center)
        else
          await guest.evaluate(
            (p, code) => p.joinLink(code, 'room'),
            await host.evaluate(({ room }) => room.state.code),
          )
        if (!direct) {
          for (const round of [1, 2]) {
            for (const p of players) {
              await expect.poll(() => p.evaluate((p) => p.rounds.length)).toBe(round)
              expect(await p.evaluate((p) => p.relayRequests())).toBe(0)
            }
            if (empty) {
              for (const p of players) {
                expect(await p.evaluate((p) => p.rounds.at(-1)?.candidates)).toBe(0)
                expect(await p.evaluate((p) => p.supplements())).toBe(0)
              }
            } else {
              await expect.poll(() => a.mappings[round - 1].opened && b.mappings[round - 1].opened).toBe(true)
              await other.clock.fastForward(round === 1 ? 4600 : 12100)
            }
          }
        }
        if (hostFails) {
          await expect.poll(() => host.evaluate((p) => p.relayRequests())).toBe(1)
          // The host rejects the third offer. Its retry can leave an older
          // direct attempt alive briefly. Keep the relay result in diagnostics.
          await expect
            .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 11000 })
            .toBe('closed')
          expect(await guest.evaluate((p) => p.room.state.issue?.title)).toContain('直连和服务器中转')
          for (const p of players) {
            expect(await p.evaluate((p) => p.relayRequests())).toBe(1)
            await expect.poll(() => p.evaluate((p) => p.openTransports())).toBe(0)
          }
          return
        }
        await expect
          .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 15000 })
          .toBe('connected')
        const roster = () => guest.evaluate(({ room }) => room.state.members.map((m) => [m.id, m.ip]))
        const initial = await roster()
        expect(initial).toHaveLength(2)
        for (const p of players) {
          expect(await p.evaluate((p) => p.supportsTurn())).toBe(supported)
          expect(await p.evaluate((p) => p.rounds.map((r) => [r.round, r.turn]))).toEqual(
            direct
              ? [[1, false]]
              : [
                  [1, false],
                  [2, false],
                  [3, relay],
                ],
          )
          expect(await p.evaluate((p) => p.relayRequests())).toBe(relay ? 1 : 0)
          await p.evaluate(({ room }) => room.flags({ game: true, muted: false }))
        }
        if (relay) {
          for (const p of players) {
            await expectTurnPair(p)
            await expect
              .poll(() => p.evaluate((p) => p.received()), { timeout: 8000 })
              .toMatchObject({ path: 'turn', opus: true, remoteTone: true })
          }
          await guest.evaluate(({ room }) => room.send('over TURN'))
          await expect
            .poll(() => host.evaluate(({ room }) => room.state.messages.at(-1)?.text))
            .toBe('over TURN')
          a.blockMappings = b.blockMappings = 0
          for (const p of players)
            await p.evaluate(() => {
              window.dispatchEvent(new Event('online'))
            })
        }
        for (const p of players) {
          await expect
            .poll(() => p.evaluate((p) => p.selected()), { timeout: 12000 })
            .toMatchObject({
              state: 'succeeded',
              remote: { candidateType: expect.stringMatching(/^(?:srflx|prflx)$/) },
            })
          await expect.poll(() => p.evaluate((p) => p.openTransports())).toBe(1)
          expect(await p.evaluate((p) => p.relayRequests())).toBe(relay ? 1 : 0)
          expect(await p.evaluate((p) => p.violations)).toEqual([])
        }
        expect(await roster()).toEqual(initial)
        await Promise.all([play(host, guest, 'IPv4'), play(guest, host, 'IPv4')])
      } finally {
        await second.close()
        a.close()
        b.close()
      }
    })
  })
}
