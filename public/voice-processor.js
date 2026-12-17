// RNNoise 0.2 consumes 10 ms of mono PCM at 48 kHz and returns the frame
// from 20 ms earlier. Keep that history for aligned mixing and look-ahead.
const FRAME = 480
const SCALE = 32768

// One render quantum of look-ahead (2.67 ms at 48 kHz in Chromium).
// Ramp down BEFORE a loud block, then release over 85 ms. No make-up gain:
// ordinary speech passes at unity and several players cannot overload the mix.
class PeakLimiter {
  constructor() {
    this.delay = new Float32Array(128)
    this.release = 1 - Math.exp(-1 / (sampleRate * 0.085))
    this.reset()
  }

  reset() {
    this.gain = this.limit = 1
    this.delay.fill(0)
  }

  render(input, output) {
    if (this.delay.length !== output.length) this.delay = new Float32Array(output.length)
    let peak = 0
    for (let i = 0; i < input.length; i++) peak = Math.max(peak, Math.abs(input[i]))
    const next = peak > 0.88 ? 0.88 / peak : 1
    // Both ends of the ramp are safe for the entire delayed block.
    const target = Math.min(this.limit, next)
    const step = Math.max(0, this.gain - target) / output.length
    for (let i = 0; i < output.length; i++) {
      this.gain = step ? this.gain - step : this.gain + (target - this.gain) * this.release
      const x = input[i]
      output[i] = this.delay[i] * this.gain
      this.delay[i] = x
    }
    this.limit = next
  }
}

// Both processors stay alive through silent input, including while muted.
// Give Chromium a final render quantum to retire them when leaving instead
// of closing the context with an active processor and retaining its graph.
class VoiceProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this.port.onmessage = ({ data }) => {
      if (data === 'stop') this.stopping = true
      if (data === 'reset') this.reset?.()
    }
  }

  process(inputs, outputs, parameters) {
    if (!this.stopping) return this.render(inputs, outputs, parameters)
    this.port.postMessage('stopped')
    this.port.close()
    return false
  }
}

class VoiceMix extends VoiceProcessor {
  constructor() {
    super()
    this.limiter = new PeakLimiter()
  }

  render(inputs, outputs) {
    const input = inputs[0][0]
    if (input) this.limiter.render(input, outputs[0][0])
    else this.limiter.reset()
    return true
  }
}

registerProcessor('voice-mix', VoiceMix)

// A broad, shallow cut around sibilants. Keep low harmonics and the air
// above this band, and don't add a frame of buffering. RBJ peaking EQ.
class SpeechTone {
  constructor() {
    const omega = (2 * Math.PI * 5300) / sampleRate
    const alpha = Math.sin(omega) / (2 * 0.88)
    const gain = 10 ** (-2.6 / 40)
    const a0 = 1 + alpha / gain
    this.b0 = (1 + alpha * gain) / a0
    this.b1 = (-2 * Math.cos(omega)) / a0
    this.b2 = (1 - alpha * gain) / a0
    this.a2 = (1 - alpha / gain) / a0
    this.reset()
  }

  reset() {
    this.z1 = this.z2 = 0
  }

  render(samples) {
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i]
      const y = this.b0 * x + this.z1
      this.z1 = this.b1 * (x - y) + this.z2
      this.z2 = this.b2 * x - this.a2 * y
      samples[i] = y
    }
  }
}

const HUM_WINDOW = 10 * FRAME
// The sinusoids repeat exactly every 100 ms at 48 kHz. Track their phase,
// not the whole bass band. Ordinary voices cross these bins without locking.
class HumLine {
  constructor(hz) {
    this.step = (2 * Math.PI * hz) / 48000
    this.cos = Math.cos(this.step)
    this.sin = Math.sin(this.step)
    this.reset()
  }

  reset() {
    this.u = this.v = this.re = this.im = this.stable = 0
    this.x = this.y = this.rate = this.lost = this.hold = this.amp = 0
    this.c = this.cos
    this.s = this.sin
  }

