import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium, expect, test, type Page } from '@playwright/test'

const loopback = '127.0.0.1'

async function socket() {
  const udp = createSocket('udp4')
  udp.bind(0, loopback)
  await once(udp, 'listening')
  return udp
}

// One translated UDP port per client. The STUN responder learns the actual
// ICE socket and returns an XOR-MAPPED-ADDRESS pointing to the external port.
async function gateway(alias: string, { allowInbound = false, dualStack = false } = {}) {
  const stun = await socket()
  const external = await socket()
  let delayedReply: ReturnType<typeof setTimeout> | undefined
  const endpoint = {
    url: 'stun:' + loopback + ':' + stun.address().port,
    port: external.address().port,
    alias,
    dualStack,
  }
  const nat = {
    endpoint,
    external,
    allowInbound,
    internal: 0,
    opened: false,
    blocked: 0,
    records: 0,
    close() {
      clearTimeout(delayedReply)
      stun.close()
      external.close()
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
    if (nat.internal && nat.internal !== sender.port) return
    nat.internal = sender.port
    const reply = Buffer.alloc(32)
    reply.writeUInt16BE(0x0101, 0)
    reply.writeUInt16BE(12, 2)
    data.copy(reply, 4, 4, 20)
    reply.writeUInt16BE(0x0020, 20)
    reply.writeUInt16BE(8, 22)
    reply.writeUInt8(1, 25)
    reply.writeUInt16BE(endpoint.port ^ (cookie >>> 16), 26)
    reply.writeUInt32BE(0x7f000001 ^ cookie, 28)
    const send = () => stun.send(reply, nat.internal, loopback)
    if (!dualStack) return send()
    // The IPv4 STUN reply arrives after the previous 1.8 s early cutoff.
    // Ignore retransmissions while the first reply is pending.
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
function route(from: NAT, to: NAT) {
  to.external.on('message', (bytes, sender) => {
    if (sender.address !== loopback) return
    if (!from.opened) {
      if (bytes.length < 20 || bytes.readUInt16BE(0) !== 1 || bytes.readUInt32BE(4) !== 0x2112a442) return
      // A client without STUN creates its mapping on its first outbound ICE check.
      if (!from.endpoint.alias && !from.internal) from.internal = sender.port
    }
    if (sender.port !== from.internal) return
    from.opened = true
    if ((!to.opened && !to.allowInbound) || !to.internal) {
      to.blocked++
      return
    }
    // DTLS 1.2 application data or 1.3 encrypted records (001xxxxx).
    if (bytes[0] === 23 || (bytes[0] & 0xe0) === 0x20) from.records++
    from.external.send(bytes, to.internal, loopback)
  })
}

async function peer(page: Page, name: string, local: NAT, remote: NAT) {
  await page.goto('/mark.svg')
  return page.evaluateHandle(
    async ({ name, local, remote }) => {
      // Public aliases exist only in signed SDP. Let the app itself remove host
      // candidates. Before calling native WebRTC, reject every other candidate
      // and reconstruct the known remote mapping exclusively on loopback.
      const rtc = '/src/rtc.ts'
      const identity = '/src/rtcIdentity.ts'
      const { Room }: typeof import('../src/rtc') = await import(rtc)
      const { verify }: typeof import('../src/rtcIdentity') = await import(identity)
      type Endpoint = typeof local
      // Simulate an early IPv6 mapping only in the SDP returned to the app.
      // The actual WebRTC and UDP paths on both sides remain IPv4 loopback.
      const ipv6 = '2400:3200::1'
      const ipv6Candidate = 'a=candidate:600 1 udp 1677734911 ' + ipv6 + ' 20000 typ srflx'
      let sawIPv6First = false
      function checkCandidate(line: string, expected: Endpoint) {
        const parts = line.split(/\s+/)
        if (
          parts[2]?.toLowerCase() !== 'udp' ||
          parts[4] !== expected.alias ||
          Number(parts[5]) !== expected.port ||
          parts[6] !== 'typ' ||
          parts[7] !== 'srflx' ||
          parts.includes('raddr') ||
          parts.includes('rport')
        )
          throw Error('Expected an exclusively server-reflexive invitation')
      }
      let pc: RTCPeerConnection
      let sawHost = false
      window.RTCPeerConnection = class extends RTCPeerConnection {
        constructor(config?: RTCConfiguration) {
          const urls = config?.iceServers ?? []
          if (local.alias ? urls.length !== 1 || urls[0].urls !== local.url : urls.length !== 0)
            throw Error('Only the test STUN endpoint is allowed')
          super(config)
          pc = this
        }
        get localDescription() {
          const native = super.localDescription
          if (!native) return null
          let inserted = false
          const sdp = native.sdp
            .split('\r\n')
            .map((line) => {
              if (!line.startsWith('a=candidate:')) return line
              const parts = line.split(/\s+/)
              if (parts[7] === 'host') {
                sawHost = true
                parts[4] = '192.168.1.7' // overlapping private LANs
                if (local.dualStack && !inserted) {
                  inserted = true
                  if (!native.sdp.includes(' typ srflx')) sawIPv6First = true
                  return parts.join(' ') + '\r\n' + ipv6Candidate
                }
              } else if (parts[7] === 'srflx' && parts[4] === '127.0.0.1' && +parts[5] === local.port) {
                parts[4] = local.alias
              } else throw Error('Unexpected test topology')
              return parts.join(' ')
            })
            .join('\r\n')
          return new RTCSessionDescription({ type: native.type, sdp })
        }
        async setRemoteDescription(description: RTCSessionDescriptionInit) {
          let mapped = false
          const sdp = (description.sdp || '')
            .split(/\r?\n/)
            .filter((line) => !remote.dualStack || line !== ipv6Candidate)
            .map((line) => {
              if (/^a=candidate:/i.test(line)) {
                checkCandidate(line, remote)
                mapped = true
                return line.replace(' ' + remote.alias + ' ', ' 127.0.0.1 ')
              }
              if (
                /^a=remote-candidates/i.test(line) ||
                (/ IN IP[46] |^c=IN IP[46] /.test(line) && !/ (127\.0\.0\.1|0\.0\.0\.0|::)$/.test(line))
              )
                throw Error('Unexpected remote transport address')
              return line
            })
            .join('\r\n')
          if (
            mapped !== !!remote.alias ||
            sdp.includes(ipv6) ||
            (remote.alias && sdp.includes(remote.alias)) ||
            (local.alias && sdp.includes(local.alias))
          )
            throw Error('Unsafe remote SDP')
          await super.setRemoteDescription({ type: description.type, sdp })
        }
        async addIceCandidate() {
          throw Error('This test requires complete, signed candidate exchange')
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
      const room = new Room(
        { name, avatar: '' },
        { stun: local.alias ? [local.url] : [], server: '', lan: '', track },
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
        connectionState: () => pc.connectionState,
        async received() {
          const stats = await pc.getStats()
          const rows = [...stats.values()]
          const audio = rows.find((row) => row.type === 'inbound-rtp' && row.kind === 'audio')
          const ip = rows.find((row) => row.type === 'data-channel' && row.label === 'ip')
          const bins = new Float32Array(spectrum.frequencyBinCount)
          spectrum.getFloatFrequencyData(bins)
          const peak = Math.max(...bins)
          return {
            speaker,
            path: room.state.members.find((m) => m.id === speaker)?.path,
            opus:
              audio?.packetsReceived > 5 && stats.get(audio.codecId)?.mimeType.toLowerCase() === 'audio/opus',
            remoteTone: peak > -35 && Math.abs(bins.indexOf(peak) - (host ? 32 : 16)) <= 1,
            receivedBytes: ip?.bytesReceived,
          }
        },
        async signed(packet: string) {
          if (!sawHost || !packet.startsWith('WV1.'))
            throw Error('Missing host candidates or signed envelope')
          const { sdp } = await verify(packet)
          const candidates = sdp.split(/\r?\n/).filter((line) => line.startsWith('a=candidate:'))
          if (local.dualStack && (!sawIPv6First || !candidates.includes(ipv6Candidate)))
            throw Error('Missing early IPv6 mapping in the signed SDP')
          const v4 = candidates.filter((line) => !local.dualStack || line !== ipv6Candidate)
          if (!!v4.length !== !!local.alias) throw Error('Missing or unexpected signed IPv4 mapping')
          v4.forEach((line) => checkCandidate(line, local))
          return packet
        },
        async selected() {
          const stats = await pc.getStats()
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
    { name, local: local.endpoint, remote: remote.endpoint },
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
  for (const [from, to] of [
    [a, b],
    [b, a],
  ]) {
    to.external.on('message', (_, sender) => {
      if (sender.address === loopback && sender.port === from.internal) to.blocked++
    })
  }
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
      await p.room.join(invite)
      return p.signed(p.room.state.answer)
    }, invite)
    await host.evaluate((p, answer) => p.room.accept(answer), answer)
    await expect.poll(() => Math.min(a.blocked, b.blocked)).toBeGreaterThan(0)
    const candidates = '房主　IPv4　·　队友　IPv4'
    await page.clock.fastForward(25_100)
    expect(await host.evaluate((p) => p.room.state)).toMatchObject({
      phase: 'connected',
      invite: '',
      issue: { title: '未建立双向 UDP 连接', candidates, advice: expect.stringContaining('由我发起连接') },
    })
    expect(await host.evaluate((p) => p.room.state.members.length)).toBe(1)
    expect(await host.evaluate((p) => p.connectionState())).toBe('closed')
    expect(await guest.evaluate((p) => p.room.state.phase)).toBe('waiting')
    await other.clock.fastForward(90_100)
    expect(await guest.evaluate((p) => p.room.state)).toMatchObject({
      phase: 'closed',
      answer: '',
      issue: { title: '等待房主直连超时', candidates },
    })
    expect(await guest.evaluate((p) => p.connectionState())).toBe('closed')

    // Allow the test STUN mapping to bind to a fresh host socket.
    a.internal = 0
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
}
for (const [scenario, description] of Object.entries(scenarios)) {
  const bothMapped = scenario !== 'peerReflexive'
  test(
    'signed WAN invitation, two-way chat, Opus and game packets ' + description,
    async ({ page, launchOptions, baseURL }) => {
      const second = await chromium.launch(launchOptions)
      const a = await gateway(bothMapped ? '8.8.8.8' : '', { dualStack: scenario === 'dualHost' })
      const b = await gateway('1.1.1.1', {
        allowInbound: !bothMapped,
        dualStack: scenario === 'dualGuest' || scenario === 'guestOffer',
      })
      route(a, b)
      route(b, a)
      try {
        const host = await peer(page, 'Host', a, b)
        const guest = await peer(await second.newPage({ baseURL }), 'Guest', b, a)
        const invite = await host.evaluate(async (p) => {
          p.room.create('WAN', 2, 'access')
          return p.signed(await p.room.offer())
        })
        const hostId = await host.evaluate((p) => p.room.state.me)
        expect(await host.evaluate((p) => p.room.state.inviteStatus)).toBe(bothMapped ? 'public' : 'off')
        if (scenario === 'guestOffer') {
          const request = await guest.evaluate(async (p, invite) => {
            await p.room.join(invite, 'access', true)
            return p.signed(p.room.state.guestRequest!)
          }, invite)
          // The host replaces its original offer socket when answering the guest.
          a.internal = 0
          const response = await host.evaluate(async (p, request) => {
            await p.room.accept(request)
            return p.signed(p.room.state.hostResponse!)
          }, request)
          // Reversing negotiation should reverse who sends the first check.
          await expect.poll(() => b.blocked).toBeGreaterThan(0)
          expect(b.opened).toBe(false)
          // The host now has to survive a manual copy delay as the ICE answerer.
          await wait(17_000)
          expect(await host.evaluate((p, code) => p.room.state.hostResponse === code, response)).toBe(true)
          await guest.evaluate(
            async (p, { invite, response }) => {
              const original = await p.verify(invite)
              const reply = await p.verify(response)
              if (reply.key !== original.key || reply.from !== original.from || reply.room !== original.room)
                throw Error('The response must come from the original host and room')
              await p.room.accept(response)
            },
            { invite, response },
          )
        } else {
          const answer = await guest.evaluate(async (p, invite) => {
            await p.room.join(invite, 'access')
            return p.signed(p.room.state.answer)
          }, invite)
          expect(await guest.evaluate((p) => p.room.state.answerStatus)).toBe('public')
          expect(await guest.evaluate((p) => p.room.state.hostHasPublicCandidate)).toBe(bothMapped)
          if (bothMapped) await expect.poll(() => a.blocked).toBeGreaterThan(0)
          else expect(a.internal).toBe(0)
          if (scenario === 'delayed') {
            // A real copy/paste delay outlasts Chromium's initial ~15 s of ICE checks.
            // Page timers cannot fast-forward the browser's native UDP stack.
            await wait(17_000)
            expect(await guest.evaluate((p) => p.room.state.phase)).toBe('waiting')
            expect(await guest.evaluate((p, original) => p.room.state.answer === original, answer)).toBe(true)
            expect(a.opened).toBe(false)
          }
          await host.evaluate((p, answer) => p.room.accept(answer), answer)
        }
        for (const [peer, local, remote] of [
          [host, a, b],
          [guest, b, a],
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
            address: nat.endpoint.alias ? loopback : expect.stringMatching(/^(?:127\.0\.0\.1)?$/),
            port: nat.endpoint.port,
          })
          // A selected pair can still be finishing its last connectivity check.
          await expect
            .poll(() => peer.evaluate((p) => p.selected()))
            .toEqual({
              state: 'succeeded',
              local: expected(local),
              remote: expected(remote),
            })
        }
        if (scenario === 'guestOffer') {
          expect(await host.evaluate((p) => p.room.state.hostResponse)).toBeFalsy()
          expect(await guest.evaluate((p) => p.room.state.guestRequest)).toBeFalsy()
        }
        const before = [a.records, b.records]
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
        expect(a.records).toBeGreaterThan(before[0])
        expect(b.records).toBeGreaterThan(before[1])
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
              opus: true,
              remoteTone: true,
              receivedBytes: bytes.length,
            })
        }
        await Promise.all([host.evaluate((p) => p.close()), guest.evaluate((p) => p.close())])
      } finally {
        await second.close()
        a.close()
        b.close()
      }
    },
  )
}
