import { createHmac } from 'node:crypto'
import { expect } from '@playwright/test'
import { test } from '../fixtures/signald'
import { testTurnUrl } from '../fixtures/turnConfig'
import { candidateSummary, internetSDP } from '../../src/network/stun'

test('relay routes isolate signed public relay candidates from direct addresses and TURN credentials', async ({
  page,
}) => {
  const line = (address: string, kind: string) =>
    'a=candidate:1 1 udp 123 ' + address + ' 3456 typ ' + kind + ' raddr 192.168.0.1 rport 9876'
  const sdp = [line('8.8.8.8', 'host'), line('9.9.9.9', 'relay'), line('10.1.2.3', 'relay')].join('\r\n')
  expect(internetSDP(sdp)).toBe('a=candidate:1 1 udp 123 8.8.8.8 3456 typ host')
  expect(internetSDP(sdp, undefined, true)).toBe('a=candidate:1 1 udp 123 9.9.9.9 3456 typ relay')
  expect(candidateSummary(internetSDP(sdp, undefined, true))).toEqual({ families: [], multiplePorts: false })
  await page.goto('/mark.svg')
  const list = await page.evaluate(async () => {
    const rtcTurnUrl = '/src/rtc/rtcTurn.ts'
    const { relayServers }: typeof import('../../src/rtc/rtcTurn') = await import(rtcTurnUrl)
    const config = {
      urls: [
        'stun:x',
        'turn:user:password@invalid',
        'https://example.test',
        'turns:relay.example:5349?transport=tcp',
        'turn:relay.example:3478?transport=udp',
      ],
      credential: 'sample',
      username: 'local',
    }
    return (await relayServers(async () => [config, { urls: 'turn:ignored' }])).map((s) => s.urls)
  })
  expect(list).toEqual([['turns:relay.example:5349?transport=tcp', 'turn:relay.example:3478?transport=udp']])
})

