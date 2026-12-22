import { watchVoice, notifyVoice } from './voiceHealth'
import modelUrl from '@micdrop/rnnoise/rnnoise.wasm?url'
import { t } from '../i18n'

export interface AudioPrefs {
  input: string
  output: string
  gain: number
  volume: number
  rawVoice: boolean
  noise: boolean
  strongNoise: boolean
  echo: boolean
  agc: boolean
  ptt: boolean
  muted: boolean
  deaf: boolean
}

export const audioDefaults: AudioPrefs = {
  input: '',
  output: '',
  gain: 100,
  volume: 80,
  rawVoice: false,
  noise: true,
  strongNoise: false,
  echo: true,
  agc: true,
  ptt: false,
  muted: false,
  deaf: false,
}

const ratio = (percent: number) => Math.max(0, Math.min(1, percent / 100))
// Raw voice is a temporary override. Keep the user's enhancement choices intact.
const noiseMode = (p: AudioPrefs) => (p.rawVoice || !p.noise ? 0 : p.strongNoise ? 2 : 1)

// Only the bundled RNNoise binary is needed. Share compiled code across
// contexts, never microphone samples or the model's per-stream state.
let model: Promise<WebAssembly.Module> | undefined
function loadModel() {
  return (model ??= fetch(modelUrl)
    .then(async (res) => {
      if (!res.ok) throw Error()
      return WebAssembly.compile(await res.arrayBuffer())
    })
    .catch((error) => {
      model = undefined
      throw error
    }))
}

class Meter {
  readonly node: AnalyserNode
  private readonly buffer = new Float32Array(2048)
  private until = 0

  constructor(ctx: AudioContext) {
    this.node = ctx.createAnalyser()
    this.node.fftSize = this.buffer.length
  }

  level() {
    this.node.getFloatTimeDomainData(this.buffer)
    let energy = 0
    for (let i = 0; i < this.buffer.length; i++) energy += this.buffer[i] ** 2
    const rms = Math.sqrt(energy / this.buffer.length)
    if (rms > 0.004) this.until = performance.now() + 230
    return Math.min(1, Math.sqrt(rms * 4))
  }

  speaking() {
    this.level()
    return performance.now() < this.until
  }
}

interface Peer {
  track: MediaStreamTrack
  meter: Meter
  gain: GainNode
  disconnect: () => void
}

// Disconnect inputs first. Closing a context with an active worklet can
// retain the entire graph in Chromium, even after its tracks have ended.
function stopProcessor(node?: AudioWorkletNode) {
  if (!node) return
  node.onprocessorerror = null
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timeout)
      node.port.onmessage = null
      node.port.close()
      node.disconnect()
      resolve()
    }
    // A crashed processor or interrupted device may never render again.
    const timeout = setTimeout(finish, 100)
    node.port.onmessage = ({ data }) => {
      if (data === 'stopped') finish()
    }
    node.port.postMessage('stop')
  })
}

// One stable outbound track is shared by all peer connections. Muting, testing,
// device changes and permission errors never require renegotiating the mesh.
export class Voice {
  private readonly ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
  private readonly send = this.ctx.createMediaStreamDestination()
  readonly track = this.send.stream.getAudioTracks()[0]
  private readonly trim = this.ctx.createGain()
  private readonly mix = this.ctx.createGain()
  private readonly workletReady: Promise<boolean>
  private readonly local = new Meter(this.ctx)
  private readonly master = this.ctx.createGain()
  private readonly monitor = this.ctx.createGain()
  private readonly uplink = this.ctx.createGain()
  private readonly peers = new Map<string, Peer>()
  private readonly candidates = new Map<string, Peer>()
  private readonly volumes = new Map<string, number>()
  private limiter?: AudioWorkletNode
  private gate?: AudioWorkletNode
  private gateSetup?: 'basic' | 'enhanced' | 'fallback'
  private prefs: AudioPrefs
  private readonly onError: (message: string) => void
  private input?: MediaStreamAudioSourceNode
  private request?: Promise<void>
  private revision = 0
  private room = false
  private missingDevice = false
  private held = false
  private testing = false
  private listenBack = false
  private toneUntil = 0
  private overloadUntil = 0
  private closed = false
  private sink = ''
  private switching = Promise.resolve()

