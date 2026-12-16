import type { IPFamily, InviteStatus } from './contract'
import { candidateSummary, gatheringMs, hasPublicCandidate, internetSDP, rankedServers } from './stun'

// Wait for both families on an unknown peer. Allow a slow IPv6 response
// after IPv4, while still bounding the delay of an unresponsive STUN node.
function gather(pc: RTCPeerConnection, signal: AbortSignal, useStun: boolean, target?: IPFamily) {
  if (signal.aborted || pc.iceGatheringState === 'complete') return
  return new Promise<void>((resolve) => {
    const limit = window.setTimeout(done, useStun ? gatheringMs : 5500)
    let grace: number | undefined
    function check() {
      if (pc.iceGatheringState === 'complete') return done()
      const sdp = pc.localDescription?.sdp ?? ''
      const v6 = hasPublicCandidate(sdp, false, 'IPv6')
      const v4 = hasPublicCandidate(sdp, true, 'IPv4')
      if (grace !== undefined) return
      if (target === 'IPv6') {
        if (v6) grace = window.setTimeout(done, 350)
      } else if (v4) {
        grace = window.setTimeout(done, target === 'IPv4' || v6 ? 1800 : 4000)
      }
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

// Apply only candidates from the verified SDP. When an offer has both
// families, the answerer first needs local gathering to choose a family.
export function withoutCandidates(sdp: string) {
  return sdp
    .split(/\r?\n/)
    .filter((line) => !/^a=(candidate:|end-of-candidates)/.test(line))
    .join('\r\n')
}

export class Transport {
  readonly pc: RTCPeerConnection
  readonly control: RTCDataChannel
  readonly game: RTCDataChannel
  readonly relay: RTCDataChannel
  readonly relayFast: RTCDataChannel
  readonly file: RTCDataChannel
  readonly screen: RTCDataChannel
  video!: RTCRtpTransceiver
  audio!: RTCRtpTransceiver
  status?: InviteStatus
  private readonly useStun: boolean
  private abort = new AbortController()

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
      throw Error('无法开始联机，请检查网络设置或更新 WebView2')
    }

    this.control = this.pc.createDataChannel('room', { negotiated: true, id: 0 })
    this.game = this.pc.createDataChannel('ip', {
      negotiated: true,
      id: 2,
      ordered: false,
      maxRetransmits: 0,
    })
    this.game.binaryType = 'arraybuffer'
    this.relay = this.pc.createDataChannel('relay', { negotiated: true, id: 4 })
    this.relayFast = this.pc.createDataChannel('relay-fast', {
      negotiated: true,
      id: 6,
      ordered: false,
      maxRetransmits: 0,
    })
    this.file = this.pc.createDataChannel('file', { negotiated: true, id: 8 })
    this.screen = this.pc.createDataChannel('screen', { negotiated: true, id: 10 })
    this.file.binaryType = this.relay.binaryType = this.relayFast.binaryType = 'arraybuffer'
  }

  async describe(offer?: string, target?: IPFamily) {
    const pc = this.pc
    if (offer) await pc.setRemoteDescription({ type: 'offer', sdp: offer })
    // Reuse the transceiver created by a remote offer. Adding a second
    // one leaves the answerer's microphone on an unnegotiated media section.
    this.audio = offer
      ? pc.getTransceivers().find((t) => t.receiver.track.kind === 'audio')!
      : pc.addTransceiver('audio', { direction: 'sendrecv' })
    // Reserve an empty video sender during the signed exchange. Sharing then
    // needs neither another ICE round nor access to a microphone or camera.
    this.video = offer
      ? pc.getTransceivers().find((t) => t.receiver.track.kind === 'video')!
      : pc.addTransceiver('video', { direction: 'sendrecv' })
    if (!this.audio || !this.video || pc.getTransceivers().length !== 2)
      throw Error('语音或画面连接失败，请双方使用同一版本重新邀请')
    this.audio.direction = this.video.direction = 'sendrecv'
    // A single WebRTC baseline codec keeps manual invitations compact.
    const video = RTCRtpReceiver.getCapabilities('video')?.codecs.filter((c) =>
      ['video/vp8', 'video/rtx'].includes(c.mimeType.toLowerCase()),
    )
    if (video?.some((c) => c.mimeType.toLowerCase() === 'video/vp8')) this.video.setCodecPreferences(video)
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
      await gather(pc, this.abort.signal, this.useStun, target)
    } finally {
      pc.removeEventListener('icecandidateerror', onError)
    }
    if (this.abort.signal.aborted) throw Error('连接已取消')
    const sdp = pc.localDescription!.sdp
    if (!sdp.includes('a=candidate:')) throw Error('未检测到可用网络，请检查网卡及网络权限')
    if (candidateSummary(sdp).families.length) this.status = 'public'
    else if (!this.useStun) this.status = 'off'
    else if (/^a=candidate:.* typ srflx\b/m.test(sdp)) this.status = 'private'
    else if (pc.iceGatheringState !== 'complete') this.status = 'timeout'
    else this.status = failed ? 'unreachable' : 'no-mapping'
    return sdp
  }

  async add(sdp: string, family?: IPFamily) {
    let sdpMLineIndex = -1
    const pending: Promise<void>[] = []
    for (const line of internetSDP(sdp, family).split('\r\n')) {
      if (line.startsWith('m=')) sdpMLineIndex++
      if (sdpMLineIndex >= 0 && line.startsWith('a=candidate:'))
        pending.push(this.pc.addIceCandidate({ sdpMLineIndex, candidate: line.slice(2) }))
    }
    // One unusable interface must not invalidate the rest of this family.
    const results = await Promise.allSettled(pending)
    if (!results.some((r) => r.status === 'fulfilled')) throw Error('无法添加远端连接地址')
  }

  close() {
    this.abort.abort()
    this.pc.close()
  }
}
