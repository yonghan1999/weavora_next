// RNNoise 0.2 consumes 10 ms of mono PCM at 48 kHz and returns the frame
// from 20 ms earlier. Keep that history for aligned mixing and look-ahead.
const FRAME = 480
const SCALE = 32768

class VoiceGate extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'mode', defaultValue: 1, automationRate: 'k-rate' },
      { name: 'route', defaultValue: 0, automationRate: 'k-rate' }, // silent, send, private test
      { name: 'bypass', defaultValue: 0, automationRate: 'k-rate' }, // push-to-talk
    ]
  }

  constructor({ processorOptions }) {
    super()
    this.dry = new Float32Array(FRAME * 3)
    this.output = new Float32Array(FRAME)
    this.levels = new Float32Array(12)
    this.route = 0
    this.port.onmessage = () => this.reset()
    if (!processorOptions?.module) return
    try {
      const api = new WebAssembly.Instance(processorOptions.module, {
        env: { emscripten_notify_memory_growth() {} },
      }).exports
      api._initialize()
      if (sampleRate !== 48000 || api.rnnoise_get_frame_size() !== FRAME) throw Error()
      this.ptr = api.malloc(FRAME * 4)
      if (!this.ptr) throw Error()
      this.api = api
    } catch {
      this.port.postMessage('fallback')
    }
  }

  reset() {
    if (this.state) this.api.rnnoise_destroy(this.state)
    this.state = 0
    this.route = 0
    this.pos = this.hold = this.gain = 0
    this.damping = 1
    this.speechLevel = 0
    this.x = this.y = this.previous = 0
    this.dry.fill(0)
    this.output.fill(0)
    this.levels.fill(0)
  }

  // Measure 2.5 ms sections. Even a very high neural speech probability
  // on one percussive sound is insufficient to open the microphone.
  frame(strong, bypass) {
    const dry = this.dry
    const levels = this.levels
    levels.copyWithin(0, 4)
    let energy = 0,
      slope = 0,
      peak = 0,
      peakAt = 0,
      section = 0
    for (let i = 0; i < FRAME; i++) {
      const x = dry[2 * FRAME + i]
      this.pcm[i] = x * SCALE
      section += x * x
      if (i % 120 === 119) {
        levels[8 + Math.floor(i / 120)] = Math.sqrt(section / 120)
        section = 0
      }
      const y = dry[i]
      energy += y * y
      if (Math.abs(y) > peak) {
        peak = Math.abs(y)
        peakAt = i
      }
      slope += (y - this.previous) ** 2
      this.previous = y
    }
    const probability = this.api.rnnoise_process_frame(this.state, this.ptr, this.ptr)
    const rms = Math.sqrt(energy / FRAME)
    let loudest = 0,
      future = 0
    for (let j = 0; j < levels.length; j++) {
      loudest = Math.max(loudest, levels[j])
      if (j >= 4) future += levels[j] / 8
    }
    // In a noisy room, quieter background chatter should not keep reopening
    // the gate after a nearby speaker stops. Let the reference decay with time.
    this.speechLevel *= 0.997
    const floor = strong ? Math.max(0.0035, Math.min(0.016, this.speechLevel * 0.09)) : 0.0013
    const threshold = Math.max(floor, loudest * 0.2)
    let sustained = 0
    for (let j = 0; j < levels.length; j++) if (levels[j] > threshold) sustained++

    const transient =
      peak > Math.max(0.025, rms * 7) || (rms > Math.max(floor * 2, future * 3.5) && slope > energy * 0.024)
    const rumble = slope < energy * 0.00018
    if (!transient && !rumble && sustained >= (strong ? 7 : 6) && probability > (strong ? 0.65 : 0.35)) {
      this.hold = strong ? 11 : 16
      if (rms > this.speechLevel) this.speechLevel += 0.12 * (rms - this.speechLevel)
    }
    const open = bypass || this.hold > 0
    if (this.hold) this.hold--

    // PTT bypasses only activation. Short clicks are attenuated even while
    // speaking. The balanced setting retains some unprocessed consonants.
    const clickGain = transient ? (strong ? 0.045 : 0.12) : 1
    // Ramp down before the peak, then recover over 2 ms on the next frame.
    const fall = Math.max(0, this.damping - clickGain) / Math.min(24, peakAt + 1)
    const mix = strong ? 0 : 0.12
    for (let i = 0; i < FRAME; i++) {
      this.gain = Math.min(1, Math.max(0, this.gain + (open ? 1 / 96 : -1 / 720)))
      this.damping = transient ? Math.max(clickGain, this.damping - fall) : Math.min(1, this.damping + 1 / 96)
      const sample = ((1 - mix) * this.pcm[i]) / SCALE + mix * dry[i]
      this.output[i] = Math.max(-1, Math.min(1, sample * this.gain * this.damping))
    }
    dry.copyWithin(0, FRAME)
  }

  // Original low-latency activation for disabled or unavailable enhancement.
  basic(input, output, bypass) {
    let energy = 0
    for (let i = 0; i < input.length; i++) energy += input[i] ** 2
    if (energy > input.length * 0.004 ** 2) this.hold = sampleRate * 0.23
    const open = bypass || this.hold > 0
    this.hold = Math.max(0, this.hold - input.length)
    const delta = open ? 1000 / sampleRate : -100 / sampleRate
    for (let i = 0; i < output.length; i++) {
      this.gain = Math.min(1, Math.max(0, this.gain + delta))
      output[i] = input[i] * this.gain
    }
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0][0]
    const output = outputs[0][0]
    const route = input ? parameters.route[0] : 0
    const mode = parameters.mode[0]
    const bypass = parameters.bypass[0]
    // Never replay pre-PTT, private test or old-device audio on a new route.
    if (route !== this.route || this.mode !== mode || this.bypass !== bypass) {
      this.reset()
      this.mode = mode
      this.bypass = bypass
      this.route = route
    }
    if (!route) return true
    if (mode && this.api && !this.state) {
      this.state = this.api.rnnoise_create(0)
      if (this.state) this.pcm = new Float32Array(this.api.memory.buffer, this.ptr, FRAME)
      else {
        this.api = undefined
        this.port.postMessage('fallback')
      }
    }
    if (!this.state) {
      this.basic(input, output, bypass)
      return true
    }

    // AudioWorklet render quanta need not divide 480. All frame storage is
    // reused, and the high-pass filter removes DC and low-frequency rumble.
    for (let i = 0; i < output.length; i++) {
      const x = input[i]
      this.y = x - this.x + 0.991 * this.y
      this.x = x
      this.dry[2 * FRAME + this.pos] = this.y
      output[i] = this.output[this.pos]
      if (++this.pos === FRAME) {
        this.frame(mode === 2, bypass)
        this.pos = 0
      }
    }
    return true
  }
}

registerProcessor('voice-gate', VoiceGate)
