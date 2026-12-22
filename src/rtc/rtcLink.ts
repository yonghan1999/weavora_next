import { NativeVoiceStats, VoiceHealth, type NativeVoiceSample } from '../media/voiceHealth'
import { t } from '../i18n'
import type { IPFamily, InviteStatus, Member, Network } from '../contract'
import { nonce } from './rtcIdentity'
import type { CandidateUpdates } from './rtcCandidates'
import { Kind } from '../relay/relaySwitch'
import { defaultVoiceQuality, voiceLimit, type VoiceQuality } from '../media/voiceQuality'
import { Transport, withoutCandidates } from './rtcTransport'
import {
  addressFamily,
  hasPublicCandidate,
  candidateSummary,
  internetSDP,
  rankedServers,
} from '../network/stun'

// Per-destination Opus limits in bits/s. Fixed presets start at their
// ceiling. Auto ramps up after clean receiver reports.
const voiceRates = [
  16_000, 24_000, 32_000, 48_000, 64_000, 80_000, 96_000, 128_000, 160_000, 192_000, 256_000,
]
const standardCeiling = voiceRates.indexOf(80_000)
const voiceIndex = (limit: number) =>
  Math.max(
    0,
    voiceRates.findLastIndex((rate) => rate <= limit),
  )
const ipv6WaitMs = 2500
const automaticFamilyWaitMs = 180
const primaryRetryMs = 1500
// Only the offerer chooses the transport. On the ordered DTLS channel
// this marker precedes hello, and both sides discard the unused sockets.
const selected = 'weavora/path/1'

export class Link {
  private primary: Transport
  private v6?: Transport
  private choosing?: 'offerer' | 'answerer'
  private fallback?: () => void
  private fallbackTimer?: number
  ipv6SDP?: string
  updates?: CandidateUpdates
  onOpen?: () => void
  onClose?: () => void
  onMessage?: (event: MessageEvent) => void
  onGame?: (event: MessageEvent) => void
  onState?: () => void
  onRelay?: (data: ArrayBuffer, fast: boolean) => void
  call = nonce()
  round?: 1 | 2 | 3
  previous?: string
  retry?: () => void
  peer = ''
  key = ''
  expires = Date.now() + 600_000
  inviteStatus?: InviteStatus
  guestFirst = false
  mesh = false
  remoteNoDiscovery = false
  fastMesh = false
  probeFor?: string
  manualDeadline?: number
  localCandidates = candidateSummary('')
  remoteCandidates = candidateSummary('')
  iceConnected = false
  channelOpened = false
  answerAccepted = false
  active = false
  closed = false
  private timer?: number
  private packets = 0
  private lost = 0
  private voiceRateIndex = 0
  private voiceCeiling = 0
  private appliedVoiceIndex = -1
  private voiceUpdate = Promise.resolve()
  private lastFeedback = -1
  outgoingBitrate?: number
  private lastReport = -1
  // Local equality check only. Candidate identifiers stay out of traces and rosters.
  selectedPairId?: string
  private readonly inbound = new NativeVoiceStats()
  readonly voiceHealth = new VoiceHealth()
  voiceSample?: NativeVoiceSample
  private statsRequest?: Promise<Awaited<ReturnType<Link['readStats']>>>
  selected?: {
    relay: number
    prflx: number
    srflx: number
    host: number
    udp?: number
    tcp?: number
    tls?: number
    txBytes?: number
    rxBytes?: number
    videoFrames?: number
    freezes?: number
    concealed?: number
    gaps?: number
    bufferMs?: number
  }
  private hadCleanReport = false

  constructor(
    private stun: string[],
    private internet = false,
    private servers: RTCIceServer[] = [],
    private localIPv6?: Network['localIPv6'],
    prewarm = false,
  ) {
    this.primary = this.transport(prewarm)
  }

  get turn() {
    return this.servers.length > 0
  }

  get pc() {
    return this.primary.pc
  }
  get probePending() {
    return !!this.probeFor && this.primary.gatheringAtDescription
  }
  get control() {
    return this.primary.control
  }
  get game() {
    return this.primary.game
  }
  get file() {
    return this.primary.file
  }
  get screen() {
    return this.primary.screen
  }
  get video() {
    return this.primary.video
  }
  get screenAudio() {
    return this.primary.screenAudio
  }
  private get audio() {
    return this.primary.audio
  }

