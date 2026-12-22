import { expect, test } from '@playwright/test'

test('enhanced mic softens sibilance without dulling speech or touching raw voice', async ({ page }) => {
  await page.goto('/mark.svg')
  const response = await page.evaluate(async () => {
    // Omit the model to measure only the tone correction, independently
    // of RNNoise's changing gain on pure tones. Use the actual mic worklet.
    const rate = 48000
    const span = 128 * 75
    const tones = [300, 1000, 2000, 4000, 5300, 7000, 12000]
    const ctx = new OfflineAudioContext(1, 3 * span, rate)
    await ctx.audioWorklet.addModule('/voice-processor.js')
    const source = ctx.createBufferSource()
    source.buffer = ctx.createBuffer(1, ctx.length, rate)
    const data = source.buffer.getChannelData(0)
    const phase = (hz: number, i: number) => (2 * Math.PI * hz * i) / rate
    for (let i = 0; i < data.length; i++) for (const hz of tones) data[i] += 0.04 * Math.sin(phase(hz, i))
    const gate = new AudioWorkletNode(ctx, 'voice-gate', {
      outputChannelCount: [1],
      parameterData: { route: 1, bypass: 1, mode: 1 },
    })
    gate.parameters
      .get('mode')!
      .setValueAtTime(2, span / rate)
      .setValueAtTime(0, (2 * span) / rate)
    source.connect(gate).connect(ctx.destination)
    source.start()
    const output = (await ctx.startRendering()).getChannelData(0)
    // Integrate the last 100 ms of each mode over complete periods.
    return [1, 2, 3].map((end) =>
      tones.map((hz) => {
        let re = 0
        let im = 0
        for (let i = end * span - span / 2; i < end * span; i++) {
          re += output[i] * Math.cos(phase(hz, i))
          im += output[i] * Math.sin(phase(hz, i))
        }
        return 20 * Math.log10(Math.hypot(re, im) / ((0.04 * span) / 4))
      }),
    )
  })
  for (const gains of response.slice(0, 2)) {
    for (const gain of gains.slice(0, 2)) expect(Math.abs(gain)).toBeLessThan(0.15)
    expect(Math.abs(gains[2])).toBeLessThan(0.6)
    for (const gain of gains.slice(3, 6)) {
      expect(gain).toBeLessThan(-1.7)
      expect(gain).toBeGreaterThan(-3)
    }
    expect(Math.abs(gains[6])).toBeLessThan(0.65)
  }
  for (const gain of response[2]) expect(Math.abs(gain)).toBeLessThan(0.01)
})

