import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium, expect, type Page } from '@playwright/test'
import { test } from './signald'

async function socket(loopback: string) {
  const udp = createSocket(loopback === '::1' ? 'udp6' : 'udp4')
  udp.bind(0, loopback)
  await once(udp, 'listening')
  return udp
}

// One external loopback port per native RTC transport. A dual-stack peer
// uses two such gateways, with distinct addresses in the signed SDP only.
async function gateway(alias: string, { allowInbound = false, delayFirst = false, slots = 2 } = {}) {
  const ipv6 = alias.includes(':')
  const loopback = ipv6 ? '::1' : '127.0.0.1'
  const stun = await socket(loopback)
  const sockets = await Promise.all(Array.from({ length: slots }, () => socket(loopback)))
  const mappings = sockets.map((external) => ({ external, internal: 0, opened: false, records: 0 }))
  let delayedReply: ReturnType<typeof setTimeout> | undefined
  const endpoint = {
    loopback,
    url: 'stun:' + (ipv6 ? '[::1]' : loopback) + ':' + stun.address().port,
    ports: mappings.map((m) => m.external.address().port),
    alias,
    delayFirst,
  }
  const nat = {
    endpoint,
    mappings,
    allowInbound,
    blocked: 0,
    blockMappings: 0,
    blockFrom: Infinity,
    firstCheck: 0,
    blockedUntil: 0,
    get opened() {
      return mappings.some((m) => m.opened)
    },
    get records() {
      return mappings.reduce((total, m) => total + m.records, 0)
    },
    close() {
      clearTimeout(delayedReply)
      stun.close()
      for (const m of mappings) m.external.close()
    },
  }
  stun.on('message', (data, sender) => {
    const cookie = 0x2112a442
    if (
      !alias ||
      sender.address !== loopback ||
      data.length < 20 ||
      data.readUInt16BE(0) !== 1 ||
      data.readUInt16BE(2) !== data.length - 20 ||
      data.readUInt32BE(4) !== cookie
    )
      return
    const mapping = mappings.find((m) => m.internal === sender.port) ?? mappings.find((m) => !m.internal)
    if (!mapping) return
    mapping.internal = sender.port
    const reply = Buffer.alloc(ipv6 ? 44 : 32)
    reply.writeUInt16BE(0x0101, 0)
    reply.writeUInt16BE(reply.length - 20, 2)
    data.copy(reply, 4, 4, 20)
    reply.writeUInt16BE(0x0020, 20)
    reply.writeUInt16BE(reply.length - 24, 22)
    reply.writeUInt8(ipv6 ? 2 : 1, 25)
    reply.writeUInt16BE(mapping.external.address().port ^ (cookie >>> 16), 26)
    if (ipv6) {
      // RFC 8489: XOR ::1 with the cookie and 96-bit transaction ID.
      data.copy(reply, 28, 4, 20)
      reply[43] ^= 1
    } else reply.writeUInt32BE(0x7f000001 ^ cookie, 28)
    const send = () => stun.send(reply, sender.port, loopback)
    if (!delayFirst || mapping !== mappings[0]) return send()
    // Delay the first mapping past the old 1.8 s cutoff on either family.
    delayedReply ??= setTimeout(() => {
      delayedReply = undefined
      send()
    }, 2600)
  })
  return nat
}

type NAT = Awaited<ReturnType<typeof gateway>>

// A small IPv4/UDP packet addressed to the *virtual* peer. Never inject
// it into an OS interface. The game channel should preserve every byte.
function datagram(from: string, to: string) {
  const packet = Buffer.alloc(32)
  packet.set([0x45, 0, 0, packet.length, 0, 0, 0, 0, 64, 17])
  packet.set(from.split('.').map(Number), 12)
  packet.set(to.split('.').map(Number), 16)
  let checksum = 0
  for (let i = 0; i < 20; i += 2) checksum += packet.readUInt16BE(i)
  while (checksum > 0xffff) checksum = (checksum & 0xffff) + (checksum >>> 16)
  packet.writeUInt16BE(checksum ^ 0xffff, 10)
  packet.set([0xc0, 1, 0xc0, 1, 0, 12, 0, 0, 0, 255, 128, packet[15]], 20)
  return Array.from(packet)
}

