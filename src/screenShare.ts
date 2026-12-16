import { nonce } from './rtcIdentity'
import { Budget } from './relaySwitch'

// Video bitrate limits in bits/s, per recipient and across all invited peers.
export const screenQualities = {
  '480p15': { width: 854, height: 480, fps: 15, bitrate: 800_000, total: 2_000_000 },
  '720p15': { width: 1280, height: 720, fps: 15, bitrate: 1_500_000, total: 4_000_000 },
  '720p30': { width: 1280, height: 720, fps: 30, bitrate: 3_000_000, total: 8_000_000 },
  '1080p30': { width: 1920, height: 1080, fps: 30, bitrate: 6_000_000, total: 12_000_000 },
} as const
export type ScreenQuality = keyof typeof screenQualities
export const defaultScreenQuality: ScreenQuality = '720p15'

function constraints(quality: ScreenQuality) {
  const { width, height, fps } = screenQualities[quality]
  return { width: { max: width }, height: { max: height }, frameRate: { ideal: fps, max: fps } }
}

function captureScale(track: MediaStreamTrack, quality: ScreenQuality) {
  const { width, height } = screenQualities[quality]
  const source = track.getSettings()
  return Math.max(1, (source.width ?? 0) / width, (source.height ?? 0) / height)
}

export interface ScreenState {
  picking: boolean
  quality: ScreenQuality
  adjusting: boolean
  local?: MediaStreamTrack
  audience: string[]
  viewers: string[]
  available: string[]
  watching?: { peer: string; track: MediaStreamTrack }
  error?: string
}

type Peer = {
  id: string
  channel: RTCDataChannel
  video: RTCRtpTransceiver
  offer?: string
  viewing: boolean
  revision: number
  setup?: Promise<void>
  scale?: number
}

function signal(p: Peer, action: 'offer' | 'stop' | 'watch' | 'leave', token: string) {
  if (p.channel.readyState !== 'open' || p.channel.bufferedAmount > 4096) return false
  try {
    p.channel.send(action + ' ' + token)
    return true
  } catch {
    return false
  }
}

// Each share is bound both to a fresh nonce and to the exact set of
// authenticated direct connections chosen before opening the OS picker.
export class ScreenShare {
  private peers = new Map<string, Peer>()
  private audience = new Set<Peer>()
  private session?: string
  private invited = 0
  private quality: ScreenQuality = defaultScreenQuality
  private adjusting = false
  private local?: MediaStreamTrack
  private resizeTimer?: number
  private watching?: Peer
  private closed = false
  private error?: string

  constructor(private changed: (state: ScreenState) => void) {}

  private publish() {
    if (this.closed) return
    this.changed({
      picking: !!this.session && !this.local,
      quality: this.quality,
      adjusting: this.adjusting,
      local: this.local,
      audience: [...this.audience].map((p) => p.id),
      viewers: [...this.audience].filter((p) => p.viewing).map((p) => p.id),
      available: [...this.peers.values()].filter((p) => p.offer).map((p) => p.id),
      watching: this.watching && {
        peer: this.watching.id,
        track: this.watching.video.receiver.track,
      },
      error: this.error,
    })
  }

  attach(id: string, channel: RTCDataChannel, video: RTCRtpTransceiver) {
    if (this.closed) return
    this.detach(id)
    const peer: Peer = { id, channel, video, viewing: false, revision: 0 }
    this.peers.set(id, peer)
    const budget = new Budget(20)
    channel.onmessage = ({ data }) => {
      if (this.peers.get(id) !== peer) return
      if (!budget.take(1, 5)) return this.detach(id)
      if (typeof data !== 'string' || data.length > 32) return
      const message = /^(offer|stop|watch|leave) ([\w-]{22})$/.exec(data)
      if (!message) return
      const [, action, token] = message
      if (action === 'offer' || action === 'stop') {
        if (action === 'stop' ? token !== peer.offer : token === peer.offer) return
        if (this.watching === peer) this.watching = undefined
        peer.offer = action === 'offer' ? token : undefined
        this.publish()
      } else if (this.local && token === this.session && this.audience.has(peer)) {
        if (action === 'watch' && !peer.viewing) this.sendVideo(peer, token)
        else if (action === 'leave' && peer.viewing) {
          this.disconnectVideo(peer)
          this.publish()
        }
      }
    }
    channel.onclose = channel.onerror = () => {
      if (this.peers.get(id) === peer) this.detach(id)
    }
  }

  detach(id: string) {
    const peer = this.peers.get(id)
    if (!peer) return
    this.peers.delete(id)
    peer.channel.onmessage = peer.channel.onclose = peer.channel.onerror = null
    if (this.watching === peer) this.unwatch()
    if (this.audience.delete(peer)) {
      if (this.local && this.session) signal(peer, 'stop', this.session)
      this.disconnectVideo(peer)
      if (!this.audience.size) return this.stop()
    }
    this.publish()
  }

