import modelUrl from '@micdrop/rnnoise/rnnoise.wasm?url'

export interface AudioPrefs {
  input: string
  output: string
  gain: number
  volume: number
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
  noise: true,
  strongNoise: false,
  echo: true,
  agc: true,
  ptt: false,
  muted: false,
  deaf: false,
}

const ratio = (percent: number) => Math.max(0, Math.min(1, percent / 100))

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
  meter: Meter
  gain: GainNode
  disconnect: () => void
}

// One stable outbound track is shared by all peer connections. Muting, testing,
// device changes and permission errors never require renegotiating the mesh.
export class Voice {
  private readonly ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
  private readonly send = this.ctx.createMediaStreamDestination()
  readonly track = this.send.stream.getAudioTracks()[0]
  private readonly preamp = this.ctx.createGain()
  private readonly local = new Meter(this.ctx)
  private readonly master = this.ctx.createGain()
  private readonly monitor = this.ctx.createGain()
  private readonly uplink = this.ctx.createGain()
  private readonly peers = new Map<string, Peer>()
  private readonly volumes = new Map<string, number>()
  private gate?: AudioWorkletNode
  private gateReady?: Promise<void>
  private prefs: AudioPrefs
  private readonly onError: (message: string) => void
  private input?: MediaStreamAudioSourceNode
  private request?: Promise<void>
  private revision = 0
  private room = false
  private missingDevice = false
  private held = false
  private testing = false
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
    this.local.node.connect(this.monitor).connect(this.master)
    this.local.node.connect(this.uplink).connect(this.send)

    // Keep overlapping voices from clipping. Never feed the mix back to send.
    const limiter = this.ctx.createDynamicsCompressor()
    limiter.threshold.value = -6
    limiter.knee.value = 6
    limiter.ratio.value = 10
    this.master.connect(limiter).connect(this.ctx.destination)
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

  private async prepareGate() {
    const fallback = () => {
      if (!this.closed && this.prefs.noise) this.onError('增强降噪不可用，已切换到系统降噪。')
    }
    try {
      const [module] = await Promise.all([
        loadModel().catch(fallback),
        this.ctx.audioWorklet.addModule('/voice-processor.js'),
      ])
      if (this.closed) return
      this.gate = new AudioWorkletNode(this.ctx, 'voice-gate', {
        channelCount: 1,
        channelCountMode: 'explicit',
        outputChannelCount: [1],
        processorOptions: { module },
      })
      this.gate.port.onmessage = fallback
      this.gate.onprocessorerror = () => {
        if (this.closed || !this.gate) return
        this.preamp.disconnect(this.gate)
        this.gate.disconnect()
        this.gate = undefined
        this.preamp.connect(this.local.node)
        this.onError('语音处理已中断，已恢复基础麦克风输入。')
      }
      this.preamp.connect(this.gate).connect(this.local.node)
    } catch {
      if (this.closed) return
      this.onError('自动语音激活不可用，将使用连续语音。仍可静音或按键说话。')
      this.preamp.connect(this.local.node)
    }
  }

  private publishMute() {
    const muted = !this.input || !this.room || this.prefs.muted || this.testing || !this.available
    if (this.reportedMuted !== muted) {
      this.reportedMuted = muted
      this.reportMuted?.(muted)
    }
  }

  private controls() {
    this.publishMute()
    const p = this.prefs
    const live = this.available && this.room && !p.muted && !this.testing && (!p.ptt || this.held)
    const now = this.ctx.currentTime
    this.gate?.parameters.get('mode')?.setValueAtTime(!p.noise ? 0 : p.strongNoise ? 2 : 1, now)
    this.gate?.parameters.get('route')?.setValueAtTime(live ? 1 : this.testing && this.available ? 2 : 0, now)
    this.gate?.parameters.get('bypass')?.setValueAtTime(Number(p.ptt), now)
    this.uplink.gain.setValueAtTime(Number(live), now)
    this.track.enabled = live
    this.master.gain.value = p.deaf || this.sink !== p.output ? 0 : ratio(p.volume)
    this.preamp.gain.value = ratio(p.gain)
    this.monitor.gain.value = this.testing ? 0.35 : 0
  }

