import { createSocket } from 'node:dgram'
import { once } from 'node:events'
import type { Page } from '@playwright/test'

export async function socket(loopback: string) {
  const udp = createSocket(loopback === '::1' ? 'udp6' : 'udp4')
  udp.bind(0, loopback)
  await once(udp, 'listening')
  return udp
}

// One external loopback port per native RTC transport. A dual-stack peer
// uses two such gateways, with distinct addresses in the signed SDP only.
export async function gateway(
  alias: string,
  { allowInbound = false, delayFirst = false, delayMs = 2600, slots = 2 } = {},
) {
  const ipv6 = alias.includes(':')
  const loopback = ipv6 ? '::1' : '127.0.0.1'
  const stun = await socket(loopback)
  const sockets = await Promise.all(Array.from({ length: slots }, () => socket(loopback)))
  const mappings = sockets.map((external) => ({ external, internal: 0, opened: false, records: 0 }))
  let delayedReply: ReturnType<typeof setTimeout> | undefined
  const held = new Map<number, () => void>()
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
    holdRepliesFrom: Infinity,
    releaseReplies() {
      this.holdRepliesFrom = Infinity
      for (const send of held.values()) send()
      held.clear()
    },
    firstCheck: 0,
    holdHandshake: false,
    handshakes: 0,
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
    // For a slow interface, withhold the real STUN response until both
    // descriptions are installed. Keep just the latest request per socket.
    if (mappings.indexOf(mapping) >= nat.holdRepliesFrom) {
      held.set(sender.port, send)
      return
    }
    if (!delayFirst || mapping !== mappings[0]) return send()
    // Delay the first mapping past the old 1.8 s cutoff on either family.
    delayedReply ??= setTimeout(() => {
      delayedReply = undefined
      send()
    }, delayMs)
  })
  return nat
}

export type NAT = Awaited<ReturnType<typeof gateway>>