  private transport(prewarm = false, stun = this.stun) {
    const path = new Transport(stun, this.servers, prewarm)
    const { pc, control, game } = path
    const live = () => !this.closed && (path === this.primary || path === this.v6)
    const open = () => {
      if (!live() || this.channelOpened) return
      this.updates?.stop()
      this.updates = undefined
      this.cancelFallback()
      if (path === this.v6) {
        const old = this.primary
        this.primary = path
        this.v6 = undefined
        old.close()
      } else this.dropIPv6()
      this.choosing = undefined
      this.ipv6SDP = undefined
      this.channelOpened = true
      this.retry = undefined
      this.iceConnected = true
      if (game.readyState === 'closing' || game.readyState === 'closed') return this.onClose?.()
      this.onOpen?.()
    }
    control.onopen = () => {
      if (!live() || this.choosing === 'answerer') return
      if (this.choosing === 'offerer') {
        try {
          control.send(selected)
        } catch {
          return this.onClose?.()
        }
      }
      open()
    }
    control.onmessage = (event) => {
      if (!live()) return
      if (this.choosing === 'answerer') {
        if (event.data === selected && control.readyState === 'open') open()
        return
      }
      if (path === this.primary && this.channelOpened) this.onMessage?.(event)
    }
    // An individual SCTP stream can close while ICE and room control remain
    // healthy. The negotiated game stream cannot reopen on its own. Use the
    // same bounded recovery as a control failure, only on the selected path.
    game.onclose = () => {
      if (live() && path === this.primary && this.channelOpened) this.onClose?.()
    }
    game.onmessage = (event) => {
      if (live() && path === this.primary && this.channelOpened) this.onGame?.(event)
    }
    for (const channel of [path.relay, path.relayFast]) {
      channel.onmessage = ({ data }) => {
        if (live() && path === this.primary && this.active && data instanceof ArrayBuffer)
          this.onRelay?.(data, channel === path.relayFast)
      }
    }
    control.onclose = () => {
      if (!live()) return
      if (path === this.v6) this.fallback?.()
      else if (!this.choosing) this.onClose?.()
    }
    pc.oniceconnectionstatechange = () => {
      if (live() && ['connected', 'completed'].includes(pc.iceConnectionState)) this.iceConnected = true
    }
    pc.onconnectionstatechange = () => {
      if (!live()) return
      if (path === this.v6) {
        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') this.fallback?.()
        return
      }
      // While waiting for the authenticated selection, a failed backup
      // must not tear down the primary attempt (or vice versa).
      if (!this.choosing) this.onState?.()
    }
    return path
  }

  private dropIPv6() {
    const unused = this.v6
    this.v6 = undefined
    this.ipv6SDP = undefined
    unused?.close()
  }
  private cancelFallback() {
    clearTimeout(this.fallbackTimer)
    this.fallback = undefined
  }
  private get incrementalMesh() {
    return this.mesh && this.fastMesh && this.internet && !this.turn
  }
  private scheduleFallback(start: () => Promise<void>, delay = ipv6WaitMs) {
    if (this.round || this.incrementalMesh) delay = Math.min(delay, automaticFamilyWaitMs)
    if (this.closed || this.channelOpened) return
    const run = () => {
      if (this.closed || this.channelOpened || this.fallback !== run) return
      this.cancelFallback()
      // A fallback only adds options. A rejected extra family or socket
      // cannot revoke checks already in progress on the preferred path.
      void start().catch(() => {})
    }
    this.fallback = run
    this.fallbackTimer = window.setTimeout(run, delay)
  }

  // A validated ICE pair can be negotiating DTLS or the control channel.
  // Only live state counts; a failed IPv6 probe may have connected earlier.
  get directHandshake() {
    return (
      !this.turn &&
      !this.closed &&
      !this.channelOpened &&
      [this.primary, this.v6].some(
        (path) =>
          path &&
          ['connected', 'completed'].includes(path.pc.iceConnectionState) &&
          !['failed', 'closed'].includes(path.pc.connectionState),
      )
    )
  }

  get waitingForIce() {
    return (
      !this.iceConnected &&
      !this.channelOpened &&
      this.control.readyState === 'connecting' &&
      (this.pc.sctp?.transport?.state ?? 'new') === 'new'
    )
  }

  clearTimeout() {
    clearTimeout(this.timer)
  }
  timeout(ms: number, expired: () => void) {
    clearTimeout(this.timer)
    if (!this.closed) this.timer = window.setTimeout(expired, ms)
  }

  // The first automatic offer doesn't know the peer's families. Don't spend
  // the next IPv4 mapping on an IPv6-only probe. Hostnames can resolve to
  // either family, so without a literal IPv6 server or the desktop helper
  // use the primary's signed candidates for both families instead.
  private ipv6ProbeServers(discover?: Network['localIPv6']) {
    if (this.round !== 1) return this.stun
    const servers = rankedServers(this.stun).filter(
      (url) => addressFamily(/^stun:\[([a-f\d:]+)\](?::\d+)?$/.exec(url)?.[1]) === 'IPv6',
    )
    return servers.length || discover ? servers : undefined
  }