  private release() {
    ++this.revision
    this.request = undefined
    this.missingDevice = false
    this.track.enabled = false
    this.uplink.gain.value = 0
    this.gate?.port.postMessage('reset')
    if (!this.input) return
    this.input.disconnect()
    for (const t of this.input.mediaStream.getTracks()) t.stop()
    this.input = undefined
    this.publishMute()
  }

  private async capture(revision: number) {
    const { input, echo, noise, agc } = this.prefs
    this.missingDevice = false
    this.gateReady ??= this.prepareGate()
    let stream: MediaStream | undefined
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: input ? { exact: input } : undefined,
          echoCancellation: echo,
          noiseSuppression: noise,
          autoGainControl: agc,
          channelCount: 1,
          sampleRate: 48000,
        },
      })
      await this.gateReady
      // A user can leave or mute while the permission prompt is open.
      if (revision !== this.revision) return
      const track = stream.getAudioTracks()[0]
      if (track.readyState === 'ended') throw new DOMException('', 'NotFoundError')
      this.input = this.ctx.createMediaStreamSource(stream)
      this.input.connect(this.preamp)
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
        this.onError('未获得麦克风权限，请检查系统和应用的隐私设置。仍可收听和聊天。')
      } else {
        this.missingDevice =
          error instanceof DOMException && ['NotFoundError', 'OverconstrainedError'].includes(error.name)
        this.onError('麦克风不可用，请检查设备或切换输入。仍可收听和聊天。')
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
          this.onError('无法切换到所选扬声器，播放已暂停。请检查设备权限或选择系统默认输出。')
        }
      }
    })
    return this.switching
  }

  private resume() {
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {
        if (!this.closed) this.onError('无法启动音频，请检查系统声音设置。')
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
      prev.noise !== next.noise ||
      prev.echo !== next.echo ||
      prev.agc !== next.agc
    if (restart || prev.muted !== next.muted) await this.syncInput(restart)
    if (prev.output !== next.output || restart) await this.selectOutput()
  }

  press(down: boolean) {
    if (this.closed || !this.prefs.ptt || this.prefs.muted) return
    this.held = down
    this.controls()
  }

  async test(enabled: boolean) {
    if (this.closed) return false
    if (!enabled && !this.testing) return false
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
    this.peers.get(id)?.disconnect()
    this.peers.delete(id)
    if (!track || track.readyState === 'ended') return
    const stream = new MediaStream([track])
    // Chromium pulls remote WebRTC samples only after a media element starts
    // playout. Keep it muted so only the Web Audio mix reaches the speakers.
    const playout = new Audio()
    playout.muted = true
    playout.srcObject = stream
    void playout.play().catch(() => {
      if (playout.srcObject && !this.closed) this.onError('语音播放失败，请检查设备权限。')
    })
    const source = this.ctx.createMediaStreamSource(stream)
    const gain = this.ctx.createGain()
    const meter = new Meter(this.ctx)
    gain.gain.value = ratio(this.volumes.get(id) ?? 100)
    source.connect(meter.node).connect(gain).connect(this.master)
    const ended = () => this.remote(id, null)
    track.addEventListener('ended', ended)
    this.peers.set(id, {
      meter,
      gain,
      disconnect: () => {
        track.removeEventListener('ended', ended)
        playout.pause()
        playout.srcObject = null
        source.disconnect()
        meter.node.disconnect()
        gain.disconnect()
      },
    })
  }

  setVolume(id: string, percent: number) {
    this.volumes.set(id, percent)
    const peer = this.peers.get(id)
    if (peer) peer.gain.gain.value = ratio(percent)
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
    this.track.stop()
    void this.ctx.close()
  }
}