  // Goertzel on the unmodified input, before the variable high-pass filter.
  observe(frame) {
    let u = this.u,
      v = this.v
    const c = 2 * this.cos
    for (let i = 2 * FRAME; i < 3 * FRAME; i++) {
      const next = frame[i] + c * u - v
      v = u
      u = next
    }
    this.u = u
    this.v = v
  }

  detect(energy, mains) {
    const re = ((this.u * this.cos - this.v) * 2) / HUM_WINDOW
    const im = (-this.u * this.sin * 2) / HUM_WINDOW
    const power = re * re + im * im
    const drift = (re - this.re) ** 2 + (im - this.im) ** 2
    this.u = this.v = 0
    // Look for at least four coherent windows. A harmonic on its own
    // must account for 70% of the signal to avoid tuning to a low voice.
    const reliable =
      power > 0.000001 && drift < power * 0.09 && power * HUM_WINDOW > (mains ? 0.12 : 1.4) * energy
    // Give speech a chance to mask the hum temporarily. Disengage if the
    // tone disappears or the predicted phase no longer tracks the input.
    if (this.hold && (power < 0.16 * (this.x ** 2 + this.y ** 2) || re * this.x + im * this.y < 0))
      this.lost++
    else this.lost = 0
    if (this.lost > 1) this.hold = 0
    if (reliable) {
      const delta = Math.atan2(re * this.im - im * this.re, re * this.re + im * this.im)
      this.rate = this.stable ? this.rate * 0.8 + 0.2 * delta : delta
      if (++this.stable >= 3) {
        this.hold = 25
        // Phase was measured at the centre of the previous interval.
        // Extrapolate to now, allowing a slight drift in mains frequency.
        const c = Math.cos(this.rate / 2)
        const s = Math.sin(this.rate / 2)
        this.x = re * c + im * s
        this.y = im * c - re * s
        const angle = this.step + this.rate / HUM_WINDOW
        this.c = Math.cos(angle)
        this.s = Math.sin(angle)
      }
    } else this.stable = 0
    this.re = re
    this.im = im
    if (this.hold) this.hold--
  }

  filter(frame, energy) {
    if (!this.hold && !this.amp) return
    if (energy < 1e-10) {
      this.hold = this.amp = 0
      return
    }
    const c = this.c,
      s = this.s
    let x = this.x,
      y = this.y
    const target = this.hold && energy > 0.1 * FRAME * (x * x + y * y) ? 1 : 0
    const step = (target - this.amp) / FRAME
    for (let i = 2 * FRAME; i < 3 * FRAME; i++) {
      this.amp += step
      frame[i] -= x * this.amp
      const next = c * x + s * y
      y = c * y - s * x
      x = next
    }
    this.amp = target
    this.x = x
    this.y = y
  }
}

class VoiceGate extends VoiceProcessor {
  static get parameterDescriptors() {
    return [
      { name: 'mode', defaultValue: 1, automationRate: 'k-rate' },
      { name: 'route', defaultValue: 0, automationRate: 'k-rate' }, // silent, send, private test
      { name: 'leveling', defaultValue: 0, automationRate: 'k-rate' },
      { name: 'bypass', defaultValue: 0, automationRate: 'k-rate' }, // push-to-talk
    ]
  }

  constructor({ processorOptions }) {
    super()
    this.limiter = new PeakLimiter()
    this.tone = new SpeechTone()
    // Keep the two fundamentals first, then their second and third harmonics.
    this.hum = [50, 60, 100, 120, 150, 180].map((hz) => new HumLine(hz))
    this.dry = new Float32Array(FRAME * 3)
    this.output = new Float32Array(FRAME)
    this.levels = new Float32Array(12)
    this.edges = new Float32Array(16)
    this.route = 0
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
    this.limiter.reset()
    this.tone.reset()
    this.humEnergy = this.humFrames = 0
    for (const line of this.hum) line.reset()
    this.edges.fill(0)
    this.level = this.treble = 1
    this.lastInput = this.clickHold = this.low = this.quiet = 0
    this.noiseFloor = 0.004
    this.detail = this.clean = 0
    this.hot = this.warnAfter = 0
    this.damping = 1
    this.speechLevel = this.ambient = 0
    this.x = this.y = this.previous = 0
    this.dry.fill(0)
    this.output.fill(0)
    this.levels.fill(0)
  }