// The sender targets the other side's external port. Unless explicitly
// allowing inbound traffic, require a check from both ends before delivery.
// Rewrite the source port on delivery without inspecting application data.
function route(from: NAT, to: NAT, dropAll = false) {
  const loopback = from.endpoint.loopback
  for (const target of to.mappings)
    target.external.on('message', (bytes, sender) => {
      if (sender.address !== loopback) return
      // A client without STUN creates its mapping on its first outbound ICE check.
      if (!from.endpoint.alias && !from.mappings[0].internal) from.mappings[0].internal = sender.port
      const source = from.mappings.find((m) => m.internal === sender.port)
      if (!source) return
      if (
        !source.opened &&
        (bytes.length < 20 || bytes.readUInt16BE(0) !== 1 || bytes.readUInt32BE(4) !== 0x2112a442)
      )
        return
      if (!from.firstCheck) from.firstCheck = performance.now()
      source.opened = true
      if (
        dropAll ||
        to.mappings.indexOf(target) < to.blockMappings ||
        to.mappings.indexOf(target) >= to.blockFrom ||
        performance.now() < from.blockedUntil ||
        (!target.opened && !to.allowInbound) ||
        !target.internal
      ) {
        to.blocked++
        return
      }
      // DTLS 1.2 application data or 1.3 encrypted records (001xxxxx).
      if (bytes[0] === 23 || (bytes[0] & 0xe0) === 0x20) source.records++
      source.external.send(bytes, target.internal, loopback)
    })
}