  private reportedMuted = true
  constructor(
    prefs: AudioPrefs,
    onError: (message: string) => void,
    private reportMuted?: (muted: boolean) => void,
  ) {
    this.prefs = { ...prefs }
    this.onError = onError
    this.send.channelCount = 1
    this.track.contentHint = 'speech'
    this.trim.connect(this.local.node)
    this.local.node.connect(this.monitor).connect(this.mix)
    this.local.node.connect(this.uplink).connect(this.send)

    this.master.connect(this.ctx.destination)
    this.workletReady = this.prepareMix()
    this.controls()
    navigator.mediaDevices?.addEventListener('devicechange', this.deviceChange)
  }

  get available() {
    const track = this.input?.mediaStream.getAudioTracks()[0]
    return track?.readyState === 'live' && !track.muted
  }

  async devices() {
    const all = (await navigator.mediaDevices?.enumerateDevices().catch(() => [])) ?? []
    return {
      inputs: all.filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default'),
      outputs: all.filter((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default'),
    }
  }

  private async prepareMix() {
    // Listening must not require opening a microphone. Keep this mono mix
    // separate from the uplink even if the worklet cannot be loaded.
    const fallback = () => {
      if (this.closed) return
      this.mix.disconnect()
      void stopProcessor(this.limiter)
      this.limiter = undefined
      const compressor = this.ctx.createDynamicsCompressor()
      compressor.threshold.value = -6
      compressor.knee.value = 6
      compressor.ratio.value = 10
      this.mix.connect(compressor).connect(this.master)
    }
    try {
      await this.ctx.audioWorklet.addModule('/voice-processor.js')
      if (this.closed) return false
      const limiter = new AudioWorkletNode(this.ctx, 'voice-mix', {
        channelCount: 1,
        channelCountMode: 'explicit',
        outputChannelCount: [1],
      })
      this.limiter = limiter
      limiter.onprocessorerror = fallback
      this.mix.connect(limiter).connect(this.master)
      return true
    } catch {
      fallback()
      return false
    }
  }

  private async prepareGate(revision: number, denoise: boolean) {
    const available = await this.workletReady
    if (revision !== this.revision) return
    if (!available) {
      this.gateSetup = 'fallback'
      this.onError(t('自动语音激活不可用，将使用连续语音。仍可静音或按键说话。'))
      return
    }
    // A raw microphone only needs the basic gate. Upgrade it on the first
    // request for denoising, then reuse it even when toggling raw voice.
    const module = denoise ? await loadModel().catch(() => undefined) : undefined
    if (revision !== this.revision) return
    this.gateSetup = module ? 'enhanced' : denoise ? 'fallback' : 'basic'
    if (!module && denoise) {
      this.onError(t('增强降噪不可用，已切换到系统降噪。'))
      if (this.gate) return
    }
    try {
      const gate = new AudioWorkletNode(this.ctx, 'voice-gate', {
        channelCount: 1,
        channelCountMode: 'explicit',
        outputChannelCount: [1],
        processorOptions: { module },
      })
      // Reopen with system suppression and gain if the model fails after capture
      // started. Never retry when muted, closed or awaiting permission.
      const fallback = () => {
        const enhanced = this.gateSetup === 'enhanced'
        this.gateSetup = 'fallback'
        if (!enhanced || this.closed || !noiseMode(this.prefs)) return
        gate.parameters.get('leveling')?.setValueAtTime(0, this.ctx.currentTime)
        this.onError(t('增强降噪不可用，已切换到系统降噪。'))
        if (this.input && (!this.prefs.strongNoise || this.systemGain(this.prefs))) void this.syncInput(true)
      }
      gate.port.onmessage = ({ data }) => {
        if (this.gate !== gate) return
        if (data === 'fallback') fallback()
        if (data === 'overload' && this.testing) this.overloadUntil = performance.now() + 2200
      }
      gate.onprocessorerror = () => {
        if (this.closed || this.gate !== gate) return
        this.input?.disconnect()
        void stopProcessor(gate)
        this.gate = undefined
        this.input?.connect(this.trim)
        fallback()
        this.onError(t('语音处理已中断，已恢复基础麦克风输入。'))
      }
      gate.connect(this.trim)
      void stopProcessor(this.gate)
      this.gate = gate
    } catch {
      this.gateSetup = 'fallback'
      if (this.gate) this.onError(t('增强降噪不可用，已切换到系统降噪。'))
      else this.onError(t('自动语音激活不可用，将使用连续语音。仍可静音或按键说话。'))
    }
  }

  private publishMute() {
    const muted = !this.input || !this.room || this.prefs.muted || this.testing || !this.available
    if (this.reportedMuted !== muted) {
      this.reportedMuted = muted
      this.reportMuted?.(muted)
    }
  }

  // Both denoisers use the local speech leveler. Browser AGC can boost
  // the first words to clipping before the model even receives them.
  private localLeveling(p: AudioPrefs) {
    return p.agc && noiseMode(p) !== 0 && this.gateSetup === 'enhanced'
  }

  private systemGain(p: AudioPrefs) {
    return p.agc && !p.rawVoice && !this.localLeveling(p)
  }

  private controls() {
    this.publishMute()
    const p = this.prefs
    const live =
      this.available && p.gain > 0 && this.room && !p.muted && !this.testing && (!p.ptt || this.held)
    const now = this.ctx.currentTime
    this.gate?.parameters.get('mode')?.setValueAtTime(noiseMode(p), now)
    this.gate?.parameters.get('leveling')?.setValueAtTime(Number(this.localLeveling(p)), now)
    this.gate?.parameters
      .get('route')
      ?.setValueAtTime(live ? 1 : this.testing && this.available && p.gain > 0 ? 2 : 0, now)
    this.gate?.parameters.get('bypass')?.setValueAtTime(Number(p.ptt), now)
    this.uplink.gain.setValueAtTime(Number(live), now)
    this.track.enabled = live
    this.volume(this.master, p.deaf || this.sink !== p.output ? 0 : ratio(p.volume))
    // Manual trim must never alter what the speech detector hears.
    this.volume(this.trim, ratio(p.gain))
    this.monitor.gain.value = this.testing && this.listenBack ? 0.35 : 0
  }

  private volume(node: GainNode, value: number) {
    // Smooth slider movement but never delay muting.
    const now = this.ctx.currentTime
    node.gain.cancelAndHoldAtTime(now)
    if (!value) node.gain.setValueAtTime(0, now)
    else node.gain.setTargetAtTime(value, now, 0.005)
  }

  private release() {
    ++this.revision
    this.request = undefined
    this.overloadUntil = 0
    this.missingDevice = false
    this.track.enabled = false
    this.uplink.gain.value = 0
    this.gate?.port.postMessage('reset')
    if (!this.input) return
    this.input.disconnect()
    for (const track of this.input.mediaStream.getTracks()) {
      track.onmute = track.onunmute = track.onended = null
      track.stop()
    }
    this.input = undefined
    this.publishMute()
  }

  private async capture(revision: number) {
    const { input, echo } = this.prefs
    const mode = noiseMode(this.prefs)
    this.missingDevice = false
    if (!this.gateSetup || (mode && this.gateSetup === 'basic')) {
      await this.prepareGate(revision, mode !== 0)
    }
    if (revision !== this.revision) return
    let stream: MediaStream | undefined
    try {
      // Balanced uses one denoiser. Reserve cascaded processing for
      // very noisy rooms, and retain browser suppression without RNNoise.
      const audio = {
        deviceId: input ? { exact: input } : undefined,
        echoCancellation: echo,
        noiseSuppression: mode === 2 || (mode === 1 && this.gateSetup !== 'enhanced'),
        autoGainControl: this.systemGain(this.prefs),
        channelCount: 1,
        sampleRate: 48000,
      }
      stream = await navigator.mediaDevices.getUserMedia({ audio })
      // A user can leave or mute while the permission prompt is open.
      if (revision !== this.revision) return
      const track = stream.getAudioTracks()[0]
      // Worklet initialization may have failed while permission was pending.
      if (
        mode !== 0 &&
        this.gateSetup !== 'enhanced' &&
        (!audio.noiseSuppression || audio.autoGainControl !== this.systemGain(this.prefs))
      ) {
        await track
          .applyConstraints({
            ...audio,
            noiseSuppression: true,
            autoGainControl: this.systemGain(this.prefs),
          })
          .catch(() => {
            if (revision === this.revision) this.onError(t('无法应用系统语音处理，请检查麦克风设置。'))
          })
        if (revision !== this.revision) return
      }
      if (track.readyState === 'ended') throw new DOMException('', 'NotFoundError')
      this.input = this.ctx.createMediaStreamSource(stream)
      this.input.connect(this.gate ?? this.trim)
      track.onmute = track.onunmute = () => {
        if (revision === this.revision) this.controls()
      }
      track.onended = () => {
        if (revision !== this.revision) return
        this.release()
        void this.syncInput()
      }
      this.controls()
      stream = undefined // now owned by this.input
    } catch (error) {
      if (revision !== this.revision) return
      if (error instanceof DOMException && error.name === 'NotAllowedError') {
        this.onError(t('未获得麦克风权限，请检查系统和应用的隐私设置。仍可收听和聊天。'))
      } else {
        this.missingDevice =
          error instanceof DOMException && ['NotFoundError', 'OverconstrainedError'].includes(error.name)
        this.onError(t('麦克风不可用，请检查设备或切换输入。仍可收听和聊天。'))
      }
    } finally {
      stream?.getTracks().forEach((t) => t.stop())
    }
  }

  private async syncInput(restart = false) {
    if (this.closed) return
    const wanted = this.testing || (this.room && !this.prefs.muted)
    if (restart || !wanted) this.release()
    if (!wanted || this.input) return
    if (!this.request) {
      const revision = ++this.revision
      this.request = this.capture(revision).finally(() => {
        if (revision === this.revision) this.request = undefined
      })
    }
    await this.request
  }

  private deviceChange = () => {
    // Retry a removed device on hot-plug, never an explicit permission denial.
    if (this.missingDevice) void this.syncInput()
    if (this.sink !== this.prefs.output) void this.selectOutput()
  }

  private selectOutput() {
    // Serialize switches so the last user choice always wins.
    this.switching = this.switching.then(async () => {
      const { output } = this.prefs
      if (this.closed || this.sink === output) return
      try {
        const ctx = this.ctx as AudioContext & { setSinkId: (id: string) => Promise<void> }
        await ctx.setSinkId(output)
        this.sink = output
        if (!this.closed) this.controls()
      } catch {
        if (!this.closed && this.prefs.output === output) {
          this.onError(t('无法切换到所选扬声器，播放已暂停。请检查设备权限或选择系统默认输出。'))
        }
      }
    })
    return this.switching
  }

  private resume() {
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {
        if (!this.closed) this.onError(t('无法启动音频，请检查系统声音设置。'))
      })
    }
  }