test('voice worklet suppresses mouse, keyboard and fan noise while retaining voiced harmonics', async ({
  page,
}, info) => {
  // Only load the local worklet and model. No device, external recordings,
  // network peers or WebRTC capture processing participate in these metrics.
  await page.goto('/mark.svg')
  const metrics = await page.evaluate(async () => {
    const path = '/node_modules/@micdrop/rnnoise/wasm/rnnoise.wasm?url'
    const { default: url } = await import(path)
    const module = await WebAssembly.compile(await (await fetch(url)).arrayBuffer())
    const rate = 48000
    const length = 2 * rate
    const tau = Math.PI * 2
    const keys = new Float32Array(length)
    const fan = new Float32Array(length)
    const voice = new Float32Array(length)

    let seed = 91
    function noise() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed / 2147483648 - 1
    }

    // Steady fan hum, first harmonic, and a broadband airflow component.
    let rumble = 0
    for (let i = 0; i < length; i++) {
      const t = i / rate
      rumble = 0.85 * rumble + 0.15 * noise()
      fan[i] =
        0.025 * Math.sin(t * tau * 85) + 0.012 * Math.sin(t * tau * 170) + 0.04 * rumble + 0.008 * noise()
    }

    // An exponentially decaying switch resonance and a shorter mouse impulse.
    // The offsets vary relative to both 128-sample blocks and 480-sample frames.
    for (let at = 4103; at < length - 3600; at += 5731) {
      for (let j = 0; j < 768; j++) {
        const t = j / rate
        keys[at + j] =
          0.27 *
          Math.exp(-t / 0.003) *
          (0.75 * Math.sin(t * tau * 1300) + 0.35 * Math.sin(t * tau * 3700) + 0.32 * noise())
      }
      keys[at + 1739] = 0.34
      keys[at + 1740] = -0.21
    }

    // Four synthetic vowels with changing pitch. These exercise preservation
    // of periodic voiced signals, not intelligibility or speaker separation.
    const vowels = [
      [730, 1090, 2440],
      [330, 2050, 2800],
      [510, 850, 2380],
      [420, 1700, 2500],
    ]
    let phase = 0
    for (let i = 0; i < length; i++) {
      const t = i / rate
      const u = t % 0.5
      const [f1, f2, f3] = vowels[Math.floor(t * 2)]
      const pitch = 145 + 32 * Math.sin(t * tau * 1.4) + 5 * Math.sin(t * tau * 5.5)
      phase += (tau * pitch) / rate
      const envelope = Math.min(1, u / 0.045, Math.max(0, (0.445 - u) / 0.095))
      let sample = 0
      for (let k = 1; k <= 30; k++) {
        const band = (center: number, width: number) => Math.exp(-0.5 * ((k * pitch - center) / width) ** 2)
        sample +=
          (Math.sin(k * phase) * (0.32 + 2.6 * band(f1, 90) + 1.45 * band(f2, 125) + 0.75 * band(f3, 160))) /
          k
      }
      voice[i] = 0.1 * envelope * (sample + 0.01 * noise())
    }
    const mixed = voice.map((x, i) => x + keys[i] + fan[i])

    async function render(samples: Float32Array, mode: number, bypass = 0, leveling = 0) {
      // Feed trailing silence to include delayed samples in the energy measurement.
      const ctx = new OfflineAudioContext(1, samples.length + rate / 8, rate)
      await ctx.audioWorklet.addModule('/voice-processor.js')
      const gate = new AudioWorkletNode(ctx, 'voice-gate', {
        outputChannelCount: [1],
        processorOptions: { module },
        parameterData: { mode, route: 1, bypass, leveling },
      })
      let failed = false
      gate.onprocessorerror = () => {
        failed = true
      }
      gate.port.onmessage = ({ data }) => {
        if (data === 'fallback') failed = true
      }
      const source = ctx.createBufferSource()
      source.buffer = ctx.createBuffer(1, ctx.length, rate)
      source.buffer.getChannelData(0).set(samples)
      source.connect(gate).connect(ctx.destination)
      source.start()
      const output = (await ctx.startRendering()).getChannelData(0)
      if (failed || !output.every(Number.isFinite))
        throw Error('Voice worklet failed to render finite samples')
      return output
    }

    const energy = (x: Float32Array) => x.reduce((total, sample) => total + sample ** 2, 0)
    const db = (ratio: number) => 10 * Math.log10(ratio)
    const change = (x: Float32Array, y: Float32Array) => db(energy(y) / energy(x))
    const remaining = (x: Float32Array, y: Float32Array) => Math.sqrt(energy(y) / energy(x))
    // Align to the clean reference before measuring mixed-signal retention.
    // Overall output energy alone also counts residual clicks and fan noise.
    function compare(y: Float32Array) {
      let lag = 0
      let best = -Infinity
      for (let offset = 0; offset <= rate / 20; offset += 4) {
        let dot = 0
        for (let i = 0; i < length; i += 16) dot += voice[i] * y[i + offset]
        if (dot > best) {
          best = dot
          lag = offset
        }
      }
      const projection = voice.reduce((total, x, i) => total + x * y[i + lag], 0)
      const power = energy(voice)
      return {
        lagMs: (lag * 1000) / rate,
        gainDb: db((projection / power) ** 2),
        correlation: projection / Math.sqrt(power * energy(y)),
      }
    }
    // A quiet speaker should keep the same first/last syllable energy as
    // the same signal sent over PTT, without opening on isolated clicks.
    const quiet = voice.map((x) => x * 0.075)
    const reports = []
    for (const mode of [1, 2]) {
      const activated = await render(quiet, mode)
      const held = await render(quiet, mode, 1)
      function quietSegment(start: number) {
        // Include the model's delay in both paths.
        const at = Math.round((start + 0.033) * rate)
        return change(held.subarray(at, at + rate * 0.065), activated.subarray(at, at + rate * 0.065))
      }
      reports.push({
        quietStartDb: quietSegment(0),
        quietEndDb: quietSegment(1.86),
        mode,
        // Closed gates can give exactly zero output, so report RMS ratios.
        keyResidualRms: remaining(keys, await render(keys, mode)),
        fanResidualRms: remaining(fan, await render(fan, mode)),
        heldPTTKeyReductionDb: -change(keys, await render(keys, mode, 1)),
        heldPTTFanReductionDb: -change(fan, await render(fan, mode, 1)),
        heldPTTVoicedChangeDb: change(voice, await render(voice, mode, 1)),
        voicedChangeDb: change(voice, await render(voice, mode)),
        mixed: compare(await render(mixed, mode)),
      })
    }
    // The gate and limiter delay the signal by three 10 ms frames plus one
    // render quantum. Check the actual samples, not just their loudness.
    const lag = 3 * 480 + 128
    const clean = (await render(voice, 1)).subarray(lag, lag + length)
    const cleanErrorDb = change(
      voice,
      clean.map((v, i) => v - voice[i]),
    )

    // Model a quiet period followed by speech over a grounded or drifting
    // mains tone. Keep PTT held so a closed gate cannot mask hum.
    const mains = []
    for (const hz of [50, 60.1]) {
      const hum = new Float32Array(4 * rate)
      for (let i = 0; i < hum.length; i++) {
        const phase = (tau * hz * i) / rate
        hum[i] = 0.02 * Math.sin(phase) + 0.012 * Math.cos(phase * 2) + 0.008 * Math.sin(phase * 3 + 0.7)
      }
      // Disconnect the source at 3 s. A learned tone must not be
      // synthesized into silence after the interference disappears.
      hum.fill(0, 3 * rate)
      const input = hum.slice()
      for (let i = 0; i < length; i++) input[rate + i] += voice[i]
      const filtered = (await render(input, 1, 1)).subarray(lag)
      const raw = await render(input, 0, 1)
      const steady = (x: Float32Array) => x.subarray((rate * 3) / 4, rate)
      const spoken = filtered.subarray(rate, rate + length)
      const rawError = input.map((v, i) => v - raw[i])
      mains.push({
        hz,
        heldReductionDb: -change(steady(hum), steady(filtered)),
        speechGainDb: change(voice, spoken),
        speechErrorDb: change(
          voice,
          spoken.map((v, i) => v - voice[i]),
        ),
        rawError: remaining(input, rawError),
        afterStop: filtered.subarray(3.3 * rate).reduce((peak, x) => Math.max(peak, Math.abs(x)), 0),
      })
    }

    // A sustained low note with harmonics can overlap the exact bins
    // of a power supply. Preserve it without a corresponding mains tone.
    const lowNotes = []
    for (const hz of [100, 120]) {
      const note = new Float32Array(length)
      for (let i = 0; i < length; i++) {
        const phase = (tau * hz * i) / rate
        note[i] = 0.08 * Math.sin(phase) + 0.056 * Math.sin(2 * phase) + 0.029 * Math.sin(3 * phase)
      }
      const tail = (x: Float32Array) => x.subarray(rate, 1.8 * rate)
      const processed = (await render(note, 1, 1)).subarray(lag)
      lowNotes.push(change(tail(note), tail(processed)))
    }

    // Start with a nearby speaker over two quieter, offset talkers. Then
    // leave the background running to see if it keeps the mic open.
    const cafe = new Float32Array(2 * length)
    for (let i = 0; i < cafe.length; i++)
      cafe[i] = (voice[i] ?? 0) + 0.065 * (voice[(i + 8300) % length] + voice[(i + 16900) % length])
    const far = (x: Float32Array) => x.subarray(length + rate / 4, 2 * length)
    const typing = voice.map((x, i) => x + keys[i])
    // First differences give more weight to short, high-frequency errors.
    const edges = (x: Float32Array) => x.subarray(1).map((sample, i) => sample - x[i])
    const callout = new Float32Array(5 * rate)
    callout.set(voice)
    callout.set(quiet, 2.5 * rate)
    const rooms = []
    for (const gain of [0, 1]) {
      const focused = (await render(cafe, 2, 0, gain)).subarray(lag)
      const withKeys = (await render(typing, 2, 0, gain)).subarray(lag, lag + length)
      const resumed = (await render(callout, 2, 0, gain)).subarray(lag + 2.5 * rate, lag + 2.75 * rate)
      rooms.push({
        gain,
        resumedQuietDb: change(quiet.subarray(0, rate / 4), resumed),
        nearGainDb: change(voice, focused.subarray(0, length)),
        farRms: remaining(far(cafe), far(focused)),
        typingEdgeErrorDb: change(edges(voice), edges(withKeys.map((v, i) => v - voice[i]))),
        typingGainDb: change(voice, withKeys),
      })
    }

    // A quiet speaker pauses, resumes at the same level and then gets louder.
    // Compare matched intervals with and without local automatic gain.
    const sequence = new Float32Array(6 * rate)
    sequence.set(quiet)
    sequence.set(quiet, 2.5 * rate)
    sequence.set(voice.subarray(0, rate), 4.5 * rate)
    const leveling = []
    for (const mode of [1, 2]) {
      const fixed = await render(sequence, mode)
      const leveled = await render(sequence, mode, 0, 1)
      function gainAt(seconds: number) {
        const start = lag + seconds * rate
        const end = start + rate / 4
        return change(fixed.subarray(start, end), leveled.subarray(start, end))
      }
      leveling.push({
        mode,
        first: gainAt(0),
        quiet: gainAt(1.75),
        resumed: gainAt(2.5),
        sustained: gainAt(4),
        normal: gainAt(5),
        peak: leveled.reduce((max, value) => Math.max(max, Math.abs(value)), 0),
        keysOnly: remaining(keys, await render(keys, mode, 0, 1)),
        fanOnly: remaining(fan, await render(fan, mode, 0, 1)),
      })
    }
    return {
      reports,
      mains,
      lowNotes,
      rooms,
      cleanErrorDb,
      leveling,
      disabledPTTKeyChangeDb: change(keys, await render(keys, 0, 1)),
    }
  })
  await info.attach('synthetic-noise', { body: JSON.stringify(metrics), contentType: 'application/json' })
  console.log(
    'Offline voice worklet',
    metrics.reports,
    metrics.mains,
    metrics.lowNotes,
    metrics.rooms,
    metrics.leveling,
  )
  expect(Math.abs(metrics.disabledPTTKeyChangeDb)).toBeLessThan(0.1)
  for (const report of metrics.reports) {
    const strong = report.mode === 2
    expect(report.quietStartDb).toBeGreaterThan(-3)
    expect(report.quietEndDb).toBeGreaterThan(-3)
    expect(report.keyResidualRms).toBeLessThan(strong ? 0.1 : 0.2)
    expect(report.fanResidualRms).toBeLessThan(strong ? 0.1 : 0.2)
    expect(report.heldPTTKeyReductionDb).toBeGreaterThan(strong ? 28 : 25)
    expect(report.heldPTTFanReductionDb).toBeGreaterThan(12)
    expect(report.heldPTTVoicedChangeDb).toBeGreaterThan(-4)
    expect(report.voicedChangeDb).toBeGreaterThan(-4)
    expect(report.voicedChangeDb).toBeLessThan(2)
    expect(report.mixed.correlation).toBeGreaterThan(0.85)
    expect(report.mixed.gainDb).toBeGreaterThan(-4)
    expect(report.mixed.lagMs).toBeLessThan(40)
  }
  for (const tone of metrics.mains) {
    expect(tone.heldReductionDb).toBeGreaterThan(40)
    expect(Math.abs(tone.speechGainDb)).toBeLessThan(1)
    expect(tone.speechErrorDb).toBeLessThan(-14)
    expect(tone.rawError).toBeLessThan(0.01)
    expect(tone.afterStop).toBeLessThan(0.001)
  }
  for (const gain of metrics.lowNotes) expect(Math.abs(gain)).toBeLessThan(1.5)
  for (const room of metrics.rooms) {
    expect(Math.abs(room.resumedQuietDb)).toBeLessThan(1.5)
    expect(Math.abs(room.nearGainDb)).toBeLessThan(1)
    expect(room.farRms).toBeLessThan(0.15)
    expect(room.typingEdgeErrorDb).toBeLessThan(-7.5)
    expect(Math.abs(room.typingGainDb)).toBeLessThan(2)
  }
  const [balanced, strong] = metrics.reports
  expect(metrics.cleanErrorDb).toBeLessThan(-16)
  expect(balanced.heldPTTFanReductionDb).toBeGreaterThan(20)
  for (const leveling of metrics.leveling) {
    expect(Math.abs(leveling.first)).toBeLessThan(1.5)
    expect(leveling.quiet).toBeGreaterThan(5)
    expect(Math.abs(leveling.resumed - leveling.quiet)).toBeLessThan(2)
    expect(leveling.sustained).toBeGreaterThan(7)
    expect(leveling.sustained).toBeLessThan(9.6)
    expect(Math.abs(leveling.normal)).toBeLessThan(1)
    expect(leveling.peak).toBeLessThanOrEqual(0.881)
    expect(leveling.keysOnly).toBeLessThan(0.01)
    expect(leveling.fanOnly).toBeLessThan(0.01)
  }
  expect(strong.heldPTTKeyReductionDb).toBeGreaterThanOrEqual(balanced.heldPTTKeyReductionDb - 1)
  expect(strong.heldPTTFanReductionDb).toBeGreaterThan(balanced.heldPTTFanReductionDb + 3)
})

