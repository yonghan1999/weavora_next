import { expect, test } from '@playwright/test'
import { voiceRate } from '../../src/relay/relayPolicy'

test.beforeEach(async ({ page }) => {
  await page.route('**/relay-audio-test', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Relay audio</title>' }),
  )
  await page.goto('/relay-audio-test')
})

test('both relay directions carry distinct Opus tones across reordering, loss and a route change', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const path = '/src/relay/relayVoice.ts'
    const { RelayVoice }: typeof import('../../src/relay/relayVoice') = await import(path)
    const errors: string[] = []
    const report = (message: string) => errors.push(message)
    const ctx = new AudioContext({ sampleRate: 48000 })
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    const tone = (frequency: number) => {
      const destination = ctx.createMediaStreamDestination()
      destination.channelCount = 1
      const oscillator = ctx.createOscillator()
      oscillator.frequency.value = frequency
      oscillator.connect(destination)
      oscillator.start()
      return destination.stream.getAudioTracks()[0]
    }
    const listen = (track: MediaStreamTrack) => {
      const meter = ctx.createAnalyser()
      meter.fftSize = 1024
      meter.smoothingTimeConstant = 0
      ctx.createMediaStreamSource(new MediaStream([track])).connect(meter)
      const powers = new Float32Array(meter.frequencyBinCount)
      return () => {
        meter.getFloatFrequencyData(powers)
        const loudest = Math.max(...powers)
        return loudest > -35 ? (powers.indexOf(loudest) * ctx.sampleRate) / meter.fftSize : 0
      }
    }
    let largest = 0
    const unreliable = (push: (packet: Uint8Array) => void) => {
      let held: Uint8Array | undefined
      let count = 0
      return (packet: Uint8Array) => {
        largest = Math.max(largest, packet.length)
        if (++count % 11 === 0) return
        if (!held) {
          held = packet
          return
        }
        push(packet)
        push(held)
        push(packet)
        held = undefined
      }
    }
    const inputB = tone(750)
    const inputC = tone(1500)
    let sentB = 0
    const b = new RelayVoice(
      inputB,
      (data) => {
        sentB++
        toC(data)
      },
      report,
    )
    const c = new RelayVoice(inputC, (data) => toB(data), report)
    const atB = b.receiver()
    const atC = c.receiver()
    const otherAtC = c.receiver()
    const toC = unreliable(atC.push)
    const toB = unreliable(atB.push)
    const listenB = listen(atB.track)
    const listenC = listen(atC.track)
    const listenOther = listen(otherAtC.track)
    atB.push(new Uint8Array(1101).fill(255))
    atC.push(new Uint8Array(3))
    b.start()
    c.start()
    b.start()
    async function hear(cTone: number) {
      for (let i = 0; i < 80; i++) {
        if (listenB() === 1500 && listenC() === cTone) return true
        await sleep(25)
      }
      return false
    }
    await sleep(500)
    const both = await hear(750)
    const isolated = listenOther() === 0
    otherAtC.close()
    b.stop()
    const count = sentB
    await sleep(300)
    const one = (await hear(0)) && sentB === count
    b.start()
    const resumed = await hear(750)
    atC.close()
    b.close()
    c.close()
    const released = [atB.track, atC.track].every((t) => t.readyState === 'ended')
    const directLive = [inputB, inputC].every((t) => t.readyState === 'live' && t.enabled)
    await ctx.close()
    return { errors, largest, both, isolated, one, resumed, released, directLive }
  })
  expect(result.largest).toBeGreaterThan(4)
  expect(result.largest).toBeLessThanOrEqual(1100)
  // CBR payload + sequence, AEAD and routing. Count both directions.
  expect(result.largest).toBe(140 + 4)
  expect((result.largest + 20 + 23) * 50 * 2).toBeLessThan(voiceRate)
  expect(result).toMatchObject({
    errors: [],
    both: true,
    isolated: true,
    one: true,
    resumed: true,
    released: true,
    directLive: true,
  })
})

test('relay uses Voice processing and sends no packets during private monitoring, PTT release or mute', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const module = '/src/media/audio.ts'
    const path = '/src/relay/relayVoice.ts'
    const { Voice, audioDefaults }: typeof import('../../src/media/audio') = await import(module)
    const { RelayVoice }: typeof import('../../src/relay/relayVoice') = await import(path)
    const errors: string[] = []
    const report = (message: string) => errors.push(message)
    const alice = new Voice(audioDefaults, report)
    const bob = new Voice({ ...audioDefaults, muted: true }, report)
    await Promise.all([alice.open(), bob.open()])
    let count = 0
    const relay = new RelayVoice(
      alice.track,
      (data) => {
        count++
        receiver.push(data)
      },
      report,
    )
    const receiver = relay.receiver()
    bob.remote('alice', receiver.track)
    relay.start()
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    async function silent() {
      const before = count
      await sleep(350)
      return before === count && bob.level('alice') < 0.1
    }
    async function audible() {
      for (let i = 0; i < 120; i++) {
        if (bob.level('alice') > 0.1) return true
        await sleep(20)
      }
      return false
    }
    const talking = await audible()
    const privateTest = (await alice.test(true)) && (await silent())
    await alice.configure({ ptt: true })
    await alice.test(false)
    const waiting = await silent()
    alice.press(true)
    const pushed = await audible()
    alice.press(false)
    const released = await silent()
    await alice.configure({ muted: true, ptt: false })
    const muted = await silent()
    bob.remote('alice', null)
    relay.close()
    alice.close()
    bob.close()
    return { errors, talking, privateTest, waiting, pushed, released, muted }
  })
  expect(result).toEqual({
    errors: [],
    talking: true,
    privateTest: true,
    waiting: true,
    pushed: true,
    released: true,
    muted: true,
  })
})