  async start(ids: string[], quality: ScreenQuality = defaultScreenQuality) {
    if (this.closed || this.session) throw Error('请先结束当前共享')
    if (!navigator.mediaDevices?.getDisplayMedia) throw Error('当前环境无法共享屏幕，请更新 WebView2')
    if (!ids.length) throw Error('请先选择要共享给的队友')
    const recipients = ids.map((id) => {
      const peer = this.peers.get(id)
      if (!peer || peer.channel.readyState !== 'open') throw Error('队友尚未直连，请稍后再试')
      return peer
    })
    this.error = undefined
    const token = (this.session = nonce())
    this.audience = new Set(recipients)
    // Keep the same per-viewer limit even if some invitees leave later.
    this.invited = this.audience.size
    this.quality = quality
    this.publish()

    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: constraints(quality),
        audio: false,
      })
      const [track] = stream.getVideoTracks()
      for (const t of stream.getTracks()) if (t !== track) t.stop()
      // Leaving or cancelling while the native picker is open cannot itself
      // dismiss that picker. Never publish a track it returns after cancellation.
      if (this.session !== token) return track?.stop()
      if (!track || track.readyState !== 'live') throw Error()
      this.local = track
      track.contentHint = screenQualities[quality].fps === 30 ? 'motion' : 'detail'
      track.onended = () => {
        if (this.session === token) this.stop()
      }
      for (const peer of this.audience) {
        if (!signal(peer, 'offer', token)) this.audience.delete(peer)
      }
      if (!this.audience.size) throw Error()
      // Chromium may report the requested size when applyConstraints resolves,
      // then switch to the actual capture size once the next frames arrive.
      // A shared window can also resize while the local preview is closed.
      this.resizeTimer = window.setInterval(() => {
        if (this.session !== token || this.adjusting) return
        const scale = captureScale(track, this.quality)
        for (const peer of this.audience) {
          if (peer.viewing && peer.scale !== scale) void this.sendVideo(peer, token)
        }
      }, 500)
      this.publish()
    } catch (error) {
      stream?.getTracks().forEach((t) => t.stop())
      if (this.session !== token) return
      this.stop()
      if (error instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(error.name))
        throw Error('已取消共享或未获得屏幕录制权限')
      throw Error('共享屏幕失败，请检查系统权限和队友连接')
    }
  }

  async setQuality(quality: ScreenQuality) {
    const token = this.session
    const track = this.local
    if (!track || !token || this.adjusting || quality === this.quality) return
    this.adjusting = true
    this.publish()
    try {
      // Reuse the OS-approved source. An old operation must not retarget
      // a new share or reattach a viewer who left during applyConstraints.
      await track.applyConstraints(constraints(quality))
      if (this.session !== token) return
      this.quality = quality
      track.contentHint = screenQualities[quality].fps === 30 ? 'motion' : 'detail'
      await Promise.all([...this.audience].filter((p) => p.viewing).map((p) => this.sendVideo(p, token)))
    } catch {
      if (this.session === token) throw Error('无法调整共享画质，请停止共享后重新选择')
    } finally {
      if (this.session === token) {
        this.adjusting = false
        this.publish()
      }
    }
  }

  private sendVideo(peer: Peer, token: string) {
    const sender = peer.video.sender
    const revision = ++peer.revision
    const current = () => this.session === token && revision === peer.revision && this.audience.has(peer)
    if (!peer.viewing) {
      peer.viewing = true
      this.publish()
    }
    // Cap the aggregate video budget even if everyone watches at once.
    // Apply it before attaching the track. Never change the audio sender.
    const setup = async () => {
      if (!current() || !this.local) return
      const params = sender.getParameters()
      if (!params.encodings.length) throw Error()
      const { bitrate, total, fps } = screenQualities[this.quality]
      const encoding = params.encodings[0]
      encoding.maxBitrate = Math.min(bitrate, Math.floor(total / this.invited))
      encoding.maxFramerate = fps
      // Some capture sources ignore size constraints. Preserve their aspect ratio.
      peer.scale = captureScale(this.local, this.quality)
      encoding.scaleResolutionDownBy = peer.scale
      await sender.setParameters(params)
      if (current() && this.local && sender.track !== this.local) await sender.replaceTrack(this.local)
    }
    // Serialize setParameters across rapid stop/watch clicks on the same sender.
    peer.setup = (peer.setup ?? Promise.resolve()).then(setup).catch(() => {
      if (!current()) return
      this.audience.delete(peer)
      this.error = '部分队友无法接收画面，请停止后重试'
      signal(peer, 'stop', token)
      this.disconnectVideo(peer)
      if (this.audience.size) this.publish()
      else this.stop()
    })
    return peer.setup
  }

  private disconnectVideo(peer: Peer) {
    if (!peer.viewing) return
    ++peer.revision
    peer.viewing = false
    const track = this.local
    void peer.video.sender.replaceTrack(null).catch(() => {
      // If a sender cannot detach from a still-live link, end the capture.
      if (track && track === this.local && peer.video.sender.track === track) this.stop()
    })
  }

  stop() {
    const token = this.session
    if (!token) return
    clearInterval(this.resizeTimer)
    this.session = undefined
    this.adjusting = false
    if (this.local) {
      this.local.onended = null
      this.local.stop()
      this.local = undefined
      for (const peer of this.audience) {
        this.disconnectVideo(peer)
        signal(peer, 'stop', token)
      }
    }
    this.audience.clear()
    this.publish()
  }

  watch(id: string) {
    const peer = this.peers.get(id)
    if (!peer?.offer || peer.video.receiver.track.readyState !== 'live') throw Error('队友已停止共享')
    if (this.watching === peer) return
    this.unwatch()
    if (!signal(peer, 'watch', peer.offer)) throw Error('队友连接已中断')
    this.watching = peer
    this.publish()
  }

  unwatch() {
    const peer = this.watching
    if (!peer) return
    this.watching = undefined
    if (peer.offer) signal(peer, 'leave', peer.offer)
    this.publish()
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.stop()
    this.unwatch()
    for (const id of this.peers.keys()) this.detach(id)
  }
}