async function peer(
  page: Page,
  name: string,
  local: NAT,
  remote: NAT,
  local6?: NAT,
  remote6?: NAT,
  signal?: string,
  fault?: string,
) {
  await page.goto('/mark.svg')
  return page.evaluateHandle(
    async ({ name, local, remote, local6, remote6, signal, fault }) => {
      const rtc = '/src/rtc.ts'
      const identity = '/src/rtcIdentity.ts'
      const { Room }: typeof import('../src/rtc') = await import(rtc)
      const { verify, mailbox }: typeof import('../src/rtcIdentity') = await import(identity)
      type Endpoint = typeof local
      const own = [local, ...(local6 ? [local6] : [])].filter((e) => e.alias)
      const other = [remote, ...(remote6 ? [remote6] : [])].filter((e) => e.alias)
      let sawIPv6First = false
      let signedIPv6Port: number | undefined
      const nativePCs: RTCPeerConnection[] = []
      const activePC = () => nativePCs.find((c) => c.connectionState === 'connected') ?? nativePCs.at(-1)!
      const candidates = (sdp: string) => sdp.split(/\r?\n/).filter((line) => line.startsWith('a=candidate:'))
      function checkCandidate(line: string, expected: Endpoint[]) {
        const parts = line.split(/\s+/)
        const endpoint = expected.find((e) => e.alias === parts[4] && e.ports.includes(+parts[5]))
        if (
          !endpoint ||
          parts[2]?.toLowerCase() !== 'udp' ||
          parts[6] !== 'typ' ||
          parts[7] !== 'srflx' ||
          parts.includes('raddr') ||
          parts.includes('rport')
        )
          throw Error('Expected an exclusively server-reflexive invitation')
        return endpoint
      }
      // Index the *verified* remote packet by ICE credentials. An app that
      // invents a candidate or moves one to a different PC must fail here.
      const authorized = new Map<string, Set<string>>()
      const iceKey = (sdp: string) => sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1] ?? ''
      async function authorize(packet: string) {
        const signed = await verify(packet)
        authorized.clear()
        for (const sdp of [signed.sdp, signed.ipv6]) {
          if (sdp) authorized.set(iceKey(sdp), new Set(candidates(sdp)))
        }
        return signed
      }
      const violations: string[] = []
      function nativeCandidate(line: string, ufrag: string) {
        if (!authorized.get(ufrag)?.has(line)) {
          violations.push('unsigned candidate')
          throw Error('Candidate absent from the signed description of this transport')
        }
        const endpoint = checkCandidate(line, other)
        return line.replace(' ' + endpoint.alias + ' ', ' ' + endpoint.loopback + ' ')
      }
      let sawHost = false
      window.RTCPeerConnection = class extends RTCPeerConnection {
        constructor(config?: RTCConfiguration) {
          const urls = config?.iceServers ?? []
          if (urls.length !== own.length || !own.every((e) => urls.some((server) => server.urls === e.url)))
            throw Error('Only the test STUN endpoints are allowed')
          super(config)
          nativePCs.push(this)
        }
        get localDescription() {
          const native = super.localDescription
          if (!native) return null
          const sdp = native.sdp
            .split('\r\n')
            .map((line) => {
              if (!line.startsWith('a=candidate:')) return line
              // Only fail the second socket. Keep the primary and any
              // subsequent retry available for real ICE traffic.
              if (this === nativePCs[1] && (fault === 'round 2 gathering failure' || fault === 'secondary'))
                return ''
              const parts = line.split(/\s+/)
              if (parts[7] === 'host') {
                sawHost = true
                parts[4] = '192.168.1.7' // overlapping private LANs
              } else if (parts[7] === 'srflx') {
                const endpoint = own.find((e) => e.loopback === parts[4] && e.ports.includes(+parts[5]))
                if (!endpoint) throw Error('Unexpected test mapping')
                parts[4] = endpoint.alias
              } else throw Error('Unexpected test topology')
              return parts.join(' ')
            })
            .join('\r\n')
          if (local6 && sdp.includes(local6.alias) && !sdp.includes(local.alias)) sawIPv6First = true
          return new RTCSessionDescription({ type: native.type, sdp })
        }
        async setRemoteDescription(description: RTCSessionDescriptionInit) {
          const key = iceKey(description.sdp ?? '')
          const sdp = (description.sdp || '')
            .split(/\r?\n/)
            .map((line) => {
              if (/^a=candidate:/i.test(line)) return nativeCandidate(line, key)
              if (
                /^a=remote-candidates/i.test(line) ||
                (/ IN IP[46] |^c=IN IP[46] /.test(line) && !/ (127\.0\.0\.1|0\.0\.0\.0|::1|::)$/.test(line))
              )
                throw Error('Unexpected remote transport address')
              return line
            })
            .join('\r\n')
          if ([...own, ...other].some((e) => sdp.includes(e.alias))) throw Error('Unsafe remote SDP')
          if (fault === 'initial answer failure' && this === nativePCs[0]) throw Error('Host ICE failed')
          await super.setRemoteDescription({ type: description.type, sdp })
        }
        async addIceCandidate(candidate?: RTCIceCandidateInit | null) {
          if (!candidate?.candidate) return super.addIceCandidate(candidate ?? undefined)
          const key = iceKey(this.remoteDescription?.sdp ?? '')
          const line = nativeCandidate('a=' + candidate.candidate, key)
          const { sdpMid, sdpMLineIndex, usernameFragment } = candidate
          await super.addIceCandidate({ candidate: line.slice(2), sdpMid, sdpMLineIndex, usernameFragment })
        }
      }

      const context = new AudioContext({ sampleRate: 48000 })
      await context.resume()
      const outgoing = context.createMediaStreamDestination()
      const tone = context.createOscillator()
      // Distinct tones land on exact FFT bins 16 and 32 for a 2048-point FFT.
      const host = name === 'Host'
      tone.frequency.value = host ? 375 : 750
      tone.connect(outgoing)
      tone.start()
      const track = outgoing.stream.getAudioTracks()[0]
      const spectrum = context.createAnalyser()
      spectrum.fftSize = 2048
      const playout = new Audio()
      playout.muted = true
      let speaker = ''
      const packets: { id: string; bytes: number[] }[] = []
      // Redirect just the test origin to the loopback service. Before the
      // client's own verification, independently audit each incoming packet and
      // replay its predecessor to exercise stale answer and offer handling.
      const server = 'wss://join.example/ws'
      let guestCode = ''
      const rounds: Array<{
        round: number
        type: string
        call: string
        previous?: string
        key: string
        ice: string
      }> = []
      let sessions = 0
      let disconnect: (() => void) | undefined
      let noAnswers = false
      if (signal) {
        window.WebSocket = class extends WebSocket {
          constructor(url: string | URL) {
            if (String(url) !== server) throw Error('Unexpected signaling endpoint')
            super(signal!)
            sessions++
            disconnect = () => this.close()
          }
          set onmessage(receive: ((event: MessageEvent) => void) | null) {
            let previous: MessageEvent | undefined
            super.onmessage = async (event) => {
              const msg = JSON.parse(event.data)
              if (msg.type === 'signal') {
                const box = await mailbox(host ? room.state.code : guestCode)
                const packet = await box.open(msg.data)
                if (packet.startsWith('retry:')) return receive?.(event)
                const signed = await authorize(packet)
                rounds.push({
                  type: signed.type,
                  round: signed.round!,
                  previous: signed.previous,
                  call: signed.call,
                  key: signed.key,
                  ice: iceKey(signed.sdp),
                })
                if (noAnswers && signed.type === 'answer') return
                if (fault === 'lost first answer' && signed.round === 1 && signed.type === 'answer') return
                if (previous) await receive?.(previous)
                previous = event
              }
              receive?.(event)
            }
          }
        }
      }
      const room = new Room(
        { name, avatar: '' },
        { stun: own.map((e) => e.url), server: signal && host ? server : '', lan: '', track },
        () => {},
        (id, remoteTrack) => {
          speaker = remoteTrack ? id : ''
          if (!remoteTrack) {
            playout.pause()
            playout.srcObject = null
            return
          }
          // Chromium requires a media element to start pulling remote samples.
          const stream = new MediaStream([remoteTrack])
          playout.srcObject = stream
          void playout.play()
          context.createMediaStreamSource(stream).connect(spectrum)
        },
        (id, bytes) => packets.push({ id, bytes: Array.from(bytes) }),
      )
      return {
        room,
        packets,
        verify,
        violations,
        rounds,
        sessions: () => sessions,
        disconnect: () => disconnect?.(),
        async joinLink(code: string, password: string, dropAnswers = false) {
          noAnswers = dropAnswers
          guestCode = code
          await room.join('https://join.example/#' + code, password)
        },
        signedIPv6Port: () => signedIPv6Port,
        openTransports: () => nativePCs.filter((pc) => pc.connectionState !== 'closed').length,
        async join(text: string, password = '', guestFirst = false) {
          await authorize(text)
          await room.join(text, password, guestFirst)
        },
        async accept(text: string) {
          await authorize(text)
          await room.accept(text)
        },
        connectionState: () => activePC().connectionState,
        async received() {
          const stats = await activePC().getStats()
          const rows = [...stats.values()]
          const mic = activePC()
            .getTransceivers()
            .find((t) => t.receiver.track.kind === 'audio')
          const audio = rows.find(
            (row) => row.type === 'inbound-rtp' && row.kind === 'audio' && row.mid === mic?.mid,
          )
          const ip = rows.find((row) => row.type === 'data-channel' && row.label === 'ip')
          const bins = new Float32Array(spectrum.frequencyBinCount)
          spectrum.getFloatFrequencyData(bins)
          const peak = Math.max(...bins)
          return {
            speaker,
            path: room.state.members.find((m) => m.id === speaker)?.path,
            family: room.state.members.find((m) => m.id === speaker)?.family,
            opus:
              audio?.packetsReceived > 5 && stats.get(audio.codecId)?.mimeType.toLowerCase() === 'audio/opus',
            remoteTone: peak > -35 && Math.abs(bins.indexOf(peak) - (host ? 32 : 16)) <= 1,
            receivedBytes: ip?.bytesReceived,
          }
        },
        async signed(packet: string, independentIPv6 = true) {
          if (!sawHost || !packet.startsWith('WV1.'))
            throw Error('Missing host candidates or signed envelope')
          const { sdp, ipv6 } = await verify(packet)
          const signed = candidates(sdp).map((line) => checkCandidate(line, own))
          if (own.some((endpoint) => !signed.includes(endpoint))) throw Error('Missing signed mapping')
          if (local.delayFirst && !sawIPv6First) throw Error('Expected early IPv6 mapping')
          if (local6 && remote6 && local.alias && remote.alias && (ipv6 !== null) !== independentIPv6)
            throw Error('Unexpected signed IPv6 transport choice')
          if (ipv6) {
            const lines = candidates(ipv6)
            if (!local6 || lines.length !== 1 || iceKey(ipv6) === iceKey(sdp))
              throw Error('Invalid IPv6 transport')
            checkCandidate(lines[0], [local6])
            signedIPv6Port = Number(lines[0].split(/\s+/)[5])
          }
          return packet
        },
        async selected() {
          const stats = await activePC().getStats()
          const transport = [...stats.values()].find(
            (row) => row.type === 'transport' && row.selectedCandidatePairId,
          )
          if (!transport) return null
          const pair = stats.get(transport.selectedCandidatePairId)
          const endpoint = (id: string) => {
            const { candidateType, port, address } = stats.get(id)
            return { candidateType, port, address }
          }
          return {
            state: pair.state,
            local: endpoint(pair.localCandidateId),
            remote: endpoint(pair.remoteCandidateId),
          }
        },
        async close() {
          room.leave()
          tone.stop()
          await context.close()
        },
      }
    },
    {
      name,
      local: local.endpoint,
      remote: remote.endpoint,
      local6: local6?.endpoint,
      remote6: remote6?.endpoint,
      signal,
      fault,
    },
  )
}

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
    const candidates = '房主　IPv4　·　队友　IPv4'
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
          await expect
            .poll(() => receiver.evaluate((p) => p.received()), { timeout: 10000 })
            .toEqual({
              speaker: from.id,
              path: 'nat',
              family: prefer6 ? 'IPv6' : 'IPv4',
              opus: true,
              remoteTone: true,
              receivedBytes: bytes.length,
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
    // A dual-stack host gathers both offers on round one. Drop all checks on
    // those mappings. The guest must make a new offer with new credentials.
    a.blockMappings = blocked + (a6 ? 1 : 0)
    b.blockMappings = blocked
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
        const index = i + (a6 && i > 0 ? 1 : 0)
        await expect
          .poll(() => (scenario === 'lost first answer' || a.mappings[index].opened) && b.mappings[i].opened)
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
      } else {
        const state = await guest.evaluate((p) => p.room.state)
        if (scenario === 'blocked') {
          expect(state.issue).toMatchObject({
            title: '没能和队友连上',
            candidates: '房主　IPv4　·　队友　IPv4',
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
