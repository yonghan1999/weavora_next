import type { InviteStatus, Member } from './contract'
import { nonce } from './rtcIdentity'
import { Transport, withoutCandidates } from './rtcTransport'
import { addressFamily, hasPublicCandidate, candidateSummary, internetSDP } from './stun'

const ipv6WaitMs = 2500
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
  private cap = 48000

  constructor(
    private stun: string[],
    private internet = false,
  ) {
    this.primary = this.transport()
  }

  get pc() {
    return this.primary.pc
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
  private get audio() {
    return this.primary.audio
  }

  private transport() {
    const path = new Transport(this.stun)
    const { pc, control, game } = path
    const live = () => !this.closed && (path === this.primary || path === this.v6)
    const open = () => {
      if (!live() || this.channelOpened) return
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
  private scheduleIPv4(start: () => Promise<void>) {
    const run = () => {
      if (this.closed || this.channelOpened || this.fallback !== run) return
      this.cancelFallback()
      void start().catch(() => {
        if (!this.closed && !this.channelOpened && !this.choosing) this.onClose?.()
      })
    }
    this.fallback = run
    this.fallbackTimer = window.setTimeout(run, ipv6WaitMs)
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

  async describe(offer?: string, ipv6?: string | null) {
    if (offer) this.remoteCandidates = candidateSummary(offer)
    const remote = this.remoteCandidates.families
    const hold = this.internet && offer && remote.length === 2
    const sdp = await this.primary.describe(
      hold ? withoutCandidates(offer) : offer,
      remote.length === 1 ? remote[0] : undefined,
    )
    this.localCandidates = candidateSummary(sdp)
    this.inviteStatus = this.primary.status
    const local = this.localCandidates.families
    const dual = this.internet && local.length === 2

    // A manual answer can sit in a messenger for many seconds. Isolate
    // IPv6 on separate ICE credentials so a peer-reflexive IPv4 check
    // cannot win before the offerer has even pasted the answer.
    if (dual && (offer ? ipv6 : remote.length !== 1)) {
      try {
        const path = (this.v6 = this.transport())
        const extra = await path.describe(ipv6 ? internetSDP(ipv6, 'IPv6') : undefined, 'IPv6')
        if (hasPublicCandidate(extra, false, 'IPv6')) this.ipv6SDP = internetSDP(extra, 'IPv6')
        else this.dropIPv6()
      } catch {
        this.dropIPv6()
        if (this.closed) throw Error('连接已取消')
      }
    }
    if (hold) {
      if (this.ipv6SDP) {
        this.choosing = 'answerer'
        // The answerer can prepare a NAT mapping while the answer is being
        // copied. The offerer will not start IPv4 until IPv6 times out.
        this.scheduleIPv4(() => this.primary.add(offer, 'IPv4'))
      } else if (dual) {
        await this.addByPreference(offer)
      } else {
        // With no public mapping, allow one-sided peer-reflexive checks.
        await this.primary.add(offer, local[0])
      }
    }
    return sdp
  }

  // A second socket can fail to gather its own IPv6 mapping. When both
  // peers are dual-stack and one signs ipv6: null, keep IPv6 first on
  // the primary socket, then add its IPv4 candidates after the same delay.
  private async addByPreference(sdp: string) {
    try {
      await this.primary.add(sdp, 'IPv6')
    } catch {
      if (!this.closed) await this.primary.add(sdp, 'IPv4')
      return
    }
    this.scheduleIPv4(() => this.primary.add(sdp, 'IPv4'))
  }

  async accept(sdp: string, ipv6?: string | null) {
    const local = this.localCandidates.families
    const remote = this.remoteCandidates.families
    const main = (answer: string) => this.primary.pc.setRemoteDescription({ type: 'answer', sdp: answer })
    if (this.v6 && ipv6) {
      this.choosing = 'offerer'
      // A slow IPv6 handshake may be our only working route. Give it
      // a head start and retire the unused path only after one opens.
      this.scheduleIPv4(() => main(internetSDP(sdp, 'IPv4')))
      try {
        await this.v6.pc.setRemoteDescription({ type: 'answer', sdp: internetSDP(ipv6, 'IPv6') })
      } catch {
        this.fallback?.()
      }
      return
    }
    this.dropIPv6()
    if (this.internet && remote.length === 2 && local.length === 2) {
      await main(withoutCandidates(sdp))
      await this.addByPreference(sdp)
    } else if (this.internet && remote.length === 2 && local.length === 1) {
      await main(internetSDP(sdp, local[0]))
    } else await main(sdp)
  }

  enable(track: MediaStreamTrack) {
    clearTimeout(this.timer)
    this.active = true
    return this.audio.sender.replaceTrack(track).then(() => this.bitrate(this.cap))
  }
  get remoteTrack() {
    return this.audio.receiver.track
  }

  private async bitrate(value: number) {
    const sender = this.audio.sender
    const params = sender.getParameters()
    if (params.encodings[0]) {
      params.encodings[0].maxBitrate = value
      await sender.setParameters(params)
      this.cap = value
    }
  }
  async stats() {
    const report = await this.pc.getStats()
    let ping: number | undefined, loss: number | undefined, path: Member['path'], family: Member['family']
    const transport = [...report.values()].find(
      (row) => row.type === 'transport' && row.selectedCandidatePairId,
    )
    const pair = transport && report.get(transport.selectedCandidatePairId)
    if (pair?.state === 'succeeded') {
      const endpoints = [pair.remoteCandidateId, pair.localCandidateId].map((id) => report.get(id))
      const types = endpoints.map((row) => row?.candidateType)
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
      if (row.type === 'inbound-rtp' && row.kind === 'audio') {
        const lost = Math.max(0, row.packetsLost - this.lost)
        const count = row.packetsReceived - this.packets + lost
        if (count > 0) loss = Math.max(loss ?? 0, Math.round((lost / count) * 1000) / 10)
        this.packets = row.packetsReceived
        this.lost = row.packetsLost
      }
      if (row.type === 'remote-inbound-rtp' && row.kind === 'audio' && Number.isFinite(row.fractionLost)) {
        loss = Math.max(loss ?? 0, Math.round(row.fractionLost * 1000) / 10)
        const target =
          row.fractionLost > 0.05
            ? Math.max(16000, this.cap - 8000)
            : row.fractionLost < 0.015
              ? Math.min(48000, this.cap + 4000)
              : this.cap
        if (target !== this.cap) void this.bitrate(target).catch(() => {})
      }
    })
    return { ping, loss, path, family }
  }

  sendRelay(data: Uint8Array, fast: boolean) {
    const channel = fast ? this.primary.relayFast : this.primary.relay
    if (
      !this.active ||
      this.closed ||
      channel.readyState !== 'open' ||
      channel.bufferedAmount + data.length > (fast ? 96 : 256) * 1024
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
  close() {
    clearTimeout(this.timer)
    this.closed = true
    this.retry = undefined
    this.cancelFallback()
    this.dropIPv6()
    this.primary.close()
  }
}
