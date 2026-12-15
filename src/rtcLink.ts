import { nonce } from './rtcIdentity'

const measured = new Map<string, number>()
function endpoints(stun: string[]) {
  return [...new Set(stun.map((s) => s.trim().replace(/^stun:/i, 'stun:')).filter(Boolean))].slice(0, 6)
}
export function diagnose(stun: string[], signal?: AbortSignal) {
  return Promise.all(
    endpoints(stun).map(async (url) => {
      const ms = await new Promise<number | null>((resolve) => {
        const start = performance.now()
        let pc: RTCPeerConnection | undefined
        const abort = () => finish(null)
        const finish = (time: number | null) => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
          pc?.close()
          resolve(time)
        }
        const timer = window.setTimeout(() => finish(null), 4500)
        if (signal?.aborted) return abort()
        signal?.addEventListener('abort', abort)
        try {
          if (!url.startsWith('stun:')) throw Error()
          pc = new RTCPeerConnection({ iceServers: [{ urls: url }] })
          pc.onicecandidate = ({ candidate }) => {
            if (candidate?.type === 'srflx') finish(Math.round(performance.now() - start))
            else if (!candidate) finish(null)
          }
          pc.createDataChannel('probe')
          pc.setLocalDescription().catch(() => finish(null))
        } catch {
          finish(null)
        }
      })
      if (!signal?.aborted) measured.set(url, ms ?? Infinity)
      return { url, ms }
    }),
  )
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
  active = false
  closed = false
  private timer?: number
  private abort = new AbortController()
  private packets = 0
  private lost = 0
  private cap = 48000

  constructor(stun: string[]) {
    const urls = endpoints(stun).sort((a, b) => (measured.get(a) ?? 1e5) - (measured.get(b) ?? 1e5))
    if (urls.some((url) => !url.startsWith('stun:'))) throw Error('仅支持 stun: 开头的 STUN 地址')
    try {
      this.pc = new RTCPeerConnection({
        bundlePolicy: 'max-bundle',
        iceServers: urls.map((url) => ({ urls: url })),
      })
    } catch {
      throw Error('无法初始化 WebRTC，请检查 STUN 设置或更新 WebView2')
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

  clearTimeout() {
    clearTimeout(this.timer)
  }
  timeout(ms: number, expired: () => void) {
    clearTimeout(this.timer)
    if (!this.closed) this.timer = window.setTimeout(expired, ms)
  }

  async describe(offer?: string) {
    const pc = this.pc
    if (offer) await pc.setRemoteDescription({ type: 'offer', sdp: offer })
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
    await pc.setLocalDescription(offer ? await pc.createAnswer() : await pc.createOffer())
    if (!this.closed && pc.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(done, 4000)
        const check = () => {
          if (pc.iceGatheringState === 'complete') done()
        }
        const abort = this.abort
        function done() {
          clearTimeout(timer)
          pc.removeEventListener('icegatheringstatechange', check)
          abort.signal.removeEventListener('abort', done)
          resolve()
        }
        pc.addEventListener('icegatheringstatechange', check)
        abort.signal.addEventListener('abort', done)
      })
    }
    if (this.closed) throw Error('连接已取消')
    const sdp = pc.localDescription!.sdp
    if (!sdp.includes('a=candidate:')) throw Error('未检测到可用网络，请检查网卡及网络权限')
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
    let ping: number | undefined, loss: number | undefined
    report.forEach((row) => {
      if (
        row.type === 'candidate-pair' &&
        row.nominated &&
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
    return { ping, loss }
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
