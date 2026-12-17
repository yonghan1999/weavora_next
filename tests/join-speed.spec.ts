import { chromium, expect } from '@playwright/test'
import { test } from './clubServer'
import { testTurnUrl, turnTransport } from './turnConfig'
import { gateway, peer, route } from './wanFixture'

test.use({ guestTurn: true })

// Two real Chromium processes. The WS address and NAT addresses are aliases
// inside the signed exchange only. All network traffic stays on loopback.
for (const mode of ['direct', 'blocked direct routes', 'no discovery', 'first port blocked']) {
  const relay = mode === 'blocked direct routes' || mode === 'no discovery'
  const fault = mode === 'no discovery' ? mode : undefined
  for (const dualHosts of [false, true]) {
    if (dualHosts && (fault || mode === 'first port blocked')) continue
    const scenario = `${dualHosts ? 'dual-stack' : 'IPv4'} host, ${mode}`
    test(`IP WS join under two seconds, ${scenario}`, async ({ page, baseURL, launchOptions, club }) => {
      const port = Number(process.env.WEAVORA_TEST_TURN_PORT)
      test.skip(relay && (!port || !process.env.WEAVORA_TEST_TURN_SECRET), 'Requires isolated coturn')
      const service = {
        signal: club.signal,
        publicUrl: 'ws://9.9.9.9:18080/ws',
        turnUrl: testTurnUrl(port || 3478),
      }
      const second = await chromium.launch(launchOptions)
      const single = await gateway('8.8.8.8', { slots: 6 })
      const dual = await gateway('1.1.1.1', { slots: 6 })
      const v6 = await gateway('2400:3200::1', { slots: 6 })
      if (mode === 'first port blocked') single.blockMappings = dual.blockMappings = 1
      route(single, dual, relay)
      route(dual, single, relay)
      try {
        const other = await second.newPage({ baseURL })
        const [a, b] = await Promise.all([
          peer(page, dualHosts ? 'Guest' : 'Host', single, dual, undefined, v6, service, fault),
          peer(
            other,
            dualHosts ? 'Host' : 'Guest',
            dual,
            single,
            mode === 'first port blocked' ? undefined : v6,
            undefined,
            service,
            fault,
          ),
        ])
        const [host, guest] = dualHosts ? [b, a] : [a, b]
        await host.evaluate(({ room }) => room.create('Speed', 2))
        await expect.poll(() => host.evaluate(({ room }) => !!room.state.code)).toBe(true)
        const code = await host.evaluate(({ room }) => room.state.code)
        // Start before opening the guest WS. Include ICE, DTLS and welcome.
        // Do not charge browser startup, fixture setup or stats polling.
        const result = await guest.evaluate(async (p, code) => {
          const start = performance.now()
          await p.joinLink(code, '')
          while (p.room.state.phase === 'joining' && performance.now() - start < 30_000)
            await new Promise((resolve) => setTimeout(resolve, 5))
          return { phase: p.room.state.phase, ms: Math.ceil(performance.now() - start) }
        }, code)
        console.log(`IP WS ${scenario} · ${result.phase} · ${result.ms} ms`)
        expect(result.phase).toBe('connected')
        expect.soft(result.ms).toBeLessThanOrEqual(2000)
        expect(await guest.evaluate((p) => p.pooled())).toBe(fault ? 0 : 1)
        if (mode === 'first port blocked') {
          for (const net of [single, dual]) {
            expect(net.mappings.slice(0, 2).every((m) => m.opened)).toBe(true)
            expect(net.mappings[0].internal).not.toBe(net.mappings[1].internal)
            expect(net.mappings[1].records).toBeGreaterThan(0)
          }
        }
        for (const player of [host, guest]) {
          expect(await player.evaluate((p) => p.relayRequests())).toBe(relay ? 1 : 0)
          expect(await player.evaluate((p) => p.rounds.map((r) => r.turn))).toEqual(
            relay ? [false, false, true] : mode === 'first port blocked' ? [false, false] : [false],
          )
          expect(await player.evaluate((p) => p.room.state.members.length)).toBe(2)
          expect(await player.evaluate((p) => p.violations)).toEqual([])
          await expect.poll(() => player.evaluate((p) => p.openTransports())).toBe(1)
          await expect
            .poll(() =>
              player.evaluate(async (p) => {
                const pair = await p.selected()
                return (
                  pair && {
                    state: pair.state,
                    remote: pair.remote.candidateType,
                    local: pair.local.candidateType,
                    protocol: pair.local.relayProtocol,
                  }
                )
              }),
            )
            .toMatchObject({
              state: 'succeeded',
              remote: relay ? 'relay' : expect.stringMatching(/^(srflx|prflx)$/),
              ...(relay && { local: 'relay', protocol: turnTransport }),
            })
        }
        for (const [from, to] of [
          [host, guest],
          [guest, host],
        ]) {
          await from.evaluate(({ room }) => room.send('ready'))
          await expect
            .poll(() =>
              to.evaluate(({ room }) =>
                room.state.messages.some((m) => m.from !== room.state.me && m.text === 'ready'),
              ),
            )
            .toBe(true)
        }
      } finally {
        await second.close()
        single.close()
        dual.close()
        v6.close()
      }
    })
  }
}