  async describe(offer?: string, ipv6?: string | null, allowEmpty = false) {
    if (offer) this.remoteCandidates = candidateSummary(offer, this.turn)
    const remote = this.remoteCandidates.families
    const hold = this.internet && !this.turn && offer && remote.length === 2
    const discover =
      this.internet && !this.turn && this.stun.length && (this.round || this.mesh)
        ? this.localIPv6
        : undefined
    const sdp = await this.primary.describe(
      hold ? withoutCandidates(offer) : offer,
      remote.length === 1 ? remote[0] : undefined,
      allowEmpty,
      discover,
      (!!this.round && !this.turn && this.round < 3) || this.incrementalMesh,
    )
    this.localCandidates = candidateSummary(sdp, this.turn)
    this.inviteStatus = this.primary.status
    const local = this.localCandidates.families
    const dual = this.internet && !this.turn && local.length === 2

    // A manual answer can sit in a messenger for many seconds. Isolate
    // IPv6 on separate ICE credentials so a peer-reflexive IPv4 check
    // cannot win before the offerer has even pasted the answer.
    const probe = dual && (offer ? ipv6 : remote.length !== 1) && this.ipv6ProbeServers(discover)
    if (probe) {
      try {
        const path = (this.v6 = this.transport(false, probe))
        const extra = await path.describe(
          ipv6 ? internetSDP(ipv6, 'IPv6') : undefined,
          'IPv6',
          false,
          discover,
          !!this.round || this.incrementalMesh,
        )
        if (hasPublicCandidate(extra, false, 'IPv6')) this.ipv6SDP = internetSDP(extra, 'IPv6')
        else this.dropIPv6()
      } catch {
        this.dropIPv6()
        if (this.closed) throw Error(t('连接已取消'))
      }
    }
    if (hold) {
      if (this.ipv6SDP) {
        this.choosing = 'answerer'
        // A firewall can block just the second socket. Try IPv4 next,
        // then the original IPv6 endpoint if neither path has opened.
        this.scheduleFallback(() => this.addByPreference(offer, 'IPv4', primaryRetryMs))
      } else if (local.length) {
        await this.addByPreference(offer, dual ? 'IPv6' : local[0])
      } else {
        // With no public mapping, allow one-sided peer-reflexive checks.
        await this.primary.add(offer)
      }
    }
    return sdp
  }

  // A phone may let a PC send IPv6 without STUN finding a public IPv6
  // mapping. Try the known common family first, then let ICE discover a
  // peer-reflexive route to the other signed address on this same socket.
  private async addByPreference(sdp: string, first: IPFamily, delay = ipv6WaitMs) {
    const second = first === 'IPv6' ? 'IPv4' : 'IPv6'
    try {
      await this.primary.add(sdp, first)
    } catch {
      if (!this.closed && !this.channelOpened) await this.primary.add(sdp, second)
      return
    }
    this.scheduleFallback(() => this.primary.add(sdp, second), delay)
  }

  async accept(sdp: string, ipv6?: string | null) {
    const local = this.localCandidates.families
    const remote = this.remoteCandidates.families
    const main = (answer: string) => this.primary.pc.setRemoteDescription({ type: 'answer', sdp: answer })
    if (this.turn) return main(sdp)
    if (this.v6 && ipv6) {
      this.choosing = 'offerer'
      // A slow IPv6 handshake may be our only working route. Give it
      // a head start and retire the unused path only after one opens.
      this.scheduleFallback(async () => {
        await main(withoutCandidates(sdp))
        if (!this.closed && !this.channelOpened) await this.addByPreference(sdp, 'IPv4', primaryRetryMs)
      })
      try {
        await this.v6.pc.setRemoteDescription({ type: 'answer', sdp: internetSDP(ipv6, 'IPv6') })
      } catch {
        this.fallback?.()
      }
      return
    }
    this.dropIPv6()
    if (this.internet && remote.length === 2 && local.length) {
      await main(withoutCandidates(sdp))
      await this.addByPreference(sdp, local.length === 2 ? 'IPv6' : local[0])
    } else await main(sdp)
  }

