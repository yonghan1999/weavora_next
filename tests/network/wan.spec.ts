import { gameHeader } from '../../src/game/gameDelivery'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium, expect } from '@playwright/test'
import { test } from '../fixtures/signald'
import { datagram, gateway, peer, route, type NAT } from '../fixtures/wanFixture'

test('blocked WAN reports both timeouts without exposing addresses and permits a fresh invite', async ({
  page,
  launchOptions,
  baseURL,
}) => {
  const second = await chromium.launch(launchOptions)
  const a = await gateway('8.8.8.8')
  const b = await gateway('1.1.1.1')
  // STUN still works, but neither gateway forwards checks to its internal socket.
  route(a, b, true)
  route(b, a, true)
  try {
    const other = await second.newPage({ baseURL })
    // Only advance the application deadlines on these two pages. Chromium
    // gathers candidates and sends checks over actual loopback UDP sockets.
    await Promise.all([page.clock.install(), other.clock.install()])
    const host = await peer(page, 'Host', a, b)
    const guest = await peer(other, 'Guest', b, a)
    const invite = await host.evaluate(async (p) => {
      p.room.create('WAN', 2)
      return p.signed(await p.room.offer())
    })
    const answer = await guest.evaluate(async (p, invite) => {
      await p.join(invite)
      return p.signed(p.room.state.answer)
    }, invite)
    await host.evaluate((p, answer) => p.accept(answer), answer)
    await expect.poll(() => Math.min(a.blocked, b.blocked)).toBeGreaterThan(0)
    const candidates = '连接没有完成。'
    await page.clock.fastForward(25_100)
    expect(await host.evaluate((p) => p.room.state)).toMatchObject({
      phase: 'connected',
      invite: '',
      issue: { title: '没能和队友连上', candidates, advice: expect.stringContaining('由我发起连接') },
    })
    expect(await host.evaluate((p) => p.room.state.members.length)).toBe(1)
    expect(await host.evaluate((p) => p.connectionState())).toBe('closed')
    expect(await guest.evaluate((p) => p.room.state.phase)).toBe('waiting')
    await other.clock.fastForward(90_100)
    expect(await guest.evaluate((p) => p.room.state)).toMatchObject({
      phase: 'closed',
      answer: '',
      issue: { title: '等房主连接超时了', candidates },
    })
    expect(await guest.evaluate((p) => p.connectionState())).toBe('closed')

    // Allow the test STUN mapping to bind to a fresh host socket.
    a.mappings[0].internal = 0
    const replacement = await host.evaluate(async (p) => p.signed(await p.room.offer()))
    expect(replacement).not.toBe(invite)
    expect(await host.evaluate((p) => p.room.state.issue)).toBeUndefined()
    await Promise.all([host.evaluate((p) => p.close()), guest.evaluate((p) => p.close())])
  } finally {
    await second.close()
    a.close()
    b.close()
  }
})

