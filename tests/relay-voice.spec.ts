import { expect, test } from '@playwright/test'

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
    const path = '/src/relayVoice.ts'
    const { RelayVoice }: typeof import('../src/relayVoice') = await import(path)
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
    const module = '/src/audio.ts'
    const path = '/src/relayVoice.ts'
    const { Voice, audioDefaults }: typeof import('../src/audio') = await import(module)
    const { RelayVoice }: typeof import('../src/relayVoice') = await import(path)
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
    const path = '/src/relayVoice.ts'
    const { RelayVoice }: typeof import('../src/relayVoice') = await import(path)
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
  expect(result).toEqual({ errors: [expect.stringContaining('WebView2')], state: 'live' })
})
