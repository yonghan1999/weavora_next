import { expect, test, type Page } from '@playwright/test'
import type { AudioPrefs } from '../../src/media/audio'

async function microphone(page: Page, prefs: Partial<AudioPrefs> = {}, deferDevice = false) {
  await page.goto('/mark.svg')
  return page.evaluateHandle(
    async ({ prefs, deferDevice }) => {
      const path = '/src/media/audio.ts'
      const { Voice, audioDefaults }: typeof import('../../src/media/audio') = await import(path)
      const ctx = new AudioContext({ sampleRate: 48000 })
      await ctx.resume()
      const oscillator = ctx.createOscillator()
      // Four complete cycles per analyser window. The low tone also lies
      // below the enhanced gate's rumble cutoff regardless of start phase.
      oscillator.frequency.value = 93.75
      const level = ctx.createGain()
      level.gain.value = 0.01
      oscillator.connect(level)
      oscillator.start()
      const requests: MediaTrackConstraints[] = []
      const updates: MediaTrackConstraints[] = []
      const captures: MediaStreamTrack[] = []
      // Observe the actual worklet control and inject runtime failures
      // without replacing its processing or reaching into Voice's graph.
      let gate: AudioWorkletNode
      const processors: { node: AudioWorkletNode; name: string; stopped: boolean }[] = []
      window.AudioWorkletNode = class extends AudioWorkletNode {
        constructor(...args: ConstructorParameters<typeof AudioWorkletNode>) {
          super(...args)
          if (args[1] === 'voice-gate') gate = this
          const processor = { node: this, name: args[1], stopped: false }
          processors.push(processor)
          this.port.addEventListener('message', ({ data }) => {
            if (data === 'stopped') processor.stopped = true
          })
        }
      }
      let release!: () => void
      const fallback = new Promise<void>((resolve) => {
        release = resolve
      })
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        if (typeof constraints?.audio !== 'object') throw Error('Missing audio settings')
        requests.push(constraints.audio)
        const input = ctx.createMediaStreamDestination()
        level.connect(input)
        captures.push(input.stream.getAudioTracks()[0])
        if (deferDevice) {
          input.stream.getAudioTracks()[0].applyConstraints = async (settings) => {
            updates.push(settings ?? {})
          }
          await fallback
        }
        return input.stream
      }
      const warnings: string[] = []
      const voice = new Voice({ ...audioDefaults, ...prefs }, (msg) => {
        warnings.push(msg)
        release()
      })
      await voice.open()
      const track = voice.track
      const analyser = ctx.createAnalyser()
      ctx.createMediaStreamSource(new MediaStream([track])).connect(analyser)
      const buffer = new Float32Array(analyser.fftSize)
      function rms() {
        analyser.getFloatTimeDomainData(buffer)
        return Math.sqrt(buffer.reduce((sum, x) => sum + x * x, 0) / buffer.length)
      }
      return {
        voice,
        level,
        captures,
        processors,
        leveling: () => gate.parameters.get('leveling')?.value,
        failModel: () => gate.port.dispatchEvent(new MessageEvent('message', { data: 'fallback' })),
        // Chromium 158 routes "error" here, while 160 uses "processorerror".
        // Exercise the installed callback independently of the browser's event routing.
        failProcessor: () => gate.onprocessorerror!(new ErrorEvent('processorerror')),
        requests,
        profiles: () =>
          requests.map(({ noiseSuppression, echoCancellation, autoGainControl }) => [
            noiseSuppression,
            echoCancellation,
            autoGainControl,
          ]),
        updates,
        warnings,
        track,
        rms,
        async dispose() {
          voice.close()
          oscillator.stop()
          await ctx.close()
        },
      }
    },
    { prefs, deferDevice },
  )
}

