import { gameHeader } from '../../src/game/gameDelivery'
import { createHmac } from 'node:crypto'
import { testTurnUrl, turnTransport } from '../fixtures/turnConfig'
import { chromium, expect } from '@playwright/test'
import { test } from '../fixtures/signald'
import { test as centerTest } from '../fixtures/clubServer'
import { datagram, gateway, isIceCheck, peer, route, socket, type NAT } from '../fixtures/wanFixture'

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
    if (!missed.has(id) && isIceCheck(data)) {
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
        if (isIceCheck(data)) mobile.mappings[index].opened = true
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
          if (isIceCheck(data)) source.opened = true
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

// Retransmissions on one mapping cannot stand in for the second attempt.
function expectDirectChecks(a: NAT, b: NAT) {
  for (const nat of [a, b]) expect(nat.mappings.slice(0, 2).map((m) => m.opened)).toEqual([true, true])
}

async function expectRelayRequests(host: Player, guest: Player) {
  // The guest needs credentials to offer round three; the host must first verify that offer.
  expect(await guest.evaluate((p) => p.relayRequestRounds)).toEqual([[1, 2]])
  expect(await host.evaluate((p) => p.relayRequestRounds)).toEqual([[1, 2, 3]])
}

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

async function play(sender: Player, receiver: Player, route: 'IPv4' | 'IPv6' | 'turn') {
  await expect.poll(() => sender.evaluate((p) => p.room.state.members.every((m) => m.game))).toBe(true)
  const f = await sender.evaluate(({ room }) => room.state.members.find((m) => m.id === room.state.me)!)
  const to = await receiver.evaluate(({ room }) => room.state.members.find((m) => m.id === room.state.me)!)
  const bytes = datagram(f.ip, to.ip)
  const message = route === 'turn' ? 'relay test' : 'network test'
  if (route === 'turn') bytes[28] = 1
  await sender.evaluate(
    ({ room }, p) => {
      room.send(p.message)
      room.game(p.id, new Uint8Array(p.bytes))
    },
    { id: to.id, bytes, message },
  )
  await expect.poll(() => receiver.evaluate((p) => p.packets)).toEqual([{ id: f.id, bytes }])
  // RTC counts the envelope, receipts and validation traffic too.
  await expect
    .poll(() => receiver.evaluate(async (p) => (await p.received()).receivedBytes))
    .toBeGreaterThanOrEqual(bytes.length + gameHeader)
  await expect
    .poll(() =>
      receiver.evaluate(
        (p, text) => p.room.state.messages.some((m) => m.text === text && m.from !== p.room.state.me),
        message,
      ),
    )
    .toBe(true)
  const expected = route === 'turn' ? { path: 'turn' } : { path: 'nat', family: route }
  await expect
    .poll(() => receiver.evaluate((p) => p.received()), { timeout: 10000 })
    .toMatchObject({ opus: true, remoteTone: true, receivedBytes: expect.any(Number), ...expected })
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
          if (blocked || hidden) await other.clock.install()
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
          if (hidden && home6 && mobile6) {
            // Keep native ICE running, but hold DTLS so the first check sees
            // a verified pair before the control channel can win the race.
            home6.holdHandshake = mobile6.holdHandshake = true
            await other.clock.pauseAt(Date.now() + 2000)
          }
          await guest.evaluate((p, code) => p.joinLink(code, 'room'), code)
          if (hidden && home6 && mobile6) {
            // The guest arms its check before sending the signed answer.
            // Run the 180 ms family fallback, then cross the check with ICE live.
            await expect.poll(() => host.evaluate((p) => p.rounds.length)).toBe(1)
            const firstCheckMs = 280
            await other.clock.runFor(firstCheckMs - 1)
            await expect.poll(() => home6.handshakes + mobile6.handshakes).toBeGreaterThan(0)
            await expect.poll(() => guest.evaluate((p) => p.directHandshake())).toBe(true)
            await other.clock.runFor(1)
            expect(await guest.evaluate((p) => p.openTransports())).toBe(1)
            home6.holdHandshake = mobile6.holdHandshake = false
            await other.clock.resume()
          }
          if (blocked) {
            for (let i = 1; i <= 3; i++) {
              await expect.poll(() => guest.evaluate((p) => p.rounds.length)).toBe(i)
              await expect.poll(() => host.evaluate((p) => p.rounds.length)).toBe(i)
              await expect.poll(() => special!.discarded).toBeGreaterThan(0)
              await other.clock.fastForward(12_100)
            }
            await expect.poll(() => guest.evaluate((p) => p.room.state.phase)).toBe('closed')
            expect(await guest.evaluate((p) => p.room.state.issue?.candidates)).toBe('连接没有完成。')
            expect(await guest.evaluate((p) => p.room.state.issue?.advice)).toContain(
              '换个网络再用新邀请重试',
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
        await expect
          .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: silent ? 30000 : 20000 })
          .toBe('connected')
        expectDirectChecks(a, b)
        expect(carrier.delivered).toBe(0)
        await expectRelayRequests(host, guest)
        for (const p of players) {
          expect(await p.evaluate((p) => p.rounds.map((r) => [r.round, r.turn]))).toEqual([
            [1, false],
            [2, false],
            [3, true],
          ])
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
      const path = '/src/invites/roomNumber.ts'
      const { requestNumber }: typeof import('../../src/invites/roomNumber') = await import(path)
      let check = ''
      const result = requestNumber(
        new URL('/numbers', center).href,
        number,
        (value) => {
          check = value
        },
        new AbortController().signal,
        player.ticket,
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

async function recoverLateMappings(host: Player, guest: Player, a: NAT, b: NAT) {
  // Neither signed description has a public candidate. Both must be
  // installed while the two loopback STUN servers still withhold replies.
  const checks = await Promise.all(
    [host, guest].map(async (p) => {
      await expect
        .poll(
          () =>
            p.evaluate(({ room }) => {
              const [probe] = room['upgrades'].values()
              return (
                probe?.pc.signalingState === 'stable' &&
                probe.pc.iceGatheringState === 'gathering' &&
                !!probe.pc.remoteDescription &&
                !probe.localCandidates.families.length &&
                !probe.remoteCandidates.families.length
              )
            }),
          { timeout: 10000 },
        )
        .toBe(true)
      return p.evaluateHandle(({ room, supplements }) => {
        const [probe] = room['upgrades'].values()
        const before = supplements()
        return () => {
          const events: { event: string; path?: number; v4?: number }[] = JSON.parse(
            room.diagnosticReport(),
          ).events
          const path = events.findLast((e) => e.event === 'path.probe')?.path
          return {
            sameProbe: room['links'].get(probe.peer) === probe && probe.active,
            signedUpdate: supplements() > before,
            stages: events.filter((e) => e.path === path && e.v4).map((e) => e.event),
          }
        }
      })
    }),
  )
  // Game, audio and chat still travel over the active relay during gathering.
  await Promise.all([play(host, guest, 'turn'), play(guest, host, 'turn')])
  for (const p of [host, guest]) await p.evaluate(({ packets }) => packets.shift())
  a.releaseReplies()
  b.releaseReplies()
  for (const check of checks)
    await expect
      .poll(() => check.evaluate((read) => read()), { timeout: 12000 })
      .toEqual({
        sameProbe: true,
        signedUpdate: true,
        stages: expect.arrayContaining(['ice.sent', 'ice.verified', 'ice.applied']),
      })
}

for (const scenario of [
  'automatic invite',
  'late direct probe mappings',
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
    const late = scenario === 'late direct probe mappings'
    const empty = scenario === 'WS without direct candidates'
    const hostFails = scenario === 'host cannot allocate a relay'
    const relay = supported && !direct
    centerTest.use({ guestTurn: supported })
    centerTest('signed-in center, ' + scenario, async ({ page, baseURL, launchOptions, club }) => {
      const port = Number(process.env.WEAVORA_TEST_TURN_PORT)
      centerTest.skip(!port || !process.env.WEAVORA_TEST_TURN_SECRET, 'Run with the isolated coturn fixture')
      centerTest.setTimeout(65000)
      const service = {
        signal: club.signal,
        ticket: club.ticket,
        publicUrl: empty || scenario === 'untrusted WS invite' ? 'ws://9.9.9.9:18080/ws' : club.center,
        turnUrl: testTurnUrl(port),
      }
      const second = await chromium.launch(launchOptions)
      const a = await gateway('8.8.8.8', { slots: 6 })
      const b = await gateway('1.1.1.1', { slots: 6 })
      // A center with no guest TURN must preserve the third direct attempt.
      a.blockMappings = b.blockMappings = direct ? 0 : relay ? 6 : 2
      if (late) a.holdRepliesFrom = b.holdRepliesFrom = 2
      route(a, b)
      route(b, a)
      try {
        const other = await second.newPage({ baseURL })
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
        // Without guest TURN, the second direct check has a real five-second grace period.
        await expect
          .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: hostFails ? 11000 : 15000 })
          .toBe(hostFails ? 'closed' : 'connected')
        if (!direct && !empty) expectDirectChecks(a, b)
        if (relay) await expectRelayRequests(host, guest)
        if (hostFails) {
          // The host rejects the third offer. Its retry can leave an older
          // direct attempt alive briefly. Keep the relay result in diagnostics.
          expect(await guest.evaluate((p) => p.room.state.issue?.title)).toContain('没能和队友连上')
          for (const p of players) {
            await expect.poll(() => p.evaluate((p) => p.openTransports())).toBe(0)
          }
          return
        }
        const roster = () => guest.evaluate(({ room }) => room.state.members.map((m) => [m.id, m.ip]))
        const initial = await roster()
        expect(initial).toHaveLength(2)
        for (const p of players) {
          expect(await p.evaluate((p) => p.supportsTurn())).toBe(supported)
          if (empty) {
            expect(await p.evaluate((p) => p.rounds.slice(0, 2).map((r) => r.candidates))).toEqual([0, 0])
            expect(await p.evaluate((p) => p.supplements())).toBe(0)
          }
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
          if (late) await recoverLateMappings(host, guest, a, b)
          else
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

for (const transport of ['direct', 'TURN']) {
  centerTest.describe(() => {
    centerTest.use({ guestTurn: true })
    centerTest(
      'signed-in full room, interrupted guest returns over ' + transport,
      async ({ page, baseURL, launchOptions, club }) => {
        const port = Number(process.env.WEAVORA_TEST_TURN_PORT)
        centerTest.skip(
          !port || !process.env.WEAVORA_TEST_TURN_SECRET,
          'Run with the isolated coturn fixture',
        )
        centerTest.setTimeout(55000)
        const service = {
          signal: club.signal,
          ticket: club.ticket,
          publicUrl: club.center,
          turnUrl: testTurnUrl(port),
        }
        const second = await chromium.launch(launchOptions)
        const a = await gateway('8.8.8.8', { slots: 12 })
        const b = await gateway('1.1.1.1', { slots: 12 })
        route(a, b, transport === 'TURN')
        route(b, a, transport === 'TURN')
        try {
          const host = await peer(page, 'Host', a, b, undefined, undefined, service)
          await host.evaluate(({ room }) => room.create('test', 2, 'room'))
          await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
          const context = await second.newContext({ baseURL })
          const join = async () => {
            const tab = await context.newPage()
            const guest = await peer(tab, 'Guest', b, a, undefined, undefined, service)
            await guest.evaluate(
              (p, code) => p.joinLink(code, 'room'),
              await host.evaluate(({ room }) => room.state.code),
            )
            await expect
              .poll(() => guest.evaluate(({ room }) => room.state.phase), { timeout: 18000 })
              .toBe('connected')
            expect(await guest.evaluate((p) => p.relayRequests())).toBe(Number(transport === 'TURN'))
            return { tab, guest }
          }
          const first = await join()
          const original = await host.evaluate(({ room }) => room.state.members[1])
          if (transport === 'direct') {
            // A matching name and even a copied seat hint cannot replace a
            // live player from another browser profile with a different key.
            const stranger = await second.newPage({ baseURL })
            const other = await peer(stranger, 'Guest', b, a, undefined, undefined, service)
            const hints = await first.tab.evaluate(() =>
              Object.entries(localStorage).filter(([k]) => k.startsWith('weavora.guest/')),
            )
            expect(hints).toHaveLength(1)
            await stranger.evaluate((entries) => {
              for (const [k, v] of entries) localStorage.setItem(k, v)
            }, hints)
            await other.evaluate(
              (p, code) => p.joinLink(code, 'room'),
              await host.evaluate(({ room }) => room.state.code),
            )
            await expect.poll(() => other.evaluate(({ room }) => room.state.error)).toBe('房间人数已满')
            expect(await host.evaluate(({ room }) => room.state.members[1].id)).toBe(original.id)
            await stranger.close()
          }
          await first.tab.close()
          const { guest, tab } = await join()
          const id = await guest.evaluate(({ room }) => room.state.me)
          expect(id).not.toBe(original.id)
          expect(await host.evaluate(({ room }) => room.state.members.map((m) => m.id).slice(1))).toEqual([
            id,
          ])
          expect(await host.evaluate(({ room }) => room.state.members[1].ip)).toBe(original.ip)
          await guest.evaluate(({ room }) => room.send('back'))
          await expect.poll(() => host.evaluate(({ room }) => room.state.messages.at(-1)?.text)).toBe('back')
          await guest.evaluate(({ room }) => room.leave())
          await expect.poll(() => host.evaluate(({ room }) => room.state.members.length)).toBe(1)
          expect(
            await tab.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('weavora.guest/'))),
          ).toBe(false)
        } finally {
          await second.close()
          a.close()
          b.close()
        }
      },
    )
  })
}

// Exercise all six directions. Sampling the first connected PC or mixed
// speaker output alone can hide two guests who can only hear the host.
async function playThree(players: Player[], phase: number) {
  const members = await Promise.all(
    players.map((p) => p.evaluate(({ room }) => room.state.members.find((m) => m.id === room.state.me)!)),
  )
  const packet = (from: string, to: string) => {
    const bytes = datagram(from, to)
    bytes[28] = phase
    return bytes
  }
  const message = 'three players ' + phase
  for (const [i, p] of players.entries()) {
    const targets = members
      .filter((_, j) => j !== i)
      .map(({ id, ip }) => ({ id, bytes: packet(members[i].ip, ip) }))
    await p.evaluate(
      ({ room }, { targets, message }) => {
        room.send(message)
        for (const { id, bytes } of targets) room.game(id, new Uint8Array(bytes))
      },
      { targets, message },
    )
  }
  for (const [i, p] of players.entries()) {
    const others = members.filter((_, j) => j !== i)
    const expected = others.map(({ id, ip }) => ({ id, bytes: packet(ip, members[i].ip) }))
    await expect.poll(() => p.evaluate((p) => p.packets)).toEqual(expect.arrayContaining(expected))
    expect(await p.evaluate((p) => p.packets.splice(0).length)).toBe(2)
    await expect
      .poll(
        () =>
          p.evaluate(
            ({ room, audible }, { ids, message }) =>
              ids.every(
                (id) => audible(id) && room.state.messages.some((m) => m.from === id && m.text === message),
              ),
            { ids: others.map((m) => m.id), message },
          ),
        { timeout: 8000 },
      )
      .toBe(true)
  }
}

for (const scenario of ['independent TURN then direct', 'direct from the start', 'helper without TURN']) {
  centerTest.describe(() => {
    const helper = scenario === 'helper without TURN'
    const fallback = scenario === 'independent TURN then direct'
    // Keep TURN available in the helper control so the test detects
    // unnecessary allocations even when a teammate can forward traffic.
    centerTest.use({ guestTurn: true })
    centerTest('signed-in guest mesh, ' + scenario, async ({ page, baseURL, launchOptions, club }) => {
      const port = Number(process.env.WEAVORA_TEST_TURN_PORT)
      centerTest.skip(!port || !process.env.WEAVORA_TEST_TURN_SECRET, 'Run with the isolated coturn fixture')
      centerTest.setTimeout(75000)
      const service = {
        signal: club.signal,
        ticket: club.ticket,
        publicUrl: club.center,
        turnUrl: testTurnUrl(port),
      }
      const browsers = await Promise.all([chromium.launch(launchOptions), chromium.launch(launchOptions)])
      const nets = await Promise.all(
        ['8.8.8.8', '1.1.1.1', '9.9.9.9'].map((ip) => gateway(ip, { slots: 16 })),
      )
      try {
        // Host–A must remain relayed even after A–B recovers. Host–B
        // stays direct. Only the control with two direct legs can use Host.
        const [h, a, b] = nets
        route(h, a, !helper)
        route(a, h, !helper)
        route(h, b)
        route(b, h)
        route(a, b, helper)
        route(b, a, helper)
        if (fallback) {
          a.blockedUntil = Infinity
          a.blockFrom = 0
        }
        const contexts = await Promise.all(browsers.map((b) => b.newContext({ baseURL })))
        const pages = [page, ...(await Promise.all(contexts.map((context) => context.newPage())))]
        const players = await Promise.all(
          pages.map((page, i) =>
            peer(
              page,
              ['Host', 'A', 'B'][i],
              nets[i],
              i ? h : a,
              undefined,
              undefined,
              service,
              undefined,
              undefined,
              [i === 2 ? a : b],
            ),
          ),
        )
        const [host, left, right] = players
        await host.evaluate(({ room }) => room.create('test', 3, 'room'))
        await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
        const code = await host.evaluate(({ room }) => room.state.code)
        for (const guest of [left, right]) {
          await guest.evaluate((p, code) => p.joinLink(code, 'room'), code)
          await expect
            .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 15000 })
            .toBe('connected')
        }
        const [hostId, leftId, rightId] = await Promise.all(
          players.map((p) => p.evaluate(({ room }) => room.state.me)),
        )
        const relay = {
          state: 'succeeded',
          local: { candidateType: 'relay', relayProtocol: turnTransport },
          remote: { candidateType: 'relay' },
        }
        const direct = {
          state: 'succeeded',
          remote: { candidateType: expect.stringMatching(/^(srflx|prflx)$/) },
        }
        const selected = (p: Player, id: string) => p.evaluate((p, id) => p.selected(id), id)
        const mesh = () => Promise.all([selected(left, rightId), selected(right, leftId)])
        const hostLegs = () => Promise.all([selected(left, hostId), selected(right, hostId)])
        await expect.poll(hostLegs).toMatchObject([helper ? direct : relay, direct])
        if (helper) {
          await expect
            .poll(() => left.evaluate(({ room }, id) => room['relay'].using(id), rightId), { timeout: 18000 })
            .toBe(true)
        } else {
          const expected = fallback ? relay : direct
          await expect.poll(mesh, { timeout: 32000 }).toMatchObject([expected, expected])
        }
        for (const p of players) await p.evaluate(({ room }) => room.flags({ game: true, muted: false }))
        for (const p of players)
          await expect
            .poll(() => p.evaluate(({ room }) => room.state.members.filter((m) => m.game).length))
            .toBe(3)
        await playThree(players, 1)
        if (fallback) {
          a.blockedUntil = 0
          a.blockFrom = Infinity
          for (const p of [left, right])
            await p.evaluate(() => {
              window.dispatchEvent(new Event('online'))
            })
          await expect.poll(mesh, { timeout: 18000 }).toMatchObject([direct, direct])
          await expect.poll(hostLegs).toMatchObject([relay, direct])
          await playThree(players, 2)
        }
        // One grant per endpoint, approved over the host's existing signal.
        // Neither guest may borrow the admission grant or the other's grant.
        const n = Number(fallback)
        expect(await Promise.all(players.map((p) => p.evaluate((p) => p.meshTurn)))).toEqual([
          { requests: 0, approvals: 2 * n, grants: 0 },
          { requests: n, approvals: 0, grants: n },
          { requests: n, approvals: 0, grants: n },
        ])
        expect(await Promise.all(players.map((p) => p.evaluate((p) => p.relayRequests())))).toEqual(
          helper ? [0, 0, 0] : [1, 1, 0],
        )
        for (const p of players) expect(await p.evaluate((p) => p.violations)).toEqual([])
        if (fallback) {
          // Reopen B while A still needs TURN to reach the host. Both
          // surviving rosters must forget the old ID and reuse its address.
          const old = await right.evaluate(({ room }) => room.state.members.map(({ ip }) => ip))
          const tab = await pages[2].context().newPage()
          await pages[2].close()
          const back = await peer(tab, 'B', b, h, undefined, undefined, service, undefined, undefined, [a])
          await back.evaluate((p, code) => p.joinLink(code, 'room'), code)
          await expect.poll(() => back.evaluate(({ room }) => room.state.phase)).toBe('connected')
          const newId = await back.evaluate(({ room }) => room.state.me)
          expect(newId).not.toBe(rightId)
          const reunited = [host, left, back]
          for (const p of reunited)
            await expect
              .poll(() => p.evaluate(({ room }) => room.state.members.map(({ id, ip }) => [id, ip])))
              .toEqual([
                [hostId, old[0]],
                [leftId, old[1]],
                [newId, old[2]],
              ])
          await back.evaluate(({ room }) => room.flags({ game: true, muted: false }))
          for (const p of reunited)
            await expect
              .poll(() => p.evaluate(({ room }) => room.state.members.filter((m) => m.game).length))
              .toBe(3)
          await playThree(reunited, 3)
        }
      } finally {
        await Promise.all(browsers.map((b) => b.close()))
        for (const n of nets) n.close()
      }
    })
  })
}
