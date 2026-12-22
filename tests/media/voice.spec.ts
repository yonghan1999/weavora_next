import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  // Isolate Web Audio but use the app origin, Vite modules and Chromium audio devices.
  await page.route('**/voice-test', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Voice</title>' }),
  )
  await page.goto('/voice-test')
})

test('microphone → worklet → peer, device changes, PTT and private monitoring', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const module = '/src/media/audio.ts'
    const { Voice, audioDefaults }: typeof import('../../src/media/audio') = await import(module)
    const errors: string[] = []
    const report = (msg: string) => errors.push(msg)
    const a = new Voice(audioDefaults, report)
    const b = new Voice({ ...audioDefaults, muted: true }, report)
    const track = a.track
    await Promise.all([a.open(), b.open()])
    b.remote('a', track)

    // Chromium emits a narrow tone every 500 ms. Check actual samples.
    async function audible() {
      for (let i = 0; i < 150; i++) {
        if (b.speaking('a') && b.level('a') > 0.1) return true
        await new Promise((resolve) => setTimeout(resolve, 15))
      }
      return false
    }
    const vad = await audible()
    const { inputs, outputs } = await a.devices()
    await a.configure({ input: inputs[0].deviceId, output: outputs[0].deviceId, ptt: true })
    // Drain any already-rendered frames, then check a complete device cycle.
    await new Promise((resolve) => setTimeout(resolve, 300))
    let waiting = !track.enabled
    for (let i = 0; i < 45; i++) {
      if (b.level('a') > 0.1) waiting = false
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    a.press(true)
    const pushed = track.enabled && (await audible())
    a.press(false)
    const released = !track.enabled
    await a.configure({ ptt: false })
    const privateTest = (await a.test(true)) && !track.enabled
    await a.test(false)
    const resumed = track.enabled && track === a.track
    await a.configure({ muted: true })
    const muted = !a.available && !track.enabled && !b.available
    b.remote('a', null)
    const detached = !b.speaking('a')
    a.close()
    b.close()
    return {
      errors,
      vad,
      waiting,
      pushed,
      released,
      privateTest,
      resumed,
      muted,
      detached,
      ended: track.readyState,
    }
  })
  expect(result).toEqual({
    errors: [],
    vad: true,
    waiting: true,
    pushed: true,
    released: true,
    privateTest: true,
    resumed: true,
    muted: true,
    detached: true,
    ended: 'ended',
  })
})

test('denied or late permission never publishes microphone samples', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const module = '/src/media/audio.ts'
    const { Voice, audioDefaults }: typeof import('../../src/media/audio') = await import(module)
    const errors: string[] = []
    const media = navigator.mediaDevices
    const original = media.getUserMedia.bind(media)
    media.getUserMedia = async () => {
      throw new DOMException('', 'NotAllowedError')
    }
    const voice = new Voice(audioDefaults, (msg) => errors.push(msg))
    await voice.open()
    const listenOnly = !voice.available && !voice.track.enabled && voice.track.readyState === 'live'
    const stream = await original({ audio: true })
    media.getUserMedia = async () => stream
    const pending = voice.open()
    voice.close()
    await pending
    return { errors, listenOnly, released: !stream.active }
  })
  expect(result.listenOnly).toBe(true)
  expect(result.errors).toEqual([expect.stringContaining('权限')])
  expect(result.released).toBe(true)
})