test('missing WebCodecs reports a single voice-only error and leaves the direct track live', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const path = '/src/relay/relayVoice.ts'
    const { RelayVoice }: typeof import('../../src/relay/relayVoice') = await import(path)
    Object.defineProperty(window, 'AudioEncoder', { value: undefined })
    Object.defineProperty(window, 'AudioDecoder', { value: undefined })
    const ctx = new AudioContext()
    const track = ctx.createMediaStreamDestination().stream.getAudioTracks()[0]
    const errors: string[] = []
    const relay = new RelayVoice(
      track,
      () => errors.push('sent'),
      (error) => errors.push(error),
    )
    relay.start()
    const receiver = relay.receiver()
    receiver.push(new Uint8Array(60))
    relay.close()
    const state = track.readyState
    await ctx.close()
    return { errors, state }
  })
  expect(result).toEqual({ errors: [expect.stringContaining('聊天和游戏仍可使用')], state: 'live' })
})

test('the relay playout clock orders short bursts, conceals one loss and fades at real stops', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const path = '/src/relay/relayVoice.ts'
    const { RelayVoice }: typeof import('../../src/relay/relayVoice') = await import(path)
    const codec = { codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }
    const packets: Uint8Array[] = []
    const errors: string[] = []
    const encoder = new AudioEncoder({
      error: (e) => errors.push(e.message),
      output(chunk) {
        const bytes = new Uint8Array(4 + chunk.byteLength)
        new DataView(bytes.buffer).setUint32(0, packets.length)
        chunk.copyTo(bytes.subarray(4))
        packets.push(bytes)
      },
    })
    encoder.configure({ ...codec, bitrate: 56000, bitrateMode: 'constant', opus: { frameDuration: 20000 } })
    for (let i = 0; i < 28; i++) {
      const data = Float32Array.from(
        { length: 960 },
        (_, j) => 0.6 * Math.sin((2 * Math.PI * 320 * (960 * i + j)) / 48000),
      )
      const frame = new AudioData({
        format: 'f32-planar',
        timestamp: i * 20000,
        sampleRate: 48000,
        numberOfChannels: 1,
        numberOfFrames: 960,
        data,
      })
      encoder.encode(frame)
      frame.close()
    }
    await encoder.flush()
    encoder.close()

    // Render the real decoder and gain automation offline. Control arrival
    // times separately, so CPU load cannot change the measured loss slot.
    const ctx = new OfflineAudioContext(1, 48000, 48000)
    const output = ctx.createGain()
    output.connect(ctx.destination)
    const stream = { getAudioTracks: () => [{ stop() {} }] }
    let now = 0
    const starts: number[] = []
    const relay = new RelayVoice(
      stream.getAudioTracks()[0] as MediaStreamTrack,
      () => {},
      (e) => errors.push(e),
    )
    relay['context'] = {
      get currentTime() {
        return now
      },
      createMediaStreamDestination: () => Object.assign(output, { stream }),
      createBuffer: ctx.createBuffer.bind(ctx),
      createGain: ctx.createGain.bind(ctx),
      createBufferSource() {
        const source = ctx.createBufferSource()
        const start = source.start.bind(source)
        source.start = (at = 0) => {
          starts.push(Math.round(at * 48000))
          start(at)
        }
        return source
      },
      async close() {},
    } as unknown as AudioContext
    const receiver = relay.receiver()
    async function deliver(ms: number, expected: number, ...indices: number[]) {
      now = ms / 1000
      for (const i of indices) receiver.push(packets[i])
      // Decoder.flush() resets Opus history, unlike uninterrupted playout.
      for (let i = 0; i < 100 && starts.length < expected; i++)
        await new Promise((resolve) => setTimeout(resolve, 5))
    }
    await deliver(0, 3, 0, 1, 2)
    await deliver(60, 6, 4, 3, 4, 5)
    await deliver(126, 9, 6, 7, 8)
    await deliver(215, 13, 10, 11, 12) // 9 missing
    await deliver(273, 15, 9, 13, 14) // duplicate/late 9
    await deliver(350, 18, 17, 18, 19) // 15 and 16 missing
    await deliver(690, 21, 21, 22, 23) // no synthesis after a long silence
    const audio = (await ctx.startRendering()).getChannelData(0)
    relay.close()
    const rms = (start: number, length: number) =>
      Math.sqrt(audio.slice(start, start + length).reduce((sum, x) => sum + x * x, 0) / length)
    return {
      errors,
      starts,
      before: rms(starts[8], 960),
      concealed: rms(starts[9], 960),
      after: rms(starts[10], 960),
      tail: Math.abs(audio[starts[14] + 959]),
      restart: Math.abs(audio[starts[15]]),
      burstGap: rms(starts[14] + 960, starts[15] - starts[14] - 960),
      silence: rms(24000, 8000),
    }
  })
  expect(result.errors).toEqual([])
  expect(result.starts.slice(0, 15)).toEqual(Array.from({ length: 15 }, (_, i) => 2400 + 960 * i))
  expect(result.starts).toHaveLength(21)
  expect(result.before).toBeGreaterThan(0.3)
  expect(result.after).toBeGreaterThan(0.3)
  expect(result.concealed).toBeGreaterThan(0.2)
  expect(result.concealed).toBeLessThan(0.6)
  expect(result.tail).toBeLessThan(0.02)
  expect(result.restart).toBeLessThan(0.02)
  expect(result.burstGap).toBe(0)
  expect(result.silence).toBe(0)
})