  rejectHum() {
    let energy = 0
    for (let i = 2 * FRAME; i < 3 * FRAME; i++) energy += this.dry[i] ** 2
    this.humEnergy += energy
    for (let j = 0; j < this.hum.length; j++) this.hum[j].observe(this.dry)
    for (let j = 0; j < this.hum.length; j++) this.hum[j].filter(this.dry, energy)
    if (++this.humFrames === 10) {
      for (let j = 0; j < this.hum.length; j++) {
        this.hum[j].detect(this.humEnergy, j < 2 || this.hum[j % 2].hold > 0)
      }
      this.humFrames = this.humEnergy = 0
    }
  }

  // Compare the high-frequency energy of a burst against both sides. An
  // onset followed by sustained consonant energy is not an isolated click.
  // Use the two quieter trailing sections in case a second click follows.
  clickAt(j) {
    const e = this.edges
    const before = (e[j - 3] + e[j - 2] + e[j - 1]) / 3
    const a = e[j + 5],
      b = e[j + 6],
      c = e[j + 7]
    const after = (a + b + c - Math.max(a, b, c)) / 2
    return Math.max(e[j], e[j + 1]) > Math.max(0.012, 5 * before, 5 * after)
  }

  // Automatic gain only lifts confirmed quiet speech. Never
  // normalize a pause, click or the very first frame of a new talkspurt.
  // At 10 ms/frame, 1.006 is about 5 dB/s. Leave ordinary voices at unity.
  nextLevel(enabled, speech, loudest) {
    if (!enabled) return 1
    // Carry quiet-speaker gain over short conversational pauses, but
    // release it faster if the room gets noisy or the speaker gets loud.
    if (!this.hold) return Math.max(1, this.level * (this.noiseFloor > 0.004 ? 0.96 : 0.998))
    const rise = speech && this.detail > 0.8 ? 1.006 : 1
    const voiceLimit = 0.06 / Math.max(this.speechLevel, 0.001)
    const noiseLimit = 0.012 / Math.max(this.noiseFloor, 0.001)
    const target = Math.min(3, voiceLimit, noiseLimit)
    // Back off before a shout using the existing look-ahead. The peak
    // limiter still handles outliers after the gain ramp.
    const ceiling = 0.2 / Math.max(loudest, 0.001)
    return Math.max(1, Math.min(this.level * rise, Math.max(this.level * 0.96, target), ceiling))
  }