test('device changes, mute and leave release mic listeners and retire both audio processors', async ({
  page,
}) => {
  const mic = await microphone(page, { rawVoice: true })
  try {
    const sample = await mic.evaluate(async ({ voice, track, captures, processors, warnings }) => {
      const live = () => captures.filter((t) => t.readyState === 'live').length
      const counts = [live()]
      // The first switch replaces the basic gate with an RNNoise processor.
      for (const change of [{ rawVoice: false }, { input: 'second' }, { muted: true }, { muted: false }]) {
        await voice.configure(change)
        counts.push(live())
      }
      voice.close()
      return {
        counts: [...counts, live()],
        outgoing: track.readyState,
        handlers: captures.filter((t) => t.onmute || t.onunmute || t.onended).length,
        nodes: processors.map((p) => p.name).sort(),
        warnings,
      }
    })
    expect(sample).toEqual({
      counts: [1, 1, 1, 0, 1, 0],
      outgoing: 'ended',
      handlers: 0,
      nodes: ['voice-gate', 'voice-gate', 'voice-mix'],
      warnings: [],
    })
    await expect
      .poll(() =>
        mic.evaluate(({ processors }) =>
          processors.every(
            ({ node, stopped }) =>
              stopped && !node.onprocessorerror && !node.port.onmessage && node.context.state === 'closed',
          ),
        ),
      )
      .toBe(true)
  } finally {
    await mic.evaluate((m) => m.dispose())
  }
})

test('balanced denoises once and changing mic profiles preserves the outgoing track', async ({ page }) => {
  const mic = await microphone(page, { agc: false })
  try {
    const result = await mic.evaluate(async ({ voice, profiles, warnings, track }) => {
      await voice.configure({ strongNoise: true })
      await voice.configure({ strongNoise: false })
      await voice.configure({ noise: false, echo: false, agc: true })
      return {
        requests: profiles(),
        live: track === voice.track && track.readyState === 'live' && track.enabled,
        warnings,
      }
    })
    expect(result).toEqual({
      requests: [
        [false, true, false],
        [true, true, false],
        [false, true, false],
        [false, false, true],
      ],
      live: true,
      warnings: [],
    })
  } finally {
    await mic.evaluate((m) => m.dispose())
  }
})

test('balanced and strong adjust gain locally without reopening the mic and never stacks gain controls', async ({
  page,
}) => {
  const mic = await microphone(page)
  try {
    const local = () => mic.evaluate((m) => m.leveling())
    await expect.poll(local).toBe(1)
    await mic.evaluate(({ voice }) => voice.configure({ agc: false }))
    await expect.poll(local).toBe(0)
    await mic.evaluate(({ voice }) => voice.configure({ agc: true }))
    await expect.poll(local).toBe(1)
    expect(await mic.evaluate(({ profiles }) => profiles())).toEqual([[false, true, false]])

    await mic.evaluate(({ voice }) => voice.configure({ strongNoise: true }))
    await expect.poll(local).toBe(1)
    await mic.evaluate(({ voice }) => voice.configure({ agc: false }))
    await expect.poll(local).toBe(0)
    await mic.evaluate(({ voice }) => voice.configure({ agc: true }))
    await expect.poll(local).toBe(1)
    await mic.evaluate(({ voice }) => voice.configure({ strongNoise: false }))
    await expect.poll(local).toBe(1)
    await mic.evaluate(({ voice }) => voice.configure({ rawVoice: true }))
    await expect.poll(local).toBe(0)
    await mic.evaluate(({ voice }) => voice.configure({ rawVoice: false, noise: false }))
    await expect.poll(local).toBe(0)
    expect(await mic.evaluate(({ profiles }) => profiles())).toEqual([
      [false, true, false],
      [true, true, false],
      [false, true, false],
      [false, true, false],
      [false, true, true],
    ])
    expect(
      await mic.evaluate(({ track, voice, warnings }) => [track === voice.track, track.enabled, warnings]),
    ).toEqual([true, true, []])
  } finally {
    await mic.evaluate((m) => m.dispose())
  }
})

for (const strongNoise of [false, true]) {
  for (const failure of ['failModel', 'failProcessor'] as const) {
    test(`${strongNoise ? 'strong' : 'balanced'} restores system gain after a runtime error (${failure})`, async ({
      page,
    }) => {
      const mic = await microphone(page, { strongNoise })
      try {
        await expect.poll(() => mic.evaluate((m) => m.leveling())).toBe(1)
        await mic.evaluate((m, failure) => m[failure](), failure)
        await expect
          .poll(() => mic.evaluate(({ voice, track }) => voice.available && track.enabled))
          .toBe(true)
        // Only a model failure keeps the gate connected and rendering.
        if (failure === 'failModel') await expect.poll(() => mic.evaluate((m) => m.leveling())).toBe(0)
        else
          expect(await mic.evaluate(({ warnings }) => warnings)).toContainEqual(
            expect.stringContaining('语音处理已中断'),
          )
        await mic.evaluate(({ voice }) => voice.configure({ agc: false }))
        expect(await mic.evaluate(({ profiles }) => profiles())).toEqual([
          [strongNoise, true, false],
          [true, true, true],
          [true, true, false],
        ])
      } finally {
        await mic.evaluate((m) => m.dispose())
      }
    })
  }
}

