import { t } from '../i18n'
import { nonce } from '../rtc/rtcIdentity'
import { Budget } from '../relay/relaySwitch'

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
  localAudio: boolean
  audience: string[]
  viewers: string[]
  available: string[]
  watching?: { peer: string; track: MediaStreamTrack; audio: boolean; muted: boolean }
  error?: string
}

type Peer = {
  id: string
  channel: RTCDataChannel
  video: RTCRtpTransceiver
  sound: RTCRtpTransceiver
  hasAudio: boolean
  turn: boolean
  offer?: string
  viewing: boolean
  revision: number
  // A planned change of path may keep the viewer UI alive, but media
  // waits for matching consent on the new authenticated channel.
  resuming?: boolean
  setup?: Promise<void>
  scale?: number
}

function signal(
  p: Peer,
  action: 'offer' | 'sound' | 'silent' | 'stop' | 'watch' | 'leave' | 'query' | 'empty',
  token: string,
) {
  if (p.channel.readyState !== 'open' || p.channel.bufferedAmount > 4096) return false
  try {
    p.channel.send(action + ' ' + token)
    return true
  } catch {
    return false
  }
}

// Each share is bound both to a fresh nonce and to the exact set of
// authenticated devices chosen before opening the OS picker. Only a live,
// signed change of path can keep the same share on a different transport.
export class ScreenShare {
  private peers = new Map<string, Peer>()
  private audience = new Set<Peer>()
  private session?: string
  private invited = 0
  private limit = Infinity
  demand() {
    if (!this.local || !this.invited) return 0
    const { bitrate, total } = screenQualities[this.quality]
    let sum = 0
    for (const peer of this.audience)
      if (peer.viewing)
        sum +=
          Math.min(peer.turn ? 600_000 : bitrate, total / this.invited) +
          (this.sound ? (peer.turn ? 48_000 : 96_000) : 0)
    return sum
  }
  setLimit(limit: number) {
    if (this.limit === limit) return
    this.limit = limit
    if (this.session && this.local)
      for (const peer of this.audience) if (peer.viewing) void this.sendVideo(peer, this.session)
  }
  private quality: ScreenQuality = defaultScreenQuality
  private adjusting = false
  private local?: MediaStreamTrack
  private sound?: MediaStreamTrack
  private muted = false
  private resizeTimer?: number
  private watching?: Peer
  private closed = false
  private error?: string

  constructor(
    private changed: (state: ScreenState) => void,
    private listen: (track: MediaStreamTrack | null) => void,
  ) {}

  private publish() {
    if (this.closed) return
    this.changed({
      picking: !!this.session && !this.local,
      quality: this.quality,
      adjusting: this.adjusting,
      local: this.local,
      localAudio: !!this.sound,
      audience: [...this.audience].map((p) => p.id),
      viewers: [...this.audience].filter((p) => p.viewing).map((p) => p.id),
      available: [...this.peers.values()].filter((p) => p.offer).map((p) => p.id),
      watching: this.watching && {
        peer: this.watching.id,
        track: this.watching.video.receiver.track,
        audio: this.watching.hasAudio,
        muted: this.muted,
      },
      error: this.error,
    })
  }