// A small IPv4/UDP packet addressed to the *virtual* peer. Never inject
// it into an OS interface. The game channel should preserve every byte.
export function datagram(from: string, to: string) {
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

export function isIceCheck(bytes: Buffer) {
  return bytes.length >= 20 && bytes.readUInt16BE(0) === 1 && bytes.readUInt32BE(4) === 0x2112a442
}

// The sender targets the other side's external port. Unless explicitly
// allowing inbound traffic, require a check from both ends before delivery.
// Rewrite the source port on delivery without inspecting application data.
export function route(from: NAT, to: NAT, dropAll = false) {
  const loopback = from.endpoint.loopback
  for (const target of to.mappings)
    target.external.on('message', (bytes, sender) => {
      if (sender.address !== loopback) return
      // A client without STUN creates its mapping on its first outbound ICE check.
      if (!from.endpoint.alias && !from.mappings[0].internal) from.mappings[0].internal = sender.port
      const source = from.mappings.find((m) => m.internal === sender.port)
      if (!source) return
      if (!source.opened && !isIceCheck(bytes)) return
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
      if (from.holdHandshake && bytes[0] === 22) {
        from.handshakes++
        return
      }
      // DTLS 1.2 application data or 1.3 encrypted records (001xxxxx).
      if (bytes[0] === 23 || (bytes[0] & 0xe0) === 0x20) source.records++
      source.external.send(bytes, target.internal, loopback)
    })
}

export async function peer(
  page: Page,
  name: string,
  local: NAT,
  remote: NAT,
  local6?: NAT,
  remote6?: NAT,
  signal?:
    | string
    | { signal: string; publicUrl: string; turnUrl: string; ticket: (service: string) => Promise<string> },
  fault?: string,
  relay?: { urls: string; username: string; credential: string },
  teammates: NAT[] = [],
) {
  if (typeof signal === 'object') await page.exposeFunction('networkTicket', signal.ticket)
  await page.goto('/mark.svg')
  return page.evaluateHandle(
    async ({ name, local, remote, local6, remote6, signal, fault, relay, service, teammates }) => {
      // For guest scenarios the application must obtain credentials via
      // signaling. Never seed Network.turn or pass the coturn secret here.
      const ticket = service
        ? (url: string) =>
            (window as unknown as { networkTicket: (service: string) => Promise<string> }).networkTicket(
              new URL(url).pathname === '/numbers' ? 'numbers' : 'room',
            )
        : undefined
      let granted = relay
      const server = service?.publicUrl ?? 'wss://join.example/ws'
      const plain = server.startsWith('ws:')
      const configuredCenter = !plain && service?.publicUrl
      const rtc = '/src/rtc/rtc.ts'
      const identity = '/src/rtc/rtcIdentity.ts'
      const { Room }: typeof import('../../src/rtc/rtc') = await import(rtc)
      const { verify, verifyIce, mailbox }: typeof import('../../src/rtc/rtcIdentity') = await import(identity)
      type Endpoint = typeof local
      const own = [local, ...(local6 ? [local6] : [])].filter((e) => e.alias)
      const desktop = fault === 'desktop IPv6' && local6
      const configured = fault === 'no discovery' ? [] : desktop ? [local] : own
      const nativeURL = desktop ? desktop.url.replace('::1', desktop.alias) : undefined
      let localChecks = 0
      let delayed: (() => void) | undefined
      let releaseCredentials: (() => void) | undefined
      let rejected = 0
      const other = [remote, ...teammates, ...(remote6 ? [remote6] : [])].filter((e) => e.alias)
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
      const relayed = new Map<string, Endpoint[]>()
      let consumedGrant: typeof granted
      const meshTurn = { requests: 0, approvals: 0, grants: 0 }
      const originals = new Map<string, Awaited<ReturnType<typeof verify>>>()
      let supplements = 0
      const authorized = new Map<string, Set<string>>()
      const iceKey = (sdp: string) => sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1] ?? ''
      async function authorize(packet: string) {
        const signed = await verify(packet)
        if (signed.ipv6) {
          const extra = candidates(signed.ipv6)
          if (!remote6 || !extra.length || !iceKey(signed.ipv6) || iceKey(signed.ipv6) === iceKey(signed.sdp))
            throw Error('Expected independent IPv6 credentials')
          for (const line of extra) checkCandidate(line, [remote6])
        }
        if (signed.turn) {
          const mesh = signed.mode === 'mesh'
          if (
            (!service && !granted) ||
            (mesh ? !service || !teammates.length : signed.round !== 3) ||
            (granted && (signed.sdp.includes(granted.username) || signed.sdp.includes(granted.credential)))
          )
            throw Error('Unexpected TURN announcement')
          relayed.set(iceKey(signed.sdp), mesh ? teammates : [remote])
        }
        originals.set(signed.call, signed)
        // Multiple authenticated attempts can be active at once, including delayed checks.
        for (const sdp of [signed.sdp, signed.ipv6]) {
          if (sdp) authorized.set(iceKey(sdp), new Set(candidates(sdp)))
        }
        return signed
      }
      async function authorizeSupplement(packet: string, probeFor?: string) {
        const original = originals.get(packet.slice(4, 26))
        const mode = probeFor ? 'mesh' : 'signal'
        if (!original || original.mode !== mode || original.probeFor !== probeFor || original.turn)
          throw Error('Missing original signed direct description')
        const updates: [number, string][] = JSON.parse(await verifyIce(original, packet))
        for (const [, line] of updates) {
          checkCandidate(line, other)
          authorized.get(iceKey(original.sdp))!.add(line)
        }
        supplements++
      }
      const violations: string[] = []
      function nativeCandidate(line: string, ufrag: string) {
        if (!authorized.get(ufrag)?.has(line)) {
          violations.push('unsigned candidate')
          throw Error('Candidate absent from the signed description of this transport')
        }
        const targets = relayed.get(ufrag)
        if (targets) {
          const fields = line.split(/\s+/)
          const target = targets.find((e) => e.alias === fields[4])
          if (
            !granted ||
            !target ||
            fields[7] !== 'relay' ||
            fields.includes('raddr') ||
            fields.includes('rport')
          )
            throw Error('Unsafe relay candidate')
          return line.replace(' ' + target.alias + ' ', ' ' + target.loopback + ' ')
        }
        const endpoint = checkCandidate(line, other)
        return line.replace(' ' + endpoint.alias + ' ', ' ' + endpoint.loopback + ' ')
      }
      let sawHost = false
      window.RTCPeerConnection = class extends RTCPeerConnection {
        private delayedInterface = false
        private helperOnly = false
        constructor(config?: RTCConfiguration) {
          if (fault === 'unavailable relay' && config?.iceTransportPolicy === 'relay')
            throw Error('TURN not supported on this device')
          const urls = config?.iceServers ?? []
          // An automatic IPv6 probe may use just the configured v6 endpoint
          // or start empty and install only the authenticated desktop helper.
          const helperOnly = !!desktop && !urls.length
          const probe =
            signal &&
            local6 &&
            !config?.iceCandidatePoolSize &&
            (helperOnly || (configured.includes(local6) && urls.length === 1 && urls[0].urls === local6.url))
          if (granted && config?.iceTransportPolicy === 'relay') {
            if (
              urls.length !== 1 ||
              String(urls[0].urls) !== granted.urls ||
              urls[0].username !== granted.username ||
              urls[0].credential !== granted.credential
            )
              throw Error('Only the isolated coturn instance is allowed')
            if (service) {
              // Same network and expiry second can legitimately produce
              // identical usernames. Require a separate reply per allocation.
              if (consumedGrant === granted) violations.push('reused TURN grant')
              consumedGrant = granted
            }
            if (plain && service) config = { ...config, iceServers: [{ ...urls[0], urls: service.turnUrl }] }
          } else if (
            !probe &&
            (urls.length !== configured.length ||
              !configured.every((e) => urls.some((server) => server.urls === e.url)))
          ) {
            violations.push('unexpected STUN endpoints')
            throw Error('Only the test STUN endpoints are allowed')
          }
          super(config)
          this.helperOnly = helperOnly
          nativePCs.push(this)
          if (fault === 'slow reverse interface' && this === nativePCs[1]) {
            this.delayedInterface = true
            setTimeout(() => {
              this.delayedInterface = false
              this.dispatchEvent(new Event('icegatheringstatechange'))
            }, 350)
          }
        }
        get iceGatheringState() {
          // Model a finished, empty search separately from a slow interface.
          // Native gathering can outlast the short offer window under load.
          if (fault === 'round 2 gathering failure' && this === nativePCs[1]) return 'complete'
          return this.delayedInterface ? 'gathering' : super.iceGatheringState
        }
        setConfiguration(config: RTCConfiguration) {
          const [self, ...rest] = config.iceServers ?? []
          if (
            !desktop ||
            self?.urls !== nativeURL ||
            rest.length !== (this.helperOnly ? 0 : 1) ||
            (!this.helperOnly && String(rest[0].urls) !== local.url)
          ) {
            violations.push('unexpected local endpoint')
            throw Error('Unexpected desktop discovery endpoint')
          }
          localChecks++
          super.setConfiguration({ ...config, iceServers: [{ urls: desktop.url }, ...rest] })
        }
        get localDescription() {
          const native = super.localDescription
          if (!native) return null
          const sdp = native.sdp
            .split('\r\n')
            .map((line) => {
              if (!line.startsWith('a=candidate:')) return line
              if (this.delayedInterface) return ''
              // A managed client may have no publishable sockets, even
              // private ones. Keep TURN and later recovery probes untouched.
              if (fault === 'empty direct rounds' && nativePCs.indexOf(this) < 2) return ''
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
                // The native interface can originate checks even when the
                // client has no publishable address on it.
                if (fault === 'hidden IPv6' && endpoint === local6) return ''
                if (fault === 'first mapping missing' && this === nativePCs[0]) return ''
                parts[4] = endpoint.alias
              } else if (granted && parts[7] === 'relay' && parts[4] === local.loopback) {
                parts[4] = local.alias
              } else throw Error('Unexpected test topology')
              return parts.join(' ')
            })
            .filter((line, i, lines) => line || i === lines.length - 1)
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
          if (
            fault === 'reverse installation failure' &&
            this === nativePCs[1] &&
            description.type === 'answer'
          )
            throw Error('Could not install the verified answer')
          await super.setRemoteDescription({ type: description.type, sdp })
        }
        async addIceCandidate(candidate?: RTCIceCandidateInit | null) {
          if (!candidate?.candidate) return super.addIceCandidate(candidate ?? undefined)
          const key = iceKey(this.remoteDescription?.sdp ?? '')
          const line = nativeCandidate('a=' + candidate.candidate, key)
          if (fault === 'reject extra family' && line.includes(' ::1 ')) {
            rejected++
            throw Error('No usable IPv6 interface')
          }
          const { sdpMid, sdpMLineIndex, usernameFragment } = candidate
          await super.addIceCandidate({ candidate: line.slice(2), sdpMid, sdpMLineIndex, usernameFragment })
        }
      }

      // Measure the actual player output. A radio interruption may detach
      // and reattach one track. Voice disconnects the old source first, so
      // the analyser never mixes it with a second copy of the same signal.
      const audioPath = '/src/media/audio.ts'
      const { Voice, audioDefaults }: typeof import('../../src/media/audio') = await import(audioPath)
      const voice = new Voice({ ...audioDefaults, muted: true }, () => violations.push('playout error'))
      await voice.open()
      const context = voice['ctx']
      const outgoing = context.createMediaStreamDestination()
      // Match Voice's mono microphone, including the teammate Opus encoder.
      outgoing.channelCount = 1
      const tone = context.createOscillator()
      // Distinct tones land on exact FFT bins 16 and 32 for a 2048-point FFT.
      const host = name === 'Host'
      tone.frequency.value = host ? 375 : 750
      tone.connect(outgoing)
      tone.start()
      const track = outgoing.stream.getAudioTracks()[0]
      const spectrum = context.createAnalyser()
      spectrum.fftSize = 2048
      spectrum.smoothingTimeConstant = 0
      voice['master'].connect(spectrum)
      let speaker = ''
      const packets: { id: string; bytes: number[] }[] = []
      // Redirect just the test origin to the loopback service. Before the
      // client's own verification, independently audit each incoming packet and
      // replay its predecessor to exercise stale answer and offer handling.
      let supportsTurn = false
      let guestCode = ''
      const rounds: Array<{
        round: number
        turn: boolean
        candidates: number
        independentV6: boolean
        type: string
        call: string
        previous?: string
        key: string
        ice: string
      }> = []
      // A single poll can span several rounds. Snapshot the verified incoming
      // descriptions at the actual credential request, before any reply.
      const relayRequestRounds: number[][] = []
      const recordRelayRequest = () => relayRequestRounds.push(rounds.map((r) => r.round))
      let sessions = 0
      let disconnect: (() => void) | undefined
      let noAnswers = false
      if (signal) {
        window.WebSocket = class extends WebSocket {
          private mesh = false
          constructor(url: string | URL) {
            const numbers = service && String(url) === new URL('/numbers', server).href
            if (!numbers && String(url) !== server) throw Error('Unexpected signaling endpoint')
            super(numbers ? new URL('/numbers', signal!) : signal!)
            if (numbers) return
            sessions++
            disconnect = () => this.close()
          }
          send(data: string) {
            if (service && /^[a-f0-9]{64}$/.test(data)) return super.send(data)
            if (service) {
              const { type } = JSON.parse(data)
              if (type === 'turn') recordRelayRequest()
              if (type === 'meshApprove') meshTurn.approvals++
              if (type === 'meshTurn') {
                this.mesh = true
                meshTurn.requests++
              }
            }
            super.send(data)
          }
          set onmessage(receive: ((event: MessageEvent) => void) | null) {
            let previous: MessageEvent | undefined
            super.onmessage = async (event) => {
              const msg = JSON.parse(event.data)
              if (service && (msg.type === 'created' || msg.type === 'joined'))
                supportsTurn = msg.guestTurn === true
              if (service && msg.type === 'turn') {
                if (this.mesh) meshTurn.grants++
                const entry = msg.iceServers?.[0]
                if (String(entry?.urls) !== service.turnUrl || !entry.username || !entry.credential)
                  throw Error('Expected isolated TURN credentials')
                // An unconfigured WS invitation must only accept TURN at the
                // signaling IP. Substitute that IP here, then map it back to
                // loopback immediately before the native ICE constructor.
                if (plain) {
                  entry.urls = [service.turnUrl.replace('127.0.0.1', new URL(server).hostname)]
                  event = new MessageEvent('message', { data: JSON.stringify(msg) })
                }
                granted = { urls: String(entry.urls), username: entry.username, credential: entry.credential }
              }
              if (msg.type === 'signal') {
                const box = await mailbox(host ? room.state.code : guestCode)
                const packet = await box.open(msg.data)
                if (/^(retry|full|denied):/.test(packet)) return receive?.(event)
                if (packet.startsWith('ice:')) {
                  await authorizeSupplement(packet)
                  // Duplicates never add the same candidate twice.
                  receive?.(event)
                  return receive?.(event)
                }
                const signed = await authorize(packet)
                rounds.push({
                  type: signed.type,
                  round: signed.round!,
                  turn: !!signed.turn,
                  candidates: candidates(signed.sdp).length,
                  independentV6: !!signed.ipv6,
                  previous: signed.previous,
                  call: signed.call,
                  key: signed.key,
                  ice: iceKey(signed.sdp),
                })
                if (
                  signed.type === 'answer' &&
                  ((fault === 'late initial reply' && signed.round === 1) ||
                    (fault === 'late reverse reply' && signed.round === 2))
                ) {
                  delayed = () => receive?.(event)
                  return
                }
                if (fault === 'late during credentials' && signed.type === 'answer' && signed.round !== 1) {
                  delayed = () => receive?.(event)
                  return
                }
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
        {
          signalTicket: ticket,
          stun: configured.map((e) => e.url),
          turn:
            fault === 'late during credentials'
              ? async () => {
                  recordRelayRequest()
                  await new Promise<void>((resolve) => {
                    releaseCredentials = resolve
                  })
                  return []
                }
              : relay
                ? async () => {
                    recordRelayRequest()
                    return [relay]
                  }
                : (!service && fault === 'unavailable relay') ||
                    fault === 'slow handshake' ||
                    fault === 'network restored'
                  ? async () => {
                      recordRelayRequest()
                      return [{ urls: 'turn:127.0.0.1:3478', username: 'fixture', credential: 'fixture' }]
                    }
                  : undefined,
          localIPv6: nativeURL ? async () => nativeURL : undefined,
          server: signal && (host || configuredCenter) ? server : '',
          ...(configuredCenter && { center: configuredCenter, directory: 'node' as const }),
          lan: '',
          track,
        },
        () => {},
        (id, remoteTrack) => {
          speaker = remoteTrack ? id : ''
          voice.remote(id, remoteTrack)
        },
        (id, bytes) => packets.push({ id, bytes: Array.from(bytes) }),
      )
      // Upgrades are signed inside the still-live room channel. Audit them
      // against the same allow-list independently from the application.
      if (relay || service || teammates.length) {
        const read = room['packet'].bind(room)
        room['packet'] = async (mode, text) => {
          if (mode === 'mesh') await authorize(text)
          return read(mode, text)
        }
        const receiveProbe = room['receiveProbe'].bind(room)
        room['receiveProbe'] = async (prior, text) => {
          if (text.startsWith('ice:')) {
            if (!prior.active || !prior.turn || room['links'].get(prior.peer) !== prior)
              throw Error('Probe update outside the active TURN channel')
            await authorizeSupplement(text, prior.call)
          }
          return receiveProbe(prior, text)
        }
      }
      return {
        room,
        ticket,
        packets,
        verify,
        violations,
        rounds,
        supplements: () => supplements,
        localChecks: () => localChecks,
        rejected: () => rejected,
        delayed: () => delayed?.(),
        supportsTurn: () => supportsTurn,
        meshTurn,
        audible: (id: string) => voice.level(id) > 0.1,
        relayRequestRounds,
        relayRequests: () => relayRequestRounds.length,
        releaseCredentials: () => releaseCredentials?.(),
        directHandshake: () => [...room['pending']].some((path) => path.directHandshake),
        sessions: () => sessions,
        disconnect: () => disconnect?.(),
        async joinLink(code: string, password: string, dropAnswers = false) {
          noAnswers = dropAnswers
          guestCode = code
          const invite = plain ? new URL(server).host : new URL('/', server.replace(/^wss:/, 'https:')).href
          await room.join(invite + '#' + code, password)
        },
        async joinApproved(invite: { url: string; code: string }, password: string) {
          if (invite.url !== server) throw Error('Unexpected approved server')
          guestCode = invite.code
          await room.join(invite.url + '#' + invite.code, password)
        },
        signedIPv6Port: () => signedIPv6Port,
        openTransports: () => nativePCs.filter((pc) => pc.connectionState !== 'closed').length,
        originalWon: () => activePC() === nativePCs[0],
        pooled: () => nativePCs[0]?.getConfiguration().iceCandidatePoolSize,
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
        async selected(id?: string) {
          const pc = id ? room['links'].get(id)?.pc : activePC()
          if (!pc) return null
          const stats = await pc.getStats()
          const transport = [...stats.values()].find(
            (row) => row.type === 'transport' && row.selectedCandidatePairId,
          )
          if (!transport) return null
          const pair = stats.get(transport.selectedCandidatePairId)
          if (!pair || !stats.has(pair.localCandidateId) || !stats.has(pair.remoteCandidateId)) return null
          const endpoint = (id: string) => {
            const { candidateType, port, address, relayProtocol } = stats.get(id)
            return { candidateType, port, address, ...(relayProtocol && { relayProtocol }) }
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
          voice.close()
        },
      }
    },
    {
      name,
      local: local.endpoint,
      remote: remote.endpoint,
      teammates: teammates.map((n) => n.endpoint),
      local6: local6?.endpoint,
      remote6: remote6?.endpoint,
      signal: typeof signal === 'string' ? signal : signal?.signal,
      service:
        typeof signal === 'object'
          ? { signal: signal.signal, publicUrl: signal.publicUrl, turnUrl: signal.turnUrl }
          : undefined,
      fault,
      relay,
    },
  )
}