const scenarios = {
  immediate: 'through two loopback NAT mappings',
  delayed: 'after a delayed manual answer',
  peerReflexive: 'with a peer-reflexive host and an inbound guest mapping',
  dualGuest: 'with an IPv4 host and late IPv4 mapping on a dual-stack guest',
  dualHost: 'with an IPv4 guest and late IPv4 mapping on a dual-stack host',
  guestOffer: 'with a dual-stack guest offer and delayed confirmation from the IPv4 host',
  prefer6: 'over IPv6 with dual-stack peers and a delayed IPv6 STUN response',
  only6: 'over IPv6 with an IPv6-only host and a dual-stack guest',
  guest6: 'over IPv6 when a dual-stack guest initiates',
  slow6: 'over slow IPv6 when IPv4 is blocked',
  late6: 'over IPv6 despite copying the answer after the fallback interval',
  fallback4: 'over IPv4 after both IPv6 routes drop connectivity checks',
  primary6: 'over IPv6 on the primary socket when the host cannot gather its second mapping',
  primary4: 'over IPv4 after IPv6 is blocked and the guest cannot gather its second mapping',
}
for (const [scenario, description] of Object.entries(scenarios)) {
  const bothMapped = scenario !== 'peerReflexive'
  const prefer6 = ['prefer6', 'late6', 'slow6', 'guest6', 'only6', 'primary6'].includes(scenario)
  const guestFirst = scenario === 'guestOffer' || scenario === 'guest6'
  const sharedIPv6 = prefer6 || scenario === 'fallback4' || scenario === 'primary4'
  const hostFault = scenario === 'primary6' ? 'secondary' : undefined
  const guestFault = scenario === 'primary4' ? 'secondary' : undefined
  test(
    'signed WAN invitation, two-way chat, Opus and game packets ' + description,
    async ({ page, launchOptions, baseURL }) => {
      const second = await chromium.launch(launchOptions)
      const a = await gateway(bothMapped && scenario !== 'only6' ? '8.8.8.8' : '', {
        delayFirst: scenario === 'dualHost',
        allowInbound: scenario === 'late6',
      })
      const b = await gateway('1.1.1.1', {
        allowInbound: !bothMapped,
        delayFirst: scenario === 'dualGuest' || scenario === 'guestOffer',
      })
      const a6 =
        sharedIPv6 || a.endpoint.delayFirst
          ? await gateway('2400:3200::1', { delayFirst: scenario === 'prefer6' })
          : undefined
      const b6 = sharedIPv6 || b.endpoint.delayFirst ? await gateway('2400:3200::2') : undefined
      route(a, b, scenario === 'slow6')
      route(b, a, scenario === 'slow6')
      if (a6 && b6) {
        route(a6, b6, !prefer6)
        route(b6, a6, !prefer6)
      }
      const hostRoute = prefer6 ? a6! : a
      const guestRoute = prefer6 ? b6! : b
      try {
        const host = await peer(page, 'Host', a, b, a6, b6, undefined, hostFault)
        const guest = await peer(
          await second.newPage({ baseURL }),
          'Guest',
          b,
          a,
          b6,
          a6,
          undefined,
          guestFault,
        )
        const invite = await host.evaluate(async (p, independent) => {
          p.room.create('WAN', 2, 'access')
          return p.signed(await p.room.offer(), independent)
        }, !hostFault)
        const hostId = await host.evaluate((p) => p.room.state.me)
        expect(await host.evaluate((p) => p.room.state.inviteStatus)).toBe(bothMapped ? 'public' : 'off')
        expect(await host.evaluate((p) => p.room.state.inviteFamilies)).toEqual([
          ...(a.endpoint.alias ? ['IPv4'] : []),
          ...(a6 ? ['IPv6'] : []),
        ])
        if (guestFirst) {
          const request = await guest.evaluate(async (p, invite) => {
            await p.join(invite, 'access', true)
            return p.signed(p.room.state.guestRequest!)
          }, invite)
          // The host replaces its original offer socket when answering the guest.
          for (const m of [...a.mappings, ...(a6?.mappings ?? [])]) m.internal = 0
          const response = await host.evaluate(async (p, request) => {
            await p.accept(request)
            return p.signed(p.room.state.hostResponse!)
          }, request)
          // Reversing negotiation should reverse who sends the first check.
          await expect.poll(() => guestRoute.blocked).toBeGreaterThan(0)
          expect(guestRoute.opened).toBe(false)
          // The host now has to survive a manual copy delay as the ICE answerer.
          if (!sharedIPv6) await wait(17_000)
          expect(await host.evaluate((p, code) => p.room.state.hostResponse === code, response)).toBe(true)
          await guest.evaluate(
            async (p, { invite, response }) => {
              const original = await p.verify(invite)
              const reply = await p.verify(response)
              if (reply.key !== original.key || reply.from !== original.from || reply.room !== original.room)
                throw Error('The response must come from the original host and room')
              await p.accept(response)
            },
            { invite, response },
          )
        } else {
          const answer = await guest.evaluate(
            async (p, { invite, independent }) => {
              await p.join(invite, 'access')
              return p.signed(p.room.state.answer, independent)
            },
            { invite, independent: !hostFault && !guestFault },
          )
          expect(await guest.evaluate((p) => p.room.state.answerStatus)).toBe('public')
          expect(await guest.evaluate((p) => p.room.state.hostHasPublicCandidate)).toBe(bothMapped)
          if (bothMapped) await expect.poll(() => (sharedIPv6 ? a6! : a).blocked).toBeGreaterThan(0)
          else expect(a.mappings[0].internal).toBe(0)
          if (scenario === 'late6') {
            // The answerer may already have tried IPv4. Until both sides open
            // the same path it must not displace an available IPv6 connection.
            await wait(17_000)
            expect(b.opened).toBe(true)
            expect(a.opened).toBe(false)
            expect(a6!.opened).toBe(false)
          }
          if (scenario === 'delayed') {
            // A real copy/paste delay outlasts Chromium's initial ~15 s of ICE checks.
            // Page timers cannot fast-forward the browser's native UDP stack.
            await wait(17_000)
            expect(await guest.evaluate((p) => p.room.state.phase)).toBe('waiting')
            expect(await guest.evaluate((p, original) => p.room.state.answer === original, answer)).toBe(true)
            expect(a.opened).toBe(false)
          }
          if (scenario === 'slow6') {
            // Both IPv6 gateways start forwarding after IPv4 has been tried.
            a6!.blockedUntil = b6!.blockedUntil = performance.now() + 3400
          }
          await host.evaluate((p, answer) => p.accept(answer), answer)
        }
        for (const [peer, local, remote] of [
          [host, hostRoute, guestRoute],
          [guest, guestRoute, hostRoute],
        ] as const) {
          await expect
            .poll(
              () => peer.evaluate((p) => p.room.state.members.filter((m) => m.status === 'connected').length),
              { timeout: 10000 },
            )
            .toBe(2)
          expect(await peer.evaluate((p) => p.room.state.host)).toBe(hostId)
          // Chromium may redact the address of an unsignaled peer-reflexive
          // candidate. The translated port still identifies our exact socket.
          const expected = (nat: NAT) => ({
            candidateType: nat.endpoint.alias ? 'srflx' : 'prflx',
            address: nat.endpoint.alias
              ? nat.endpoint.loopback
              : expect.stringMatching(/^(?:127\.0\.0\.1)?$/),
            port: nat.mappings.find((m) => m.records > 0)?.external.address().port,
          })
          // A selected pair can still be finishing its last connectivity check.
          await expect
            .poll(() => peer.evaluate((p) => p.selected()))
            .toEqual({
              state: 'succeeded',
              local: expected(local),
              remote: expected(remote),
            })
          if (prefer6 && scenario !== 'only6' && !hostFault)
            expect(await peer.evaluate((p) => p.signedIPv6Port())).toBe(expected(local).port)
          expect(await peer.evaluate((p) => p.openTransports())).toBe(1)
        }
        if (guestFirst) {
          expect(await host.evaluate((p) => p.room.state.hostResponse)).toBeFalsy()
          expect(await guest.evaluate((p) => p.room.state.guestRequest)).toBeFalsy()
        }
        if (sharedIPv6) {
          expect(a6!.firstCheck).toBeGreaterThan(0)
          expect(b6!.firstCheck).toBeGreaterThan(0)
          if (scenario === 'slow6') expect(a.firstCheck).toBeGreaterThan(0)
          if (scenario === 'primary6') expect(a.firstCheck + b.firstCheck).toBe(0)
          if (prefer6) expect(a.records + b.records).toBe(0)
          else {
            expect(a6!.records + b6!.records).toBe(0)
            expect(a.firstCheck - a6!.firstCheck).toBeGreaterThan(500)
          }
        }
        const before = [hostRoute.records, guestRoute.records]
        await host.evaluate((p) => p.room.send('准备出发'))
        await guest.evaluate((p) => p.room.send('收到'))
        await expect
          .poll(() =>
            guest.evaluate((p) =>
              p.room.state.messages.some((m) => m.name === 'Host' && m.text === '准备出发'),
            ),
          )
          .toBe(true)
        await expect
          .poll(() =>
            host.evaluate((p) => p.room.state.messages.some((m) => m.name === 'Guest' && m.text === '收到')),
          )
          .toBe(true)
        expect(hostRoute.records).toBeGreaterThan(before[0])
        expect(guestRoute.records).toBeGreaterThan(before[1])
        const peers = [host, guest]
        const [owner, member] = await Promise.all(
          peers.map((peer) =>
            peer.evaluate(({ room }) => {
              room.flags({ game: true, muted: false })
              return room.state.members.find((m) => m.id === room.state.me)!
            }),
          ),
        )
        await expect
          .poll(() =>
            Promise.all(
              peers.map((peer) => peer.evaluate(({ room }) => room.state.members.every((m) => m.game))),
            ),
          )
          .toEqual([true, true])
        // Check the selected transport, including a secondary IPv4 fallback.
        // Share in one direction and send a file back before testing game UDP.
        if (['dualGuest', 'prefer6', 'fallback4'].includes(scenario)) {
          await host.evaluate(({ room }, id) => room.screens.start([id]), member.id)
          await expect
            .poll(() => guest.evaluate(({ room }) => room.state.screen?.available))
            .toEqual([owner.id])
          const video = await guest.evaluateHandle(({ room }, id) => {
            room.screens.watch(id)
            const video = document.createElementNS('http://www.w3.org/1999/xhtml', 'video')
            if (!(video instanceof HTMLVideoElement)) throw Error('Expected a video element')
            video.muted = true
            video.autoplay = true
            video.srcObject = new MediaStream([room.state.screen!.watching!.track])
            room.files.send(id, new File(['save'.repeat(8193)], 'save.bin'))
            return video
          }, owner.id)
          await expect
            .poll(() => host.evaluate(({ room }) => room.state.transfers?.[0]?.status))
            .toBe('pending')
          await host.evaluate(({ room }) => {
            Reflect.deleteProperty(window, 'showSaveFilePicker')
            return room.files.accept(room.state.transfers![0].id)
          })
          await expect
            .poll(() =>
              host.evaluate(async ({ room }) => {
                const blob = room.state.transfers?.[0]?.blob
                return (await blob?.text()) === 'save'.repeat(8193)
              }),
            )
            .toBe(true)
          await expect.poll(() => video.evaluate((v) => v.videoWidth), { timeout: 10000 }).toBeGreaterThan(0)
          await expect
            .poll(() => guest.evaluate(({ room }) => room.state.transfers?.[0]?.status))
            .toBe('complete')
        }
        for (const [sender, receiver, from, to] of [
          [host, guest, owner, member],
          [guest, host, member, owner],
        ] as const) {
          const bytes = datagram(from.ip, to.ip)
          await sender.evaluate(({ room }, packet) => room.game(packet.id, new Uint8Array(packet.bytes)), {
            id: to.id,
            bytes,
          })
          await expect.poll(() => receiver.evaluate((p) => p.packets)).toEqual([{ id: from.id, bytes }])
          // RTC counts the envelope, receipts and validation traffic too.
          await expect
            .poll(() => receiver.evaluate(async (p) => (await p.received()).receivedBytes))
            .toBeGreaterThanOrEqual(bytes.length + gameHeader)
          await expect
            .poll(() => receiver.evaluate((p) => p.received()), { timeout: 10000 })
            .toEqual({
              speaker: from.id,
              path: 'nat',
              family: prefer6 ? 'IPv6' : 'IPv4',
              opus: true,
              remoteTone: true,
              receivedBytes: expect.any(Number),
            })
        }
        for (const peer of peers) expect(await peer.evaluate((p) => p.violations)).toEqual([])
        await Promise.all([host.evaluate((p) => p.close()), guest.evaluate((p) => p.close())])
      } finally {
        await second.close()
        a.close()
        b.close()
        a6?.close()
        b6?.close()
      }
    },
  )
}