  async open() {
    if (this.closed) return
    this.room = true
    this.resume()
    await this.syncInput()
    await this.selectOutput()
  }

  async configure(changes: Partial<AudioPrefs>) {
    if (this.closed) return
    const prev = this.prefs
    const next = (this.prefs = { ...prev, ...changes })
    if (prev.ptt !== next.ptt || next.muted) this.held = false
    this.controls()
    const restart =
      prev.input !== next.input ||
      noiseMode(prev) !== noiseMode(next) ||
      prev.echo !== next.echo ||
      this.systemGain(prev) !== this.systemGain(next)
    if (restart || prev.muted !== next.muted) await this.syncInput(restart)
    if (prev.output !== next.output || restart) await this.selectOutput()
  }

  press(down: boolean) {
    if (this.closed || !this.prefs.ptt || this.prefs.muted) return
    this.held = down
    this.controls()
  }

  get overloaded() {
    return this.testing && this.available && performance.now() < this.overloadUntil
  }

  monitorMic(enabled: boolean) {
    this.listenBack = this.testing && enabled
    this.controls()
  }
  async testSpeaker() {
    if (this.closed || this.prefs.deaf || this.prefs.volume === 0) return
    this.resume()
    await this.selectOutput()
    const ctx = this.ctx
    if (this.closed || this.sink !== this.prefs.output || ctx.currentTime < this.toneUntil) return
    const start = ctx.currentTime
    this.toneUntil = start + 0.55
    const tone = ctx.createOscillator(),
      level = ctx.createGain()
    tone.connect(level).connect(this.master)
    tone.frequency.setValueAtTime(440, start)
    tone.frequency.setValueAtTime(660, start + 0.25)
    for (const time of [start, start + 0.25]) {
      level.gain.setValueAtTime(0, time)
      level.gain.linearRampToValueAtTime(0.075, time + 0.02)
      level.gain.linearRampToValueAtTime(0, time + 0.23)
    }
    tone.onended = () => {
      tone.disconnect()
      level.disconnect()
    }
    tone.start(start)
    tone.stop(this.toneUntil)
  }
  async test(enabled: boolean) {
    if (!enabled) this.listenBack = false
    if (this.closed) return false
    if (!enabled && !this.testing) return false
    this.overloadUntil = 0
    this.testing = enabled
    this.controls()
    if (enabled) this.resume()
    await this.syncInput()
    await this.selectOutput()
    // A concurrent input switch may have superseded a permission request.
    while (this.testing && this.request) await this.request
    if (!this.input) this.testing = false
    return this.testing
  }