test('raw voice bypasses both denoisers and automatic gain, retaining echo and the previous profile', async ({
  page,
}) => {
  const mic = await microphone(page, { strongNoise: true, agc: true })
  try {
    await mic.evaluate(({ voice }) => voice.configure({ rawVoice: true }))
    // The neural gate rejects this pure tone. Raw voice passes it at unity.
    await expect.poll(() => mic.evaluate(({ rms }) => rms())).toBeGreaterThan(0.0065)
    const result = await mic.evaluate(async ({ voice, profiles, warnings, track }) => {
      await voice.configure({ echo: false })
      await voice.configure({ rawVoice: false })
      return {
        requests: profiles(),
        live: track === voice.track && track.enabled,
        warnings,
      }
    })
    expect(result).toEqual({
      requests: [
        [true, true, false],
        [false, true, false],
        [false, false, false],
        [true, false, false],
      ],
      live: true,
      warnings: [],
    })
    await expect.poll(() => mic.evaluate(({ rms }) => rms())).toBe(0)
  } finally {
    await mic.evaluate((m) => m.dispose())
  }
})

test('raw voice keeps activation, push-to-talk, private monitoring and mute boundaries', async ({ page }) => {
  const mic = await microphone(page, { rawVoice: true })
  try {
    const sample = () => mic.evaluate(({ rms }) => rms())
    await expect.poll(sample).toBeGreaterThan(0.0065)
    await mic.evaluate(({ level }) => {
      level.gain.value = 0.001
    })
    await expect.poll(sample).toBe(0)
    await mic.evaluate(async ({ voice }) => {
      await voice.configure({ ptt: true })
      voice.press(true)
    })
    await expect.poll(sample).toBeGreaterThan(0.0006)
    await mic.evaluate(({ voice }) => voice.test(true))
    await expect.poll(sample).toBe(0)
    expect(await mic.evaluate(({ track }) => track.enabled)).toBe(false)
    await mic.evaluate(async ({ voice }) => {
      voice.press(false)
      await voice.test(false)
      await voice.configure({ muted: true })
      await voice.configure({ rawVoice: false })
      await voice.configure({ rawVoice: true })
    })
    expect(
      await mic.evaluate(({ requests, track, voice }) => [requests.length, track.enabled, voice.available]),
    ).toEqual([1, false, false])
  } finally {
    await mic.evaluate((m) => m.dispose())
  }
})

test('raw voice skips the model and disables system fallback when returning from balanced', async ({
  page,
}) => {
  let loads = 0
  await page.route(/\.wasm$/, (route) => {
    loads++
    return route.fulfill({ status: 503, body: '' })
  })
  const mic = await microphone(page, { rawVoice: true, agc: true })
  try {
    expect(loads).toBe(0)
    expect(await mic.evaluate(({ warnings }) => warnings)).toEqual([])
    const result = await mic.evaluate(async ({ voice, profiles, warnings }) => {
      await voice.configure({ rawVoice: false })
      await voice.configure({ rawVoice: true })
      return { requests: profiles(), warnings }
    })
    expect(loads).toBe(1)
    expect(result).toEqual({
      requests: [
        [false, true, false],
        [true, true, true],
        [false, true, false],
      ],
      warnings: [expect.stringContaining('系统降噪')],
    })
  } finally {
    await mic.evaluate((m) => m.dispose())
  }
})

test('a late model failure cannot switch a raw microphone to system suppression', async ({ page }) => {
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(/\.wasm$/, async (route) => {
    await pending
    await route.fulfill({ status: 503, body: '' })
  })
  const mic = await microphone(page, { rawVoice: true, agc: true })
  try {
    const loading = page.waitForRequest(/\.wasm$/)
    const enable = mic.evaluate(({ voice }) => voice.configure({ rawVoice: false }))
    await loading
    await mic.evaluate(({ voice }) => voice.configure({ rawVoice: true }))
    release()
    await enable
    expect(
      await mic.evaluate(({ profiles, warnings, track }) => [profiles(), warnings, track.enabled]),
    ).toEqual([
      [
        [false, true, false],
        [false, true, false],
      ],
      [],
      true,
    ])
  } finally {
    release()
    await mic.evaluate((m) => m.dispose())
  }
})