  attach(
    id: string,
    channel: RTCDataChannel,
    video: RTCRtpTransceiver,
    sound: RTCRtpTransceiver,
    turn = false,
    previous?: RTCDataChannel,
  ) {
    if (this.closed) return
    const old = this.peers.get(id)
    const moving = old && old.turn && !turn && previous === old.channel && previous.readyState === 'open'
    const peer: Peer = { id, channel, video, sound, turn, hasAudio: false, viewing: false, revision: 0 }
    if (moving) {
      old.channel.onmessage = old.channel.onclose = old.channel.onerror = null
      if (this.audience.delete(old)) {
        this.disconnectVideo(old)
        this.audience.add(peer)
      }
      peer.offer = old.offer
      if (this.watching === old) {
        this.watching = peer
        peer.resuming = true
        if (old.hasAudio) this.listen(null)
      }
    } else this.detach(id)
    this.peers.set(id, peer)
    // The ordered screen and room-control channels can open in either order.
    // Announce and ask once on both ends, so the last one to bind always
    // gets the current state even if the first announcement arrived early.
    const announce = () => {
      if (this.audience.has(peer) && this.local && this.session)
        return signal(peer, this.sound ? 'sound' : 'offer', this.session)
      return signal(peer, 'empty', nonce())
    }
    let queried = false
    const budget = new Budget(20)
    channel.onmessage = ({ data }) => {
      if (this.peers.get(id) !== peer) return
      if (!budget.take(1, 5)) return this.detach(id)
      if (typeof data !== 'string' || data.length > 32) return
      const message = /^(offer|sound|silent|stop|watch|leave|query|empty) ([\w-]{22})$/.exec(data)
      if (!message) return
      const [, action, token] = message
      if (action === 'query') {
        if (queried) return
        queried = true
        if (!announce()) this.detach(id)
      } else if (action === 'empty') {
        if (!peer.offer) return
        if (this.watching === peer) this.unwatch()
        peer.offer = undefined
        peer.hasAudio = false
        this.publish()
      } else if (action === 'silent') {
        if (token !== peer.offer || !peer.hasAudio) return
        peer.hasAudio = false
        if (this.watching === peer) this.listen(null)
        this.publish()
      } else if (action === 'offer' || action === 'sound' || action === 'stop') {
        if (action !== 'stop' && token === peer.offer && peer.resuming && this.watching === peer) {
          // Never transfer an old watch to another share, even from the
          // same sender. A stop or unwatch during the move wins.
          peer.resuming = false
          peer.hasAudio = action === 'sound'
          if (!signal(peer, 'watch', token)) return this.detach(id)
          if (peer.hasAudio && !this.muted) this.listen(peer.sound.receiver.track)
          this.publish()
          return
        }
        if (action === 'stop' ? token !== peer.offer : token === peer.offer) return
        if (this.watching === peer) this.unwatch()
        peer.offer = action === 'stop' ? undefined : token
        peer.hasAudio = action === 'sound'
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
    if (moving) {
      this.publish()
      const ready = () => {
        if (this.peers.get(id) !== peer) return
        if (!signal(peer, 'query', nonce()) || !announce()) this.detach(id)
      }
      if (channel.readyState === 'open') ready()
      else channel.addEventListener('open', ready, { once: true })
    }
  }

  busy(id: string) {
    const peer = this.peers.get(id)
    return !!peer && (this.watching === peer || this.audience.has(peer))
  }

  setTurn(id: string, turn: boolean) {
    const peer = this.peers.get(id)
    if (!peer || peer.turn === turn) return
    peer.turn = turn
    if (peer.viewing && this.session) void this.sendVideo(peer, this.session)
  }

  detach(id: string) {
    const peer = this.peers.get(id)
    if (!peer) return
    if (!this.closed && this.busy(id)) this.error = t('与队友的共享已断开，重新连接后请发起人再次共享。')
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

  async start(ids: string[], quality: ScreenQuality = defaultScreenQuality, shareAudio = false) {
    if (this.closed || this.session) throw Error(t('请先结束当前共享'))
    if (!navigator.mediaDevices?.getDisplayMedia) throw Error(t('暂时无法共享屏幕，请更新系统组件。'))
    if (!ids.length) throw Error(t('请先选择要共享给的队友'))
    const recipients = ids.map((id) => {
      const peer = this.peers.get(id)
      if (!peer || peer.channel.readyState !== 'open') throw Error(t('共享连接尚未就绪，请稍后重试'))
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
      // The OS picker must independently grant audio. Never substitute
      // getUserMedia or use another microphone when it grants video alone.
      const options = {
        video: constraints(quality),
        audio: shareAudio && {
          autoGainControl: false,
          restrictOwnAudio: true,
          suppressLocalAudioPlayback: false,
        },
        systemAudio: shareAudio ? 'include' : 'exclude',
      }
      stream = await navigator.mediaDevices.getDisplayMedia(options)
      if (this.session !== token) {
        stream.getTracks().forEach((track) => track.stop())
        return
      }
      const [track] = stream.getVideoTracks()
      if (!track || track.readyState !== 'live') throw Error()
      const sound = shareAudio ? stream.getAudioTracks().find((a) => a.readyState === 'live') : undefined
      for (const other of stream.getTracks()) if (other !== track && other !== sound) other.stop()
      this.local = track
      this.sound = sound
      if (sound) {
        sound.contentHint = 'music'
        sound.onended = () => {
          if (this.session === token) this.stopSound()
        }
      } else if (shareAudio) this.error = t('未取得系统声音，当前只共享画面。')
      track.contentHint = screenQualities[quality].fps === 30 ? 'motion' : 'detail'
      track.onended = () => {
        if (this.session === token) this.stop()
      }
      for (const peer of this.audience) {
        if (!signal(peer, sound ? 'sound' : 'offer', token)) {
          this.audience.delete(peer)
          this.error = t('部分队友无法接收画面，请停止后重试')
        }
      }
      if (!this.audience.size) throw Error()
      // Chromium may report the requested size when applyConstraints resolves,
      // then switch to the actual capture size once the next frames arrive.
      // A shared window can also resize while the local preview is closed.
      this.resizeTimer = window.setInterval(() => {
        if (this.session !== token || this.adjusting) return
        for (const peer of this.audience) {
          const scale = captureScale(track, peer.turn ? '480p15' : this.quality)
          if (peer.viewing && peer.scale !== scale) void this.sendVideo(peer, token)
        }
      }, 500)
      this.publish()
    } catch (error) {
      stream?.getTracks().forEach((t) => t.stop())
      if (this.session !== token) return
      this.stop()
      if (error instanceof DOMException && ['NotAllowedError', 'AbortError'].includes(error.name))
        throw Error(t('已取消共享或未获得屏幕录制权限'))
      throw Error(t('共享屏幕失败，请检查系统权限和队友连接'))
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
      if (this.session === token) throw Error(t('无法调整共享画质，请停止共享后重新选择'))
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
      if (Number.isFinite(this.limit))
        for (const other of this.audience)
          if (other !== peer && other.viewing) void this.sendVideo(other, token)
      this.publish()
    }
    // Cap the aggregate video budget even if everyone watches at once.
    // Apply it before attaching the track. Never change the microphone sender.
    const setup = async () => {
      if (!current() || !this.local) return
      const audioCap = this.sound ? (peer.turn ? 48_000 : 96_000) : 0
      const viewers = [...this.audience].filter((p) => p.viewing).length
      const share = Math.floor(this.limit / Math.max(1, viewers)) - audioCap
      if (share < 80_000) {
        peer.scale = captureScale(this.local, peer.turn ? '480p15' : this.quality)
        await Promise.all([sender.replaceTrack(null), peer.sound.sender.replaceTrack(null)])
        return
      }
      const params = sender.getParameters()
      if (!params.encodings.length) throw Error()
      const { bitrate, total, fps } = screenQualities[this.quality]
      // A relay cap belongs to the individual route. Preserve direct viewers'
      // quality and the original aggregate ceiling in a mixed room.
      const encoding = params.encodings[0]
      encoding.maxBitrate = Math.min(share, peer.turn ? 600_000 : bitrate, Math.floor(total / this.invited))
      encoding.maxFramerate = peer.turn ? 15 : fps
      // Some capture sources ignore size constraints. Preserve their aspect ratio.
      peer.scale = captureScale(this.local, peer.turn ? '480p15' : this.quality)
      encoding.scaleResolutionDownBy = peer.scale
      await sender.setParameters(params)
      if (current() && this.local && sender.track !== this.local) await sender.replaceTrack(this.local)
      // Screen sound has its own negotiated sender. Like video, it is
      // attached only after both explicit selection and a watch request.
      const audio = peer.sound.sender
      if (current() && this.sound) {
        const settings = audio.getParameters()
        settings.encodings[0].maxBitrate = peer.turn ? 48_000 : 96_000
        await audio.setParameters(settings)
        if (current() && this.sound && audio.track !== this.sound) await audio.replaceTrack(this.sound)
      }
    }
    // Serialize setParameters across rapid stop/watch clicks on the same sender.
    peer.setup = (peer.setup ?? Promise.resolve()).then(setup).catch(() => {
      if (!current()) return
      this.audience.delete(peer)
      this.error = t('部分队友无法接收画面，请停止后重试')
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
    const token = this.session
    if (token && Number.isFinite(this.limit))
      for (const other of this.audience) if (other.viewing) void this.sendVideo(other, token)
    for (const { sender } of [peer.video, peer.sound]) {
      void sender.replaceTrack(null).catch(() => {
        // Fail closed even if a previous replaceTrack was still pending.
        if (token && token === this.session) this.stop()
      })
    }
  }

  stopSound() {
    if (!this.sound || !this.session) return
    this.sound.onended = null
    this.sound.stop()
    this.sound = undefined
    for (const peer of this.audience) {
      if (peer.viewing) void peer.sound.sender.replaceTrack(null).catch(() => {})
      signal(peer, 'silent', this.session)
    }
    this.publish()
  }

  stop() {
    const token = this.session
    if (!token) return
    clearInterval(this.resizeTimer)
    this.session = undefined
    this.adjusting = false
    if (this.sound) {
      this.sound.onended = null
      this.sound.stop()
      this.sound = undefined
    }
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
    if (!peer?.offer || peer.video.receiver.track.readyState !== 'live') throw Error(t('队友已停止共享'))
    if (this.watching === peer) return
    this.unwatch()
    if (!signal(peer, 'watch', peer.offer)) throw Error(t('队友连接已中断'))
    this.error = undefined
    this.watching = peer
    this.muted = false
    if (peer.hasAudio) this.listen(peer.sound.receiver.track)
    this.publish()
  }

  muteSound(mute: boolean) {
    const peer = this.watching
    if (!peer?.hasAudio || mute === this.muted) return
    this.muted = mute
    this.listen(mute ? null : peer.sound.receiver.track)
    this.publish()
  }

  unwatch() {
    const peer = this.watching
    if (!peer) return
    this.watching = undefined
    peer.resuming = false
    if (peer.hasAudio) this.listen(null)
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