  enable(track: MediaStreamTrack, quality: VoiceQuality = defaultVoiceQuality, peers = 1) {
    clearTimeout(this.timer)
    this.active = true
    this.voiceCeiling = this.turn ? voiceIndex(64_000) : voiceIndex(voiceLimit(quality, peers))
    this.voiceRateIndex =
      quality === 'auto' ? Math.min(this.voiceCeiling, voiceIndex(64_000)) : this.voiceCeiling
    this.voiceUpdate = this.audio.sender
      .replaceTrack(track)
      .then(() => this.bitrate(this.voiceRateIndex, true))
    return this.voiceUpdate
  }
  get remoteTrack() {
    return this.audio.receiver.track
  }

  setVoiceLimit(limit: number) {
    this.voiceCeiling = voiceIndex(this.turn ? Math.min(64_000, limit) : limit)
    // A lower ceiling applies immediately. A higher ceiling never undoes a
    // recent loss reduction, even if the user switches presets repeatedly.
    if (this.voiceRateIndex > this.voiceCeiling) this.requestVoiceRate(this.voiceCeiling)
  }

  private requestVoiceRate(index: number) {
    this.voiceRateIndex = index
    // One sender transaction at a time across replaceTrack, settings and
    // receiver reports. Always use the most recent request when a write ends.
    this.voiceUpdate = this.voiceUpdate
      .then(() => {
        if (!this.closed && this.voiceRateIndex !== this.appliedVoiceIndex)
          return this.bitrate(this.voiceRateIndex)
      })
      .catch(() => {}) // Retry a rejected change on fresh receiver feedback.
  }

  private async bitrate(index: number, prioritize = false) {
    const sender = this.audio.sender
    const params = sender.getParameters()
    const encoding = params.encodings[0]
    if (!encoding || this.closed) return
    encoding.maxBitrate = voiceRates[index]
    // Favor speech over screen video on the same peer connection. OS/network
    // support for packet priority varies, so keep the rate cap independent.
    if (prioritize) {
      encoding.priority = 'high'
      encoding.networkPriority = 'high'
    }
    try {
      await sender.setParameters(params)
      this.appliedVoiceIndex = index
    } catch (error) {
      if (!prioritize) throw error
      await this.bitrate(index)
    }
  }