for (const early of [false, true])
  test(
    early
      ? 'signed second exchange prepares each credential once in parallel, then upgrades'
      : 'only the fallback round asks for TURN, then a network change upgrades in place',
    async ({ page, signald }) => {
      const port = Number(process.env.WEAVORA_TEST_TURN_PORT || 0)
      const secret = process.env.WEAVORA_TEST_TURN_SECRET
      const username = secret ? Math.floor(Date.now() / 1000 + 600) + ':local-turn' : 'local-turn'
      const credential = secret
        ? createHmac('sha1', secret).update(username).digest('base64')
        : process.env.WEAVORA_TEST_TURN_PASSWORD || 'local-only'
      await page.goto('/mark.svg')
      const s = await page.evaluateHandle(
        async ({ signal, port, username, credential, turnUrl, early }) => {
          const rtcUrl = '/src/rtc/rtc.ts'
          const { Room }: typeof import('../../src/rtc/rtc') = await import(rtcUrl)
          const endpoint = 'wss://join.example/ws'
          window.WebSocket = class extends WebSocket {
            constructor(url: string | URL) {
              if (String(url) !== endpoint) throw Error()
              super(signal)
            }
          }
          const ctx = new AudioContext()
          const track = ctx.createMediaStreamDestination().stream.getAudioTracks()[0]
          const violations: string[] = []
          let direct = false
          const negotiated = new Set<RTCPeerConnection>()
          const sockets: RTCPeerConnection[] = []
          const nativeCandidates = new Map<string, string>()
          // In CI, model a relayed candidate by routing to a real local socket.
          // A developer can instead opt into a local authenticated coturn instance.
          // Neither branch permits an actual ICE check to the synthetic public IP.
          window.RTCPeerConnection = class extends RTCPeerConnection {
            relay: boolean
            constructor(c: RTCConfiguration = {}) {
              const relay = c.iceTransportPolicy === 'relay'
              if (relay !== !!c.iceServers?.length || (relay && c.iceServers?.[0].credential !== credential))
                violations.push('unexpected ICE configuration')
              super(relay && !port ? { ...c, iceServers: [], iceTransportPolicy: 'all' } : c)
              this.relay = relay
              sockets.push(this)
            }
            get localDescription(): RTCSessionDescription | null {
              const orig = super.localDescription
              if (!orig) return null
              const sdp = orig.sdp
                .split('\r\n')
                // First exchange has no candidates, then only private ones.
                .filter((line) => sockets.indexOf(this) >= 2 || !line.startsWith('a=candidate:'))
                .map((line) => {
                  if (!line.startsWith('a=candidate:')) return line
                  const fields = line.split(' ')
                  if (
                    fields[2].toLowerCase() !== 'udp' ||
                    fields[7] !== (this.relay && port ? 'relay' : 'host')
                  )
                    return line
                  fields[4] = this.relay || direct ? '8.8.8.8' : '192.168.0.1'
                  fields[7] = this.relay ? 'relay' : 'host'
                  const normalized = fields.join(' ').replace(/\s+(?:raddr|rport)\s+\S+/g, '')
                  nativeCandidates.set(normalized, line)
                  return normalized
                })
                .join('\r\n')
              return new RTCSessionDescription({ type: orig.type, sdp })
            }
            async setRemoteDescription(d: RTCSessionDescriptionInit) {
              const sdp = (d.sdp || '')
                .split('\r\n')
                .map((line) => {
                  if (!line.startsWith('a=candidate:')) return line
                  const candidate = nativeCandidates.get(line)
                  if (
                    !candidate ||
                    !line.includes(this.relay ? ' typ relay' : ' typ host') ||
                    /raddr|rport/.test(line)
                  ) {
                    violations.push('unexpected candidate')
                    throw Error()
                  }
                  return candidate
                })
                .join('\r\n')
              if (sdp.includes('8.8.8.8') || sdp.includes(credential)) {
                violations.push('unexpected destination or credential')
                throw Error()
              }
              await super.setRemoteDescription({ ...d, sdp })
              if (!this.relay) negotiated.add(this)
            }
          }
          const requests: string[] = []
          const games: number[] = []
          const [a, b] = ['a', 'b'].map(
            (name) =>
              new Room(
                { name, avatar: '' },
                {
                  server: name === 'a' ? endpoint : '',
                  lan: '',
                  stun: [],
                  track,
                  relayExperiment: early ? 'early' : undefined,
                  turn: async () => {
                    if (negotiated.size !== 4) violations.push('TURN before two bilateral direct exchanges')
                    requests.push(name)
                    if (early && name === 'b') {
                      const until = performance.now() + 600
                      while (!requests.includes('a') && performance.now() < until)
                        await new Promise((r) => setTimeout(r, 15))
                      if (!requests.includes('a')) violations.push('no parallel preparation')
                    }
                    return [
                      {
                        urls: turnUrl,
                        username,
                        credential,
                      },
                    ]
                  },
                },
                () => {},
                () => {},
                (_, packet) => games.push(packet.length),
              ),
          )
          const state = () => ({
            requests,
            games,
            violations,
            members: [a, b].map((p) => p.state.members.length),
            phase: b.state.phase,
            role: b.state.host === a.state.me,
            active: sockets.filter((s) => s.connectionState !== 'closed').length,
            turn: [a, b].map((p) => [...p['links'].values()].some((l) => l.turn && l.active)),
          })
          a.create('turn test', 4, 'open')
          return {
            a,
            b,
            state,
            connect: () => b.join(endpoint + '#' + a.state.code, 'open'),
            enableDirect() {
              direct = true
              window.dispatchEvent(new Event('online'))
            },
            async close() {
              await Promise.all([a.leave(true), b.leave(true)])
              await ctx.close()
            },
          }
        },
        { signal: signald.url, early, port, username, credential, turnUrl: testTurnUrl(port || 3478) },
      )
      try {
        const status = () => s.evaluate((s) => s.state())
        await expect.poll(() => s.evaluate((s) => !!s.a.state.code)).toBe(true)
        await s.evaluate((s) => s.connect())
        // Check ordering at credential request time. A polling interval can
        // span both signed no-discovery exchanges on a fast machine.
        await expect.poll(status, { timeout: 15000 }).toMatchObject({
          phase: 'connected',
          members: [2, 2],
          role: true,
          requests: ['b', 'a'],
          violations: [],
          active: 2,
          turn: [true, true],
        })
        await s.evaluate((s) => s.b.send('relayed'))
        await expect.poll(() => s.evaluate((s) => s.a.state.messages.at(-1)?.text)).toBe('relayed')
        await s.evaluate(({ a, b }) => {
          a.flags({ game: true })
          b.flags({ game: true })
        })
        await expect
          .poll(() => s.evaluate(({ a, b }) => [a, b].every((r) => r.state.members.every((m) => m.game))))
          .toBe(true)
        await s.evaluate(({ a, b }) => b.game(a.state.me, new Uint8Array(180)))
        await expect.poll(status).toMatchObject({ games: [180] })
        await s.evaluate((s) => s.enableDirect())
        await expect.poll(status, { timeout: 12000 }).toMatchObject({
          phase: 'connected',
          members: [2, 2],
          role: true,
          requests: ['b', 'a'],
          violations: [],
          active: 2,
          turn: [false, false],
        })
        await s.evaluate(({ a, b }) => a.game(b.state.me, new Uint8Array(1200)))
        await expect.poll(status).toMatchObject({ games: [180, 1200] })
        await s.evaluate((s) => s.b.send('direct'))
        await expect.poll(() => s.evaluate((s) => s.a.state.messages.at(-1)?.text)).toBe('direct')
      } finally {
        await s.evaluate((s) => s.close())
      }
    },
  )

test('relay preparation intent is bound to a live call, room, recipient and both endpoints', async ({
  page,
}) => {
  await page.goto('/mark.svg')
  const result = await page.evaluate(async () => {
    const path = '/src/rtc/rtcIdentity.ts'
    const { turnIntent, verifyTurnIntent, deviceKey, nonce }: typeof import('../../src/rtc/rtcIdentity') =
      await import(path)
    const key = await deviceKey(),
      args = { call: nonce(), room: nonce(), from: nonce(), to: nonce(), expires: Date.now() + 30000 }
    const token = await turnIntent(args, key)
    const expired = { ...args, expires: Date.now() - 50 }
    return Promise.all([
      verifyTurnIntent(args, key, token),
      verifyTurnIntent({ ...args, room: nonce() }, key, token),
      verifyTurnIntent({ ...args, call: nonce() }, key, token),
      verifyTurnIntent({ ...args, to: nonce() }, key, token),
      verifyTurnIntent({ ...args, from: nonce() }, key, token),
      verifyTurnIntent(expired, key, await turnIntent(expired, key)),
      verifyTurnIntent(args, key, await turnIntent(args, key.split('').reverse().join(''))),
      verifyTurnIntent(args, key, 'prepare:' + nonce() + token.slice(30)),
    ])
  })
  expect(result).toEqual([true, false, false, false, false, false, false, false])
})