test('when RNNoise fails, balanced requests browser suppression before opening the device', async ({
  page,
}) => {
  await page.route(/\.wasm$/, (route) => route.fulfill({ status: 503, body: '' }))
  const mic = await microphone(page, { agc: false })
  try {
    const result = await mic.evaluate(({ requests, warnings }) => ({ requests, warnings }))
    expect(result.requests).toEqual([
      expect.objectContaining({ noiseSuppression: true, echoCancellation: true, autoGainControl: false }),
    ])
    expect(result.warnings).toEqual([expect.stringContaining('系统降噪')])
  } finally {
    await mic.evaluate((m) => m.dispose())
  }
})

for (const strongNoise of [false, true]) {
  test(`late worklet failure restores system processing during permission request (${strongNoise ? 'strong' : 'balanced'})`, async ({
    page,
  }) => {
    // A valid, empty module compiles on the main thread, then fails to
    // initialize inside the worklet while the permission dialog is open.
    await page.route(/\.wasm$/, (route) =>
      route.fulfill({
        contentType: 'application/wasm',
        body: Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]),
      }),
    )
    const mic = await microphone(page, { strongNoise }, true)
    try {
      const result = await mic.evaluate(({ profiles, updates, track, warnings }) => ({
        requests: profiles(),
        updates,
        live: track.enabled,
        warnings,
      }))
      expect(result).toEqual({
        requests: [[strongNoise, true, false]],
        updates: [
          expect.objectContaining({ noiseSuppression: true, echoCancellation: true, autoGainControl: true }),
        ],
        live: true,
        warnings: [expect.stringContaining('系统降噪')],
      })
    } finally {
      await mic.evaluate((m) => m.dispose())
    }
  })
}

test('low mic volume scales the outgoing audio without closing activation, and zero immediately disables it', async ({
  page,
}) => {
  // Isolate the basic voice detector. A quiet 93.75 Hz tone is above its
  // threshold, but a quarter of that amplitude cannot open the gate.
  const mic = await microphone(page, { noise: false, gain: 25 })
  try {
    const sample = () => mic.evaluate((m) => m.rms())
    await expect.poll(sample).toBeGreaterThan(0.0015)
    const quiet = await sample()
    await mic.evaluate((m) => m.voice.configure({ gain: 100 }))
    await expect.poll(sample).toBeGreaterThan(0.0065)
    const full = await sample()
    expect(quiet / full).toBeCloseTo(0.25, 1)
    const enabled = await mic.evaluate(async ({ voice, track }) => {
      await voice.configure({ gain: 0 })
      return track.enabled
    })
    expect(enabled).toBe(false)
    await expect.poll(sample).toBe(0)
    await mic.evaluate((m) => m.voice.configure({ gain: 25 }))
    await expect.poll(sample).toBeGreaterThan(0.0015)
    expect(await mic.evaluate((m) => [m.requests.length, m.warnings])).toEqual([1, []])
  } finally {
    await mic.evaluate((m) => m.dispose())
  }
})

test('private mic check detects overload before processing and never sends it to a teammate', async ({
  page,
}) => {
  const mic = await microphone(page, { gain: 20 })
  try {
    await mic.evaluate(async ({ voice }) => voice.test(true))
    expect(await mic.evaluate(({ voice }) => voice.overloaded)).toBe(false)
    await mic.evaluate(({ level }) => {
      level.gain.value = 2
    })
    await expect.poll(() => mic.evaluate(({ voice }) => voice.overloaded)).toBe(true)
    await expect.poll(() => mic.evaluate(({ rms }) => rms())).toBe(0)
    expect(await mic.evaluate(({ track }) => track.enabled)).toBe(false)
    await mic.evaluate(async ({ voice, level }) => {
      level.gain.value = 0.01
      await voice.test(false)
    })
    expect(await mic.evaluate(({ voice }) => voice.overloaded)).toBe(false)
  } finally {
    await mic.evaluate((m) => m.dispose())
  }
})
