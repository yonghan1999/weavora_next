import type { InviteStatus, Member } from './contract'
import { nonce } from './rtcIdentity'
import { gatheringMs, rankedServers, hasPublicCandidate, candidateSummary } from './stun'

function gather(pc: RTCPeerConnection, signal: AbortSignal, useStun: boolean, family: 'IPv4' | 'IPv6') {
  if (signal.aborted || pc.iceGatheringState === 'complete') return
  return new Promise<void>((resolve) => {
    const limit = window.setTimeout(done, useStun ? gatheringMs : 5500)
    let grace: number | undefined
    function check() {
      if (pc.iceGatheringState === 'complete') return done()
      // An early IPv6 mapping can precede the IPv4 route needed by the
      // other player. Only shorten gathering after a compatible mapping.
      if (grace === undefined && hasPublicCandidate(pc.localDescription?.sdp ?? '', true, family))
        grace = window.setTimeout(done, 1800)
    }
    function done() {
      clearTimeout(limit)
      clearTimeout(grace)
      pc.removeEventListener('icegatheringstatechange', check)
      pc.removeEventListener('icecandidate', check)
      signal.removeEventListener('abort', done)
      resolve()
    }
    pc.addEventListener('icegatheringstatechange', check)
    pc.addEventListener('icecandidate', check)
    signal.addEventListener('abort', done)
    check()
  })
}

export class Link {
  readonly pc: RTCPeerConnection
  readonly control: RTCDataChannel
  readonly game: RTCDataChannel
  private audio!: RTCRtpTransceiver
  call = nonce()
  peer = ''
  key = ''
  expires = Date.now() + 600_000
  inviteStatus?: InviteStatus
  guestFirst = false
  manualDeadline?: number
  localCandidates = candidateSummary('')
  remoteCandidates = candidateSummary('')
  iceConnected = false
  channelOpened = false
  private readonly useStun: boolean
  active = false
  closed = false
  private timer?: number
  private abort = new AbortController()
  private packets = 0
  private lost = 0
  private cap = 48000

  constructor(stun: string[]) {
    const urls = rankedServers(stun)
    this.useStun = urls.length > 0
    if (urls.some((url) => !url.startsWith('stun:'))) throw Error('仅支持 stun: 开头的 STUN 地址')
    try {
      this.pc = new RTCPeerConnection({
        bundlePolicy: 'max-bundle',
        iceServers: urls.map((url) => ({ urls: url })),
      })
    } catch {
      throw Error('无法初始化 WebRTC，请检查 STUN 设置或更新 WebView2')
    }

    this.pc.oniceconnectionstatechange = () => {
      if (['connected', 'completed'].includes(this.pc.iceConnectionState)) this.iceConnected = true
    }
    this.control = this.pc.createDataChannel('room', { negotiated: true, id: 0 })
    this.game = this.pc.createDataChannel('ip', {
      negotiated: true,
      id: 2,
      ordered: false,
      maxRetransmits: 0,
    })
    this.game.binaryType = 'arraybuffer'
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

  async describe(offer?: string) {
    const pc = this.pc
    if (offer) {
      this.remoteCandidates = candidateSummary(offer)
      await pc.setRemoteDescription({ type: 'offer', sdp: offer })
    }
    // Reuse the transceiver created by a remote offer. Adding a second
    // one leaves the answerer's microphone on an unnegotiated media section.
    this.audio = offer
      ? pc.getTransceivers().find((t) => t.receiver.track.kind === 'audio')!
      : pc.addTransceiver('audio', { direction: 'sendrecv' })
    if (!this.audio || pc.getTransceivers().length !== 1) throw Error('语音协商参数无效')
    this.audio.direction = 'sendrecv'
    const opus = RTCRtpReceiver.getCapabilities('audio')?.codecs.filter(
      (c) => c.mimeType.toLowerCase() === 'audio/opus',
    )
    if (opus?.length) this.audio.setCodecPreferences(opus)
    let failed = false
    const onError = () => {
      failed = true
    }
    pc.addEventListener('icecandidateerror', onError)
    try {
      await pc.setLocalDescription(offer ? await pc.createAnswer() : await pc.createOffer())
      const families = this.remoteCandidates.families
      const ipv6Only = families.length === 1 && families[0] === 'IPv6'
      await gather(pc, this.abort.signal, this.useStun, ipv6Only ? 'IPv6' : 'IPv4')
    } finally {
      pc.removeEventListener('icecandidateerror', onError)
    }
    if (this.closed) throw Error('连接已取消')
    const sdp = pc.localDescription!.sdp
    if (!sdp.includes('a=candidate:')) throw Error('未检测到可用网络，请检查网卡及网络权限')
    this.localCandidates = candidateSummary(sdp)
    if (this.localCandidates.families.length) this.inviteStatus = 'public'
    else if (!this.useStun) this.inviteStatus = 'off'
    else if (/^a=candidate:.* typ srflx\b/m.test(sdp)) this.inviteStatus = 'private'
    else if (pc.iceGatheringState !== 'complete') this.inviteStatus = 'timeout'
    else this.inviteStatus = failed ? 'unreachable' : 'no-mapping'
    return sdp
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
    let ping: number | undefined, loss: number | undefined, path: Member['path']
    const transport = [...report.values()].find(
      (row) => row.type === 'transport' && row.selectedCandidatePairId,
    )
    const pair = transport && report.get(transport.selectedCandidatePairId)
    if (pair?.state === 'succeeded') {
      const types = [pair.localCandidateId, pair.remoteCandidateId].map((id) => report.get(id)?.candidateType)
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
        if (count > 0) loss = Math.round((lost / count) * 1000) / 10
        this.packets = row.packetsReceived
        this.lost = row.packetsLost
      }
      if (row.type === 'remote-inbound-rtp' && row.kind === 'audio' && Number.isFinite(row.fractionLost)) {
        const target =
          row.fractionLost > 0.05
            ? Math.max(16000, this.cap - 8000)
            : row.fractionLost < 0.015
              ? Math.min(48000, this.cap + 4000)
              : this.cap
        if (target !== this.cap) void this.bitrate(target).catch(() => {})
      }
    })
    return { ping, loss, path }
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
    this.abort.abort()
    this.pc.close()
  }
}