for (const scenario of [
  'dual guest',
  'dual host',
  'refresh',
  'blocked',
  'cancel',
  'revoke',
  'password',
  'deadline',
  'WSS interruption',
  'missing reverse answers',
  'initial answer failure',
  'round 2 gathering failure',
  'slow reverse interface',
  'late original path',
  'lost first answer',
]) {
  test('automatic WAN signaling with ' + scenario, async ({ page, launchOptions, baseURL, signald }) => {
    test.setTimeout(65_000)
    const signal = signald.url
    const second = await chromium.launch(launchOptions)
    const a = await gateway('8.8.8.8', { slots: 4 })
    const b = await gateway('1.1.1.1', { slots: 4 })
    const a6 = scenario === 'dual host' ? await gateway('2400:3200::1', { slots: 4 }) : undefined
    const b6 = scenario === 'dual guest' ? await gateway('2400:3200::2', { slots: 4 }) : undefined
    const blocked =
      scenario === 'blocked' || scenario === 'missing reverse answers' ? 3 : scenario === 'refresh' ? 2 : 1
    // Keep exactly the same IPv4 entry rules in both directions. An unused
    // IPv4 mapping on a dedicated IPv6 socket must not shift this boundary.
    a.blockMappings = b.blockMappings = blocked
    if (scenario === 'late original path') a.blockFrom = b.blockFrom = 1
    route(a, b)
    route(b, a)
    try {
      const other = await second.newPage({ baseURL })
      await other.clock.install()
      const host = await peer(page, 'Host', a, b, a6, b6, signal, scenario)
      const guest = await peer(other, 'Guest', b, a, b6, a6, signal)
      await host.evaluate(({ room }) => room.create('WAN', 2, 'access'))
      await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
      const code = await host.evaluate(({ room }) => room.state.code)
      await guest.evaluate(
        (p, { code, scenario }) =>
          p.joinLink(
            code,
            scenario === 'password' ? 'wrong' : 'access',
            scenario === 'missing reverse answers',
          ),
        { code, scenario },
      )
      if (scenario === 'initial answer failure' || scenario === 'round 2 gathering failure') {
        if (scenario === 'round 2 gathering failure') {
          await expect.poll(() => Math.min(a.blocked, b.blocked)).toBeGreaterThan(0)
          await other.clock.fastForward(12_100)
        }
        // The host explicitly requests the next signed attempt. No extra
        // time acceleration should be needed to get through a failed answer.
        await expect
          .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 10000 })
          .toBe('connected')
        const rounds = scenario === 'initial answer failure' ? [1, 2] : [1, 2, 3]
        expect(await host.evaluate((p) => p.rounds.map((r) => r.round))).toEqual(rounds)
        expect(await guest.evaluate((p) => p.rounds.map((r) => r.round))).toEqual([1, rounds.at(-1)])
        for (const p of [host, guest]) {
          expect(await p.evaluate((p) => p.sessions())).toBe(1)
          expect(await p.evaluate((p) => p.openTransports())).toBe(1)
          expect(await p.evaluate((p) => p.violations)).toEqual([])
        }
        return
      }
      // With a missing first answer the host can't start checks yet.
      await expect
        .poll(() => (scenario === 'lost first answer' ? a.blocked : Math.min(a.blocked, b.blocked)))
        .toBeGreaterThan(0)
      if (scenario === 'cancel' || scenario === 'revoke' || scenario === 'deadline') {
        if (scenario === 'cancel') await guest.evaluate(({ room }) => room.leave())
        else if (scenario === 'revoke') await host.evaluate(({ room }) => room.revoke())
        else await other.clock.fastForward(60_100)
        await expect.poll(() => guest.evaluate(({ room }) => room.state.phase)).toBe('closed')
        await other.clock.fastForward(65_000)
        expect(await guest.evaluate((p) => p.rounds.length)).toBe(1)
        expect(await host.evaluate((p) => p.room.state.members.length)).toBe(1)
        await expect.poll(() => host.evaluate((p) => p.openTransports())).toBe(0)
        return
      }
      if (scenario === 'WSS interruption') {
        await guest.evaluate((p) => p.disconnect())
        await expect
          .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 10000 })
          .toBe('connected')
        expect(await guest.evaluate((p) => p.sessions())).toBe(2)
        expect(await host.evaluate((p) => p.room.state.members.length)).toBe(2)
        for (const p of [host, guest]) expect(await p.evaluate((p) => p.openTransports())).toBe(1)
        return
      }
      if (scenario === 'missing reverse answers') {
        for (let i = 1; i <= 3; i++) {
          await expect.poll(() => guest.evaluate((p) => p.rounds.length)).toBe(i)
          await other.clock.fastForward(i === 1 ? 12_100 : 20_100)
        }
        await expect.poll(() => guest.evaluate((p) => p.room.state.phase)).toBe('closed')
        expect(await guest.evaluate((p) => p.room.state.issue?.title)).toBe('没收到房主的回复')
        return
      }
      for (let i = 0; i < blocked; i++) {
        await expect
          .poll(() => (scenario === 'lost first answer' || a.mappings[i].opened) && b.mappings[i].opened)
          .toBe(true)
        await other.clock.fastForward(scenario === 'late original path' ? 4600 : 12_100)
        if (scenario === 'late original path') {
          await expect.poll(() => a.mappings[1].opened && b.mappings[1].opened).toBe(true)
          // Only the first pair can succeed. A sequential teardown would
          // strand the room on a blocked second pair and time out.
          a.blockMappings = b.blockMappings = 0
        }
      }
      const connected = !['blocked', 'password'].includes(scenario)
      await expect
        .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 10000 })
        .toBe(connected ? 'connected' : 'closed')
      const owner = await host.evaluate((p) => p.room.state.me)
      if (connected) {
        await guest.evaluate((p) => p.room.send('joined'))
        await expect.poll(() => host.evaluate((p) => p.room.state.messages.at(-1)?.text)).toBe('joined')
        expect(await guest.evaluate((p) => p.room.state.host)).toBe(owner)
        expect(await host.evaluate((p) => p.room.state.members.length)).toBe(2)
        expect(a6?.records || b6?.records || 0).toBe(0)
        expect(Math.min(a.records, b.records)).toBeGreaterThan(0)
        if (a6 || b6) {
          for (const net of [a, b]) expect(net.mappings[1].records).toBeGreaterThan(0)
        }
      } else {
        const state = await guest.evaluate((p) => p.room.state)
        if (scenario === 'blocked') {
          expect(state.issue).toMatchObject({
            title: '没能和队友连上',
            candidates: '连接没有完成。',
          })
          expect(JSON.stringify(state.issue)).not.toMatch(/8\.8\.8\.8|1\.1\.1\.1|应答|确认码/)
        } else expect(state.error).toContain('密码')
        expect(await host.evaluate((p) => p.room.state.members.length)).toBe(1)
      }
      for (const p of [host, guest]) {
        const rounds = await p.evaluate((p) => p.rounds)
        const count = Math.min(3, blocked + 1)
        expect(rounds.length).toBe(count)
        expect(new Set(rounds.map((r) => r.ice)).size).toBe(count)
        expect(new Set(rounds.map((r) => r.key)).size).toBe(1)
        expect(new Set(rounds.map((r) => r.call)).size).toBe(count)
        for (const [i, r] of rounds.entries()) {
          expect(r.round).toBe(i + 1)
          expect(r.previous).toBe(rounds[i - 1]?.call)
          expect(r.type).toBe((p === guest) === (i === 0) ? 'offer' : 'answer')
        }
        expect(await p.evaluate((p) => p.violations)).toEqual([])
        expect(await p.evaluate((p) => p.sessions())).toBe(1)
        await expect.poll(() => p.evaluate((p) => p.openTransports())).toBe(connected ? 1 : 0)
      }
      await Promise.all([host.evaluate((p) => p.close()), guest.evaluate((p) => p.close())])
    } finally {
      await second.close()
      a.close()
      b.close()
      a6?.close()
      b6?.close()
    }
  })
}

