// Called by voice-clarity.py. The generated WAV is the only microphone.
// No speech leaves the machine. Playwright intercepts the three PCM uploads.
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { createServer } from 'vite'

const [folder, length, ...modes] = process.argv.slice(2)
const port = Number(process.env.WEAVORA_TEST_PORT ?? 5264)
const settleMs = Number(process.env.WEAVORA_VOICE_SETTLE_MS ?? 750)
if (!Number.isInteger(settleMs) || settleMs < 0 || settleMs > 60_000)
  throw Error('Voice warm-up must be between 0 and 60000 ms')
const url = 'http://127.0.0.1:' + port
const server = await createServer({
  configFile: false,
  cacheDir: join(folder, 'vite'),
  server: {
    host: '127.0.0.1',
    strictPort: true,
    port,
    watch: null,
    hmr: false,
  },
  logLevel: 'error',
})

// Keep the microphone (after browser processing), outgoing voice and remote
// speaker on one recording clock. A main thread timer would miss short clicks.
const recorder = `
class Probe extends AudioWorkletProcessor {
  constructor({processorOptions: {samples}}) {
    super()
    this.pcm = Array.from({length: 3}, () => new Float32Array(samples))
    this.position = 0
  }

  process(inputs, outputs) {
    const n = outputs[0][0].length
    for (let i = 0; i < 3; i++) {
      const block = inputs[i][0]
      if (block) this.pcm[i].set(block, this.position)
    }
    this.position += n
    if (this.position < this.pcm[0].length) return true
    const buffers = this.pcm.map(x => x.buffer)
    this.port.postMessage(buffers, buffers)
    return false
  }
}
registerProcessor('probe', Probe)`

async function record(mode) {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--use-file-for-fake-audio-capture=' + join(folder, 'mic.wav'),
    ],
  })
  try {
    const page = await browser.newPage()
    await page.route('**/*', async (route) => {
      const { origin, pathname } = new URL(route.request().url())
      if (origin !== url) return route.abort()
      if (['/mic', '/sent', '/heard'].includes(pathname)) {
        const data = route.request().postDataBuffer()
        await writeFile(join(folder, mode + '-' + pathname.slice(1)), data)
        return route.fulfill({ status: 204 })
      }
      await route.continue()
    })
    await page.goto(url + '/mark.svg')
    const info = await page.evaluate(
      async ({ mode, size, recorder, settleMs }) => {
        const { Voice, audioDefaults } = await import('/src/media/audio.ts')
        const { Link } = await import('/src/rtc/rtcLink.ts')
        const errors = []
        const warn = (msg) => errors.push(msg)
        const prefs = { ...audioDefaults, muted: true, volume: 100 }
        const source = new Voice(
          {
            ...prefs,
            rawVoice: mode === 'raw',
            strongNoise: mode.startsWith('strong'),
            agc: mode === 'strong-no-agc' ? false : prefs.agc,
          },
          warn,
        )
        const receiver = new Voice(prefs, warn)
        const a = new Link([])
        const b = new Link([])
        const ctx = receiver.ctx
        if (ctx.sampleRate !== 48000) throw Error('Expected 48 kHz')
        try {
          const url = URL.createObjectURL(new Blob([recorder], { type: 'application/javascript' }))
          await Promise.all([source.open(), receiver.open(), ctx.audioWorklet.addModule(url)])
          URL.revokeObjectURL(url)
          await a.accept(await b.describe(await a.describe()))
          await Promise.all([a.enable(source.track), b.enable(receiver.track)])
          receiver.remote('talker', b.remoteTrack)
          await new Promise((resolve) => setTimeout(resolve, settleMs))

          await source.configure({ muted: false })
          if (!source.available) throw Error('Microphone unavailable ' + errors.join(', '))
          const mic = source.input.mediaStream
          const { echoCancellation, noiseSuppression, autoGainControl, sampleRate } = mic
            .getAudioTracks()[0]
            .getSettings()
          const probe = new AudioWorkletNode(ctx, 'probe', {
            channelCount: 1,
            channelCountMode: 'explicit',
            numberOfInputs: 3,
            outputChannelCount: [1],
            processorOptions: { samples: Math.ceil(size / 128) * 128 },
          })
          const pcm = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('Audio recording stalled')), size / 48 + 15000)
            probe.port.onmessage = ({ data }) => {
              clearTimeout(timer)
              resolve(data)
            }
          })
          ctx.createMediaStreamSource(mic).connect(probe, 0, 0)
          ctx.createMediaStreamSource(new MediaStream([source.track])).connect(probe, 0, 1)
          receiver.master.connect(probe, 0, 2)
          probe.connect(ctx.destination) // zero output
          const buffers = await pcm
          const stats = await b.pc.getStats()
          const tx = b.pc.getTransceivers().find((t) => t.receiver.track === b.remoteTrack)
          const stream = Array.from(stats.values()).find(
            (row) => row.type === 'inbound-rtp' && row.kind === 'audio' && row.mid === tx.mid,
          )
          if (
            !stream?.packetsReceived ||
            stats.get(stream.codecId)?.mimeType.toLowerCase() !== 'audio/opus'
          ) {
            throw Error('No received Opus on microphone transceiver')
          }
          if (errors.length) throw Error(errors.join(', '))
          for (const [i, name] of ['mic', 'sent', 'heard'].entries()) {
            const res = await fetch('/' + name, {
              method: 'POST',
              body: buffers[i],
            })
            if (!res.ok) throw Error('Capture failed')
          }
          return {
            sampleRate,
            echoCancellation,
            noiseSuppression,
            autoGainControl,
            localGain: source.gate?.parameters.get('leveling')?.value,
            packets: stream.packetsReceived,
            lost: stream.packetsLost,
            concealed: stream.concealedSamples,
          }
        } finally {
          source.close()
          receiver.close()
          a.close()
          b.close()
        }
      },
      { mode, size: Number(length), recorder, settleMs },
    )
    const report = { browser: browser.version(), settleMs, ...info }
    await writeFile(join(folder, mode + '-stats.json'), JSON.stringify(report))
    console.log(mode, browser.version(), JSON.stringify(info))
  } finally {
    await browser.close()
  }
}

try {
  await server.listen()
  for (const mode of modes) await record(mode)
} finally {
  await server.close()
}