test('overlapping voices retain headroom without clipping or boosting quiet passages', async ({ page }) => {
  await page.goto('/mark.svg')
  const mix = await page.evaluate(async () => {
    const rate = 48000
    const ctx = new OfflineAudioContext(1, rate, rate)
    await ctx.audioWorklet.addModule('/voice-processor.js')
    const source = ctx.createBufferSource()
    source.buffer = ctx.createBuffer(1, rate, rate)
    const input = source.buffer.getChannelData(0)
    for (let i = 0; i < rate; i++) {
      const phase = (2 * Math.PI * i) / rate
      input[i] = 0.16 * Math.sin(375 * phase)
      if (i >= 9591 && i <= 18047)
        input[i] += 0.82 * (Math.sin(187 * phase) + Math.cos(431 * phase) + Math.cos(258 * phase))
    }
    input[9600] = 3.5
    const node = new AudioWorkletNode(ctx, 'voice-mix', { outputChannelCount: [1] })
    source.connect(node).connect(ctx.destination)
    source.start()
    const rendered = (await ctx.startRendering()).getChannelData(0)
    const lag = rendered.findIndex((x) => x !== 0) - 1
    const peak = (samples: Float32Array) => samples.reduce((p, s) => Math.max(p, Math.abs(s)), 0)
    let err = 0
    for (let i = 0; i < 9000; i++) err = Math.max(err, Math.abs(input[i] - rendered[i + lag]))
    return {
      lag,
      err,
      peak: peak(rendered),
      recovered: peak(rendered.subarray(44000)),
      overlap: peak(rendered.subarray(11000, 17000)),
    }
  })
  expect(mix.lag).toBeGreaterThan(0)
  expect(mix.lag).toBeLessThanOrEqual(240)
  expect(mix.err).toBeLessThan(1e-6)
  expect(mix.peak).toBeLessThanOrEqual(0.881)
  expect(mix.overlap).toBeGreaterThan(0.5)
  expect(mix.recovered).toBeCloseTo(0.16, 2)
})