// Keep network identities fixed; change only room ownership. B can receive
// IPv4 on exactly one mapping. The v6 helper must not spend that mapping.
for (const mapping of [2, 3]) {
  test(`fixed endpoints ABBA, only B mapping ${mapping} accepts IPv4`, async ({
    page,
    baseURL,
    launchOptions,
    signald,
  }, testInfo) => {
    test.setTimeout(75_000)
    const browser = await chromium.launch(launchOptions)
    const results: { host: string; connected: boolean; game: boolean; ms: number }[] = []
    try {
      for (const owner of 'ABBA') {
        const a = await gateway('8.8.8.8', { slots: 8 }),
          b = await gateway('1.1.1.1', { slots: 8 }),
          v6 = await gateway('2400:3200::1', { slots: 8 })
        b.blockMappings = mapping - 1
        b.blockFrom = mapping
        route(a, b)
        route(b, a)
        const other = await browser.newPage({ baseURL })
        const sample = { host: owner, connected: false, game: false, ms: 0 }
        results.push(sample)
        try {
          const left = await peer(page, owner === 'A' ? 'Host' : 'Guest', a, b, undefined, v6, signald.url)
          const right = await peer(other, owner === 'B' ? 'Host' : 'Guest', b, a, v6, undefined, signald.url)
          const [host, guest] = owner === 'A' ? [left, right] : [right, left]
          await host.evaluate((p) => p.room.create('ABBA', 2))
          await expect.poll(() => host.evaluate((p) => !!p.room.state.code)).toBe(true)
          const code = await host.evaluate((p) => p.room.state.code)
          const start = performance.now()
          await guest.evaluate((p, code) => p.joinLink(code, ''), code)
          await expect
            .poll(() => guest.evaluate((p) => p.room.state.phase), { timeout: 10500, intervals: [50, 100] })
            .toBe('connected')
          sample.ms = Math.round(performance.now() - start)
          sample.connected = true
          for (const end of [left, right]) await end.evaluate((p) => p.room.flags({ game: true }))
          for (const end of [left, right]) {
            await expect.poll(() => end.evaluate((p) => p.room.state.members.every((m) => m.game))).toBe(true)
            await end.evaluate((p) =>
              p.room.game(
                p.room.state.members.find((m) => m.id !== p.room.state.me)!.id,
                new Uint8Array(1500).fill(17),
              ),
            )
          }
          for (const end of [left, right]) {
            await expect.poll(() => end.evaluate((p) => p.packets[0]?.bytes.length)).toBe(1500)
            await expect.poll(() => end.evaluate((p) => p.openTransports())).toBe(1)
            expect(await end.evaluate((p) => p.violations)).toEqual([])
          }
          sample.game = true
          await Promise.all([left.evaluate((p) => p.close()), right.evaluate((p) => p.close())])
        } finally {
          await other.close()
          a.close()
          b.close()
          v6.close()
        }
      }
    } finally {
      await browser.close()
      await testInfo.attach('ABBA', {
        body: JSON.stringify({ mapping, planned: 4, results }),
        contentType: 'application/json',
      })
    }
  })
}