test('four-person local WebRTC mesh carries Opus in all twelve directions', async ({
  browser,
  page,
}, info) => {
  const duration = Math.max(5000, Number(process.env.VOICE_TEST_MS) || 5000)
  test.setTimeout(duration + 40000)
  const cdp = await browser.newBrowserCDPSession()
  await page.exposeFunction('processTimes', async () => {
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
    return processInfo.reduce((total, p) => total + p.cpuTime, 0)
  })

  const result = await page.evaluate(async (duration) => {
    const audioModule = '/src/media/audio.ts'
    const linkModule = '/src/rtc/rtcLink.ts'
    const { Voice, audioDefaults }: typeof import('../../src/media/audio') = await import(audioModule)
    const { Link }: typeof import('../../src/rtc/rtcLink') = await import(linkModule)
    const cpu = (window as unknown as { processTimes: () => Promise<number> }).processTimes
    const errors: string[] = []
    const voices = Array.from(
      { length: 4 },
      (_, i) => new Voice({ ...audioDefaults, muted: i === 0 }, (msg) => errors.push(msg)),
    )
    const links: InstanceType<typeof Link>[] = []
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const pair = async (i: number, j: number) => {
      const a = new Link([])
      const b = new Link([])
      links.push(a, b)
      const response = await b.describe(await a.describe())
      await a.pc.setRemoteDescription({ type: 'answer', sdp: response })
      await Promise.all([a.enable(voices[i].track), b.enable(voices[j].track)])
      voices[i].remote(String(j), a.remoteTrack)
      voices[j].remote(String(i), b.remoteTrack)
    }

    async function snapshot() {
      let bytes = 0
      let opus = 0
      for (const link of links) {
        const stats = await link.pc.getStats()
        const mic = link.pc.getTransceivers().find((t) => t.receiver.track === link.remoteTrack)!
        stats.forEach((row) => {
          if (row.kind !== 'audio' || row.mid !== mic.mid) return
          if (row.type === 'outbound-rtp') bytes += row.bytesSent
          if (
            row.type === 'inbound-rtp' &&
            row.packetsReceived > 0 &&
            stats.get(row.codecId)?.mimeType.toLowerCase() === 'audio/opus'
          )
            opus++
        })
      }
      return { bytes, opus, cpu: await cpu(), time: performance.now() }
    }

    try {
      await Promise.all(voices.map((v) => v.open()))
      await Promise.all(voices.flatMap((_, i) => voices.slice(0, i).map((_, j) => pair(i, j))))
      await delay(1000)
      // One participant begins muted and only grants access after connecting.
      await voices[0].configure({ muted: false })
      const first = await snapshot()
      const heard = new Set<string>()
      let minimum = 12
      let since = first.time
      while (performance.now() - first.time < duration) {
        voices.forEach((v, i) =>
          voices.forEach((_, j) => {
            if (i !== j && v.speaking(String(j))) heard.add(i + '-' + j)
          }),
        )
        await delay(50)
        if (performance.now() - since >= 4500) {
          minimum = Math.min(minimum, heard.size)
          since = performance.now()
          heard.clear()
        }
      }
      const last = await snapshot()
      if (last.time - since > 2000) minimum = Math.min(minimum, heard.size)
      const elapsed = last.time - first.time
      return {
        errors,
        audibleLinks: minimum,
        opusLinks: last.opus,
        elapsedMs: Math.round(elapsed),
        totalAudioPayloadKbps: Math.round(((last.bytes - first.bytes) * 8) / elapsed),
        browserCpuPercentOfOneCore: Math.round(((last.cpu - first.cpu) * 100000) / elapsed),
      }
    } finally {
      voices.forEach((v) => v.close())
      links.forEach((l) => l.close())
    }
  }, duration)
  await cdp.detach()
  await info.attach('mesh-voice', { body: JSON.stringify(result), contentType: 'application/json' })
  console.log('Local mesh', result)
  expect(result.errors).toEqual([])
  expect(result.opusLinks).toBe(12)
  expect(result.audibleLinks).toBe(12)
  expect(result.totalAudioPayloadKbps).toBeGreaterThan(0)
})

test('private monitor and pre-PTT samples do not cross the send boundary', async ({ page }) => {
  const samples = await page.evaluate(async () => {
    const url = '/node_modules/@micdrop/rnnoise/wasm/rnnoise.wasm?url'
    const { default: wasm } = await import(url)
    const module = await WebAssembly.compile(await (await fetch(wasm)).arrayBuffer())
    // All route changes are on exact render quantum boundaries. Exercise a
    // live filter with buffered audio as well as a closed PTT microphone.
    const rate = 48000
    const span = 128 * 64
    const ctx = new OfflineAudioContext(1, 5 * span, rate)
    await ctx.audioWorklet.addModule('/voice-processor.js')
    const gate = new AudioWorkletNode(ctx, 'voice-gate', {
      outputChannelCount: [1],
      processorOptions: { module },
      parameterData: { mode: 1, bypass: 1, route: 2 },
    })
    const route = gate.parameters.get('route')!
    route.setValueAtTime(1, span / rate)
    route.setValueAtTime(0, (2 * span) / rate)
    route.setValueAtTime(1, (3 * span) / rate)
    const buffer = ctx.createBuffer(1, ctx.length, rate)
    const data = buffer.getChannelData(0)
    for (let i = 0; i < data.length; i++)
      if (i < span || (i >= 2 * span && i < 3 * span) || i >= 4 * span)
        data[i] = Math.sin((i * Math.PI * 2 * 440) / rate) * 0.25
    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(gate).connect(ctx.destination)
    source.start()
    const result = (await ctx.startRendering()).getChannelData(0)
    return Array.from({ length: 5 }, (_, i) =>
      result.subarray(i * span, (i + 1) * span).reduce((peak, x) => Math.max(peak, Math.abs(x)), 0),
    )
  })
  expect(samples[0]).toBeGreaterThan(0.1)
  expect(samples.slice(1, 4)).toEqual([0, 0, 0])
  expect(samples[4]).toBeGreaterThan(0.1)
})

test('a missing model falls back to the basic voice path and retains mute controls', async ({ page }) => {
  await page.route(/\.wasm$/, (route) => route.fulfill({ status: 503, body: '' }))
  const result = await page.evaluate(async () => {
    const path = '/src/media/audio.ts'
    const { Voice, audioDefaults }: typeof import('../../src/media/audio') = await import(path)
    const warnings: string[] = []
    const voice = new Voice(audioDefaults, (message) => warnings.push(message))
    try {
      await voice.open()
      for (let i = 0; i < 100 && !voice.speaking(); i++) await new Promise((r) => setTimeout(r, 20))
      const audible = voice.track.enabled && voice.speaking()
      await voice.configure({ muted: true })
      return { warnings, audible, muted: !voice.track.enabled && !voice.available }
    } finally {
      voice.close()
    }
  })
  expect(result).toEqual({ warnings: [expect.stringContaining('系统降噪')], audible: true, muted: true })
})