  private adaptVoice(timestamp: number, fractionLost: number) {
    // getStats() can return the same remote RTCP report for several polls.
    // React to each once. A local receive loss does not describe the uplink.
    if (!Number.isFinite(timestamp) || timestamp <= this.lastFeedback || this.closed) return
    this.lastFeedback = timestamp
    let next = this.voiceRateIndex
    const clean = fractionLost < 0.015
    // Reserve rates above 80 kbit/s for clean links. On substantial loss, skip
    // those steps so recovery to 64/48 kbit/s still takes just one report.
    if (fractionLost > 0.05)
      next = Math.max(0, Math.min(next, standardCeiling) - (fractionLost > 0.1 ? 2 : 1))
    else if (!clean && next > standardCeiling) next--
    else if (clean && this.hadCleanReport) next = Math.min(this.voiceCeiling, next + 1)
    this.hadCleanReport = clean
    if (next !== this.voiceRateIndex || next !== this.appliedVoiceIndex) this.requestVoiceRate(next)
  }
  stats() {
    // Coalesce overlapping UI and diagnostics polls, and never let a stuck
    // browser report hold up unrelated peers or relay liveness checks.
    return (this.statsRequest ??= this.readStats().finally(() => {
      this.statsRequest = undefined
    }))
  }
  private async readStats() {
    const pc = this.pc
    const report = await pc.getStats()
    if (this.closed || pc !== this.pc) throw Error()
    let ping: number | undefined,
      loss: number | undefined,
      path: Member['path'],
      family: Member['family'],
      jitter: number | undefined
    const transport = [...report.values()].find(
      (row) => row.type === 'transport' && row.selectedCandidatePairId,
    )
    const pair = transport && report.get(transport.selectedCandidatePairId)
    if (Number.isFinite(pair?.timestamp)) {
      if (pair.timestamp < this.lastReport) throw Error()
      this.lastReport = pair.timestamp
    }
    this.voiceSample = undefined
    this.outgoingBitrate = undefined
    this.selected = undefined
    if (pair?.state === 'succeeded') {
      this.selectedPairId = transport.selectedCandidatePairId
      if (Number.isFinite(pair.availableOutgoingBitrate) && pair.availableOutgoingBitrate > 0)
        this.outgoingBitrate = pair.availableOutgoingBitrate
      const endpoints = [pair.remoteCandidateId, pair.localCandidateId].map((id) => report.get(id))
      const types = endpoints.map((row) => row?.candidateType)
      const count = (type: string) => types.filter((value) => value === type).length
      const protocol = endpoints[1]?.relayProtocol
      this.selected = {
        relay: count('relay'),
        prflx: count('prflx'),
        srflx: count('srflx'),
        host: count('host'),
        udp: protocol === 'udp' ? 1 : undefined,
        tcp: protocol === 'tcp' ? 1 : undefined,
        tls: protocol === 'tls' ? 1 : undefined,
        txBytes: pair.bytesSent,
        rxBytes: pair.bytesReceived,
      }
      family = endpoints.map((row) => addressFamily(row?.address ?? row?.ip)).find(Boolean)
      if (types.every((type) => type === 'host')) path = 'direct'
      else if (types.some((type) => type === 'srflx' || type === 'prflx')) path = 'nat'
    }
    report.forEach((row) => {
      if (
        row.type === 'candidate-pair' &&
        (pair ? row.id === pair.id : row.nominated) &&
        row.state === 'succeeded' &&
        Number.isFinite(row.currentRoundTripTime)
      )
        ping = Math.round(row.currentRoundTripTime * 1000)
      const mid = row.mid ?? (row.localId ? report.get(row.localId)?.mid : undefined)
      if (mid != null && this.screenAudio.mid === mid) return
      if (this.selected && row.type === 'inbound-rtp' && row.kind === 'video') {
        this.selected.videoFrames = row.framesDecoded
        this.selected.freezes = row.freezeCount
      }
      if (row.type === 'inbound-rtp' && row.kind === 'audio') {
        const sample = this.inbound.sample(row, {
          generation: this.call,
          track: this.remoteTrack,
          mid: this.audio.mid,
          rttMs: ping,
        })
        if (sample) this.voiceSample = sample
        if (this.selected && sample) {
          this.selected.concealed = sample.concealedSamples
          this.selected.gaps = sample.concealmentEvents
          this.selected.bufferMs = sample.jitterBufferMs
        }
        if (Number.isFinite(row.jitter) && row.jitter >= 0) jitter = Math.round(row.jitter * 1000)
        const lost = Math.max(0, row.packetsLost - this.lost)
        const count = row.packetsReceived - this.packets + lost
        if (count > 0) loss = Math.max(loss ?? 0, Math.round((lost / count) * 1000) / 10)
        this.packets = row.packetsReceived
        this.lost = row.packetsLost
      }
      if (row.type === 'remote-inbound-rtp' && row.kind === 'audio' && Number.isFinite(row.fractionLost)) {
        loss = Math.max(loss ?? 0, Math.round(row.fractionLost * 1000) / 10)
        this.adaptVoice(row.timestamp, row.fractionLost)
      }
    })
    return { ping, loss, path: this.turn ? ('turn' as const) : path, family, jitter }
  }

  // A working TURN connection may still carry room control, files, and
  // sharing while speech is routed over an authenticated teammate instead.
  routeAudio(track: MediaStreamTrack | null) {
    this.voiceUpdate = this.voiceUpdate
      .catch(() => {})
      .then(async () => {
        if (this.closed || !this.active || this.audio.sender.track === track) return
        await this.audio.sender.replaceTrack(track)
        if (track && !this.closed) await this.bitrate(this.voiceRateIndex, true)
      })
    return this.voiceUpdate
  }

  get relayQueue() {
    return Math.max(
      this.primary.relayFast.bufferedAmount / (96 * 1024),
      this.primary.relay.bufferedAmount / (256 * 1024),
    )
  }
  sendRelay(data: Uint8Array, fast: boolean) {
    const channel = fast ? this.primary.relayFast : this.primary.relay
    if (
      !this.active ||
      this.turn ||
      this.closed ||
      channel.readyState !== 'open' ||
      channel.bufferedAmount + data.length > (fast ? ((data[0] & 31) === Kind.game ? 84 : 96) : 256) * 1024
    )
      return false
    try {
      channel.send(new Uint8Array(data))
      return true
    } catch {
      return false
    }
  }

  send(packet: object) {
    if (this.closed || this.control.readyState !== 'open' || this.control.bufferedAmount > 512 * 1024)
      return false
    try {
      this.control.send(JSON.stringify(packet))
      return true
    } catch {
      return false
    }
  }
  retire(release: () => void) {
    this.active = false
    this.onState = this.onMessage = this.onGame = undefined
    this.onClose = release
    this.timeout(2500, release)
    void this.audio.sender.replaceTrack(null).catch(release)
  }
  close() {
    clearTimeout(this.timer)
    this.updates?.stop()
    this.updates = undefined
    this.closed = true
    this.retry = undefined
    this.cancelFallback()
    this.dropIPv6()
    this.primary.close()
  }
}