  remote(id: string, track: MediaStreamTrack | null) {
    if (this.closed) return
    let old = this.peers.get(id)
    this.candidates.get(id)?.disconnect()
    this.candidates.delete(id)
    if (!track || track.readyState === 'ended') {
      old?.disconnect()
      this.peers.delete(id)
      return
    }
    if (old?.track === track) return
    const stream = new MediaStream([track])
    // A muted media element starts Chromium's WebRTC receiver. Never attach
    // a second gain to the mix before the replacement proves it can play.
    const playout = new Audio()
    playout.muted = true
    playout.srcObject = stream
    const source = this.ctx.createMediaStreamSource(stream)
    const gain = this.ctx.createGain()
    const meter = new Meter(this.ctx)
    source.connect(meter.node).connect(gain)
    let timer: number | undefined,
      started = false,
      progress = false,
      disposed = false
    const commit = () => {
      if (!started || disposed || this.closed || this.candidates.get(id) !== peer) return
      if (old && old.track.readyState !== 'ended' && !progress && track.enabled && id !== 'screen-share')
        return
      clearTimeout(timer)
      old?.track.removeEventListener('ended', oldEnded)
      old = undefined
      this.peers.get(id)?.disconnect()
      this.candidates.delete(id)
      gain.gain.value = ratio(this.volumes.get(id) ?? 100)
      gain.connect(this.mix)
      this.peers.set(id, peer)
    }
    const reject = () => {
      if (disposed) return
      if (this.candidates.get(id) === peer) this.candidates.delete(id)
      if (this.peers.get(id) === peer) this.peers.delete(id)
      peer.disconnect()
    }
    const ended = () => reject()
    const oldEnded = () => commit()
    const unwatch = watchVoice(track, (event) => {
      if (event === 'failed') return reject()
      if (event === 'silenced' && old) old.track.enabled = false
      if (event === 'progress') progress = true
      commit()
    })
    const peer: Peer = {
      track,
      meter,
      gain,
      disconnect: () => {
        if (disposed) return
        disposed = true
        clearTimeout(timer)
        unwatch()
        track.removeEventListener('ended', ended)
        old?.track.removeEventListener('ended', oldEnded)
        playout.pause()
        playout.srcObject = null
        source.disconnect()
        meter.node.disconnect()
        gain.disconnect()
      },
    }
    track.addEventListener('ended', ended)
    old?.track.addEventListener('ended', oldEnded, { once: true })
    this.candidates.set(id, peer)
    // With an idle/muted talker there may never be a first frame. Release
    // obsolete resources without opening the microphone to solicit a probe.
    if (old)
      timer = window.setTimeout(() => {
        if (disposed) return
        if (!old || old.track.readyState === 'ended' || !track.enabled) {
          progress = true
          commit()
        } else if (!started) notifyVoice(track, 'failed')
        else if (old.track.muted && !track.muted) {
          progress = true
          commit()
        }
        // A silent but live talker can stay muted past the warm-up window.
        // Keep the single pending candidate until progress, replacement or close.
      }, 4000)
    void playout
      .play()
      .then(() => {
        started = true
        commit()
      })
      .catch(() => {
        if (disposed || this.closed) return
        notifyVoice(track, 'failed')
        this.onError(t('语音播放失败，请检查设备权限。'))
      })
  }

  setVolume(id: string, percent: number) {
    this.volumes.set(id, percent)
    const peer = this.peers.get(id)
    if (peer) this.volume(peer.gain, ratio(percent))
  }

  level(id?: string) {
    if (id !== undefined) return this.peers.get(id)?.meter.level() ?? 0
    return this.available ? this.local.level() : 0
  }

  speaking(id?: string) {
    if (id !== undefined) return this.peers.get(id)?.meter.speaking() ?? false
    return this.track.enabled && this.available && this.local.speaking()
  }

  close() {
    if (this.closed) return
    this.closed = true
    navigator.mediaDevices?.removeEventListener('devicechange', this.deviceChange)
    this.release()
    for (const peer of this.peers.values()) peer.disconnect()
    this.peers.clear()
    for (const peer of this.candidates.values()) peer.disconnect()
    this.candidates.clear()
    this.track.stop()
    this.mix.disconnect()
    const retired = [stopProcessor(this.gate), stopProcessor(this.limiter)]
    this.gate = this.limiter = undefined
    void Promise.all(retired).then(() => this.ctx.close())
  }
}
