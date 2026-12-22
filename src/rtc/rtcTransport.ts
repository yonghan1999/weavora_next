import { t } from '../i18n'
import type { IPFamily, InviteStatus, Network } from '../contract'
import {
  candidateSummary,
  gatheringMs,
  hasPublicCandidate,
  internetSDP,
  publicIP,
  rankedServers,
} from '../network/stun'

// Wait for both families on an unknown peer. Allow a slow IPv6 response
// after IPv4, while still bounding the delay of an unresponsive STUN node.
function gather(
  pc: RTCPeerConnection,
  signal: AbortSignal,
  useStun: boolean,
  target?: IPFamily,
  incremental = false,
  relay = false,
) {
  if (signal.aborted || pc.iceGatheringState === 'complete') return
  return new Promise<void>((resolve) => {
    // An automatic offer can send late addresses on the existing signed
    // channel. Avoid two full slow-STUN timeouts before starting checks.
    const limit = window.setTimeout(done, incremental ? 120 : useStun ? gatheringMs : 5500)
    let grace: number | undefined
    function check() {
      if (pc.iceGatheringState === 'complete') return done()
      const sdp = pc.localDescription?.sdp ?? ''
      if (incremental && candidateSummary(sdp).families.length === 2) return done()
      const v6 = hasPublicCandidate(sdp, false, 'IPv6')
      const v4 = hasPublicCandidate(sdp, true, 'IPv4')
      if (grace !== undefined) return
      if (relay) {
        // A blocked secondary transport must not hold up a usable allocation.
        if (candidateSummary(sdp, true).families.length) grace = window.setTimeout(done, 100)
        return
      }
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
  screenAudio!: RTCRtpTransceiver
  status?: InviteStatus
  // Snapshot together with the first SDP, before a second transport or a
  // signature can yield long enough for gathering to finish.
  gatheringAtDescription = false
  private useStun: boolean
  private abort = new AbortController()

  constructor(
    stun: string[],
    private turn: RTCIceServer[] = [],
    prewarm = false,
  ) {
    const urls = rankedServers(stun)
    this.useStun = urls.length > 0 || turn.length > 0
    if (urls.some((url) => !url.startsWith('stun:'))) throw Error(t('联机辅助设置有误，请重新开启联机辅助。'))
    try {
      this.pc = new RTCPeerConnection({
        bundlePolicy: 'max-bundle',
        ...(prewarm && !turn.length && urls.length && { iceCandidatePoolSize: 1 }),
        iceServers: turn.length ? turn : urls.map((url) => ({ urls: url })),
        ...(turn.length && { iceTransportPolicy: 'relay' as const }),
      })
    } catch {
      throw Error(t('无法开始联机，请检查网络或更新系统组件。'))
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

  // Ask the authenticated desktop bridge for a short-lived endpoint on
  // this PC only. The browser must discover its own socket via STUN. Never
  // turn the helper port or a guessed interface address into a candidate.
  private async discoverIPv6(load: NonNullable<Network['localIPv6']>) {
    try {
      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(450)])
      const url = await load(signal)
      if (signal.aborted || !url) return
      const match = /^stun:\[([a-f\d:]+)\]:([1-9]\d{0,4})$/.exec(url)
      if (!match || Number(match[2]) > 65535 || !publicIP(match[1])?.includes(':')) return
      const config = this.pc.getConfiguration()
      this.pc.setConfiguration({ ...config, iceServers: [{ urls: url }, ...(config.iceServers ?? [])] })
      this.useStun = true
    } catch {
      // Keep the original configuration on unsupported or offline devices.
    }
  }

  async describe(
    offer?: string,
    target?: IPFamily,
    allowEmpty = false,
    discover?: Network['localIPv6'],
    incremental = false,
  ) {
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
    // A dedicated empty audio sender isolates shared sound from mic gain,
    // muting, voice activity detection, and sender bitrate adaptation.
    this.screenAudio = offer
      ? pc.getTransceivers().filter((t) => t.receiver.track.kind === 'audio')[1]
      : pc.addTransceiver('audio', { direction: 'sendrecv' })
    if (!this.audio || !this.video || !this.screenAudio || pc.getTransceivers().length !== 3)
      throw Error(t('语音或画面连接失败，请双方使用同一版本重新邀请'))
    this.audio.direction = this.video.direction = this.screenAudio.direction = 'sendrecv'
    // A single WebRTC baseline codec keeps manual invitations compact.
    const video = RTCRtpReceiver.getCapabilities('video')?.codecs.filter((c) =>
      ['video/vp8', 'video/rtx'].includes(c.mimeType.toLowerCase()),
    )
    if (video?.some((c) => c.mimeType.toLowerCase() === 'video/vp8')) this.video.setCodecPreferences(video)
    const opus = RTCRtpReceiver.getCapabilities('audio')?.codecs.filter(
      (c) => c.mimeType.toLowerCase() === 'audio/opus',
    )
    if (opus?.length) {
      this.audio.setCodecPreferences(opus)
      this.screenAudio.setCodecPreferences(opus)
    }
    let failed = false
    const onError = () => {
      failed = true
    }
    pc.addEventListener('icecandidateerror', onError)
    try {
      // Link gates discovery on the user's STUN setting. For a dedicated
      // IPv6 probe the validated local helper may be its only STUN server.
      if (discover && !this.turn.length) await this.discoverIPv6(discover)
      await pc.setLocalDescription(offer ? await pc.createAnswer() : await pc.createOffer())
      await gather(pc, this.abort.signal, this.useStun, target, incremental, !!this.turn.length)
    } finally {
      pc.removeEventListener('icecandidateerror', onError)
    }
    if (this.abort.signal.aborted) throw Error(t('连接已取消'))
    const sdp = pc.localDescription!.sdp
    // Some managed networks expose no host addresses. A signed first
    // exchange still authenticates the peers for the following TURN round.
    // A slow first interface can still publish its signed mapping after
    // the short automatic gathering window. Only fail a finished search.
    const gathering = incremental && pc.iceGatheringState !== 'complete'
    this.gatheringAtDescription = gathering && !/^a=end-of-candidates\r?$/m.test(sdp)
    if (!allowEmpty && !gathering && !sdp.includes('a=candidate:'))
      throw Error(t('未检测到可用网络，请检查网卡及网络权限'))
    if (candidateSummary(sdp, !!this.turn.length).families.length) this.status = 'public'
    else if (this.turn.length) throw Error(t('备用线路暂时不可用。'))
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
    if (!results.some((r) => r.status === 'fulfilled')) throw Error(t('无法添加远端连接地址'))
  }

  close() {
    this.abort.abort()
    this.pc.close()
  }
}
