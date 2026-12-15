import { expect, test } from '@playwright/test'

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

    async function render(samples: Float32Array, mode: number, bypass = 0) {
      // Feed trailing silence to include delayed samples in the energy measurement.
      const ctx = new OfflineAudioContext(1, length + rate / 8, rate)
      await ctx.audioWorklet.addModule('/voice-processor.js')
      const gate = new AudioWorkletNode(ctx, 'voice-gate', {
        outputChannelCount: [1],
        processorOptions: { module },
        parameterData: { mode, route: 1, bypass },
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
    const reports = []
    for (const mode of [1, 2]) {
      reports.push({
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
    return { reports, disabledPTTKeyChangeDb: change(keys, await render(keys, 0, 1)) }
  })
  await info.attach('synthetic-noise', { body: JSON.stringify(metrics), contentType: 'application/json' })
  console.log('Offline voice worklet', metrics.reports)
  expect(Math.abs(metrics.disabledPTTKeyChangeDb)).toBeLessThan(0.1)
  for (const report of metrics.reports) {
    const strong = report.mode === 2
    expect(report.keyResidualRms).toBeLessThan(strong ? 0.1 : 0.2)
    expect(report.fanResidualRms).toBeLessThan(strong ? 0.1 : 0.2)
    expect(report.heldPTTKeyReductionDb).toBeGreaterThan(8)
    expect(report.heldPTTFanReductionDb).toBeGreaterThan(12)
    expect(report.heldPTTVoicedChangeDb).toBeGreaterThan(-4)
    expect(report.voicedChangeDb).toBeGreaterThan(-4)
    expect(report.voicedChangeDb).toBeLessThan(2)
    expect(report.mixed.correlation).toBeGreaterThan(0.85)
    expect(report.mixed.gainDb).toBeGreaterThan(-4)
    expect(report.mixed.lagMs).toBeLessThan(40)
  }
  const [balanced, strong] = metrics.reports
  expect(strong.heldPTTKeyReductionDb).toBeGreaterThanOrEqual(balanced.heldPTTKeyReductionDb - 1)
  expect(strong.heldPTTFanReductionDb).toBeGreaterThan(balanced.heldPTTFanReductionDb + 3)
})