  // Measure 2.5 ms sections. Even a very high neural speech probability
  // on one percussive sound is insufficient to open the microphone.
  frame(strong, bypass, leveling) {
    this.rejectHum()
    const dry = this.dry
    // Move the high-pass cutoff from ~69 Hz towards ~12 Hz only for
    // clean speech. Keep rejecting DC even in a quiet room.
    for (let i = 2 * FRAME; i < 3 * FRAME; i++) {
      const x = dry[i]
      this.y = x - this.x + (0.991 + 0.0075 * this.quiet) * this.y
      this.x = x
      dry[i] = this.y
    }
    const levels = this.levels
    levels.copyWithin(0, 4)
    // A frame of history, the output frame and two frames of look-ahead.
    const edges = this.edges
    edges.copyWithin(0, 4)
    let edge = 0
    let energy = 0,
      slope = 0,
      peak = 0,
      peakAt = 0,
      section = 0
    for (let i = 0; i < FRAME; i++) {
      const x = dry[2 * FRAME + i]
      this.pcm[i] = x * SCALE
      section += x * x
      edge += (x - this.lastInput) ** 2
      this.lastInput = x
      if (i % 120 === 119) {
        levels[8 + Math.floor(i / 120)] = Math.sqrt(section / 120)
        edges[12 + Math.floor(i / 120)] = Math.sqrt(edge / 120)
        section = edge = 0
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
    // Gradually tighten strong mode over 400 ms of uninterrupted sound.
    // Release within 40 ms of a quiet gap for the next soft callout.
    if (strong) {
      this.ambient = Math.max(0, Math.min(1, this.ambient + (rms > 0.0012 ? 0.025 : -0.25)))
      // After a real pause, release the loudness reference as well. A
      // whisper after a shout must not be treated as distant chatter.
      if (!this.ambient) this.speechLevel *= 0.96
    }
    const floor = strong
      ? Math.max(0.0007, Math.min(0.016, this.speechLevel * (0.09 + 0.18 * this.ambient)))
      : 0.00045
    const threshold = Math.max(floor, loudest * 0.2)
    let sustained = 0
    for (let j = 0; j < levels.length; j++) if (levels[j] > threshold) sustained++

    // Keep one bit per 2.5 ms section. Require more sustained sound to
    // open a closed gate when a click coincides with a high speech score.
    let clicks = 0
    for (let j = 0; j < 4; j++) if (this.clickAt(j + 4)) clicks |= 1 << j
    const minSections = strong || (!this.hold && clicks) ? 6 : 5
    const impulse = peak > Math.max(0.025, rms * 7)
    const decay = rms > Math.max(floor * 2, future * 3.5) && slope > energy * 0.024
    const rumble = slope < energy * 0.00018
    const speech =
      !impulse && !decay && !rumble && sustained >= minSections && probability > (strong ? 0.65 : 0.35)
    if (speech) {
      this.hold = strong ? 17 : 20
      if (rms > this.speechLevel) this.speechLevel += 0.12 * (rms - this.speechLevel)
    }
    const open = bypass || this.hold > 0
    if (this.hold) this.hold--

    // Keep aligned consonant detail during nearby speech, without opening
    // the dry path on steady fan noise, even with push-to-talk held.
    // The model already estimates the unwanted component. If the difference
    // exceeds ~1/7 of the frame power, keep only the base dry contribution.
    let residual = 0
    if (!strong) for (let i = 0; i < FRAME; i++) residual += (dry[i] - this.pcm[i] / SCALE) ** 2
    const clarity = Math.max(0, 1 - (7 * residual) / (energy + 1e-8))
    // Both gain profiles need an estimate of room noise during pauses.
    if (!speech && !impulse && !decay) {
      this.noiseFloor += (rms - this.noiseFloor) * (rms < this.noiseFloor ? 0.25 : 0.045)
    }
    if (!strong) {
      // Restore low harmonics and detail only in balanced mode.
      const quiet = 1 / (1 + (this.noiseFloor / 0.0012) ** 2)
      const trust = speech ? quiet * Math.min(1, 1.55 * clarity) : 0
      this.quiet += (trust - this.quiet) * (speech ? 0.4 : 0.15)
    }
    const levelStep = (this.nextLevel(leveling, speech, loudest) - this.level) / FRAME
    const target = speech ? 1 : 0
    const end = this.detail + (target - this.detail) * (speech ? 0.5 : 0.12)
    const step = (end - this.detail) / FRAME
    const cleanTarget = clarity * end * (0.45 + this.quiet * 0.46)
    const cleanStep = ((cleanTarget - this.clean) * 0.65) / FRAME
    // A fading consonant can look like a decaying switch. Preserve it during
    // active speech and duck a sharp click only near its peak.
    const talking = this.detail > 0.28
    // In push-to-talk, the gate stays open even for an isolated strike.
    const isolatedClick = bypass && clicks && !speech && this.detail < 0.01
    const transient = impulse || (decay && !talking) || isolatedClick
    // A key strike can coincide with an open mic. Keep the lower voice
    // intact while reducing treble for the duration of the burst.
    const suppression = strong ? 1 : Math.min(1, this.noiseFloor / 0.01)
    const minTreble = 0.025 + 0.105 * this.detail * suppression
    const clickGain = strong ? 0.045 : 0.12
    const start = talking ? Math.max(0, peakAt - 24) : 0
    const stop = talking ? peakAt + 48 : FRAME
    const fall = (1 - clickGain) / Math.min(24, peakAt + 1)
    // Split the signal into bands only around a detected strike. Apply
    // the low-pass in both directions to keep the bass phase aligned.
    // Reuse the model buffer after mixing. No extra frame of latency.
    for (let i = 0; i < FRAME; i++) {
      this.clean += cleanStep
      const mix = strong ? 0 : 0.08 + this.clean
      this.output[i] = ((1 - mix) * this.pcm[i]) / SCALE + mix * dry[i]
    }
    const split = clicks || this.clickHold || this.treble < 1
    if (split) {
      let tail = this.output[FRAME - 1]
      for (let i = FRAME - 1; i >= 0; i--) {
        tail += 0.11 * (this.output[i] - tail)
        this.pcm[i] = tail
      }
    }
    for (let i = 0; i < FRAME; i++) {
      this.gain = Math.min(1, Math.max(0, this.gain + (open ? 1 / 96 : -1 / 720)))
      this.damping =
        transient && i >= start && i < stop
          ? Math.max(clickGain, this.damping - fall)
          : Math.min(1, this.damping + 1 / 96)
      this.detail += step
      const sample = this.output[i]
      // For a resonant key strike, briefly attenuate the upper band
      // while preserving the low voice underneath. No extra buffering.
      if (i % 120 === 0 && clicks & (1 << (i / 120))) {
        const k = 4 + i / 120
        this.clickHold = Math.max(
          this.clickHold,
          talking && edges[k + 2] < 0.2 * Math.max(edges[k], edges[k + 1]) ? 240 : FRAME,
        )
      }
      if (this.clickHold) this.clickHold--
      const treble = this.clickHold ? minTreble : 1
      this.treble += Math.min(1 / 168, Math.max(-1 / 36, treble - this.treble))
      this.low += 0.11 * ((split ? this.pcm[i] : sample) - this.low)
      this.level += levelStep
      const filtered = sample * this.treble + this.low * (1 - this.treble)
      this.output[i] = filtered * this.gain * this.damping * this.level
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

  render(inputs, outputs, parameters) {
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
    if (route === 2 && currentFrame >= this.warnAfter) {
      // Too much level at the ADC cannot be repaired with the app's trim.
      // Only signal persistent overload, not one isolated keyboard click.
      for (let i = 0; i < input.length; i++) {
        this.hot = Math.max(0, this.hot + (Math.abs(input[i]) >= 0.995 ? 1 : -0.035))
      }
      if (this.hot > sampleRate * 0.003) {
        this.port.postMessage('overload')
        this.warnAfter = currentFrame + sampleRate
        this.hot = 0
      }
    }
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
      // Preserve raw and unprocessed audio. System denoising still gets EQ.
      if (mode) this.tone.render(output)
      return true
    }

    // AudioWorklet render quanta need not divide 480. All frame storage is
    // reused, including the frequency estimation and cancellation state.
    for (let i = 0; i < output.length; i++) {
      this.dry[2 * FRAME + this.pos] = input[i]
      output[i] = this.output[this.pos]
      if (++this.pos === FRAME) {
        this.frame(mode === 2, bypass, parameters.leveling[0])
        this.pos = 0
      }
    }
    this.tone.render(output)
    this.limiter.render(output, output)
    return true
  }
}

registerProcessor('voice-gate', VoiceGate)
