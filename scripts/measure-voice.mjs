// Optional offline benchmark. From the project root, run with Node and an
// FFmpeg build with the flite filter. No microphone, server or input files.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { chromium } from '@playwright/test'

const words = ['stop', 'push', 'yes', 'check', 'help', 'shift', 'left', 'safe', 'top', 'right']
const levels = [-28, -38, -46, -50]
const rate = 48000
const frame = rate / 100
const rms = (x) => Math.sqrt(x.reduce((sum, v) => sum + v * v, 0) / x.length)

function speech(voice, word) {
  const data = execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    `flite=text=${word}:voice=${voice}`,
    '-ar',
    String(rate),
    '-f',
    'f32le',
    '-',
  ])
  const x = new Float32Array(data.buffer, data.byteOffset, data.length / 4)
  const energy = Array.from({ length: Math.floor(x.length / frame) }, (_, i) =>
    rms(x.subarray(i * frame, (i + 1) * frame)),
  )
  const threshold = Math.max(...energy) * 0.025
  const start = energy.findIndex((e) => e > threshold) * frame
  const end = (energy.findLastIndex((e) => e > threshold) + 1) * frame
  if (start < 0 || end - start < 12 * frame) throw Error(`Invalid sample: ${voice} ${word}`)
  const level = rms(x.subarray(start, end))
  const pad = Math.min(start, frame)
  const samples = x.slice(start - pad, end + frame).map((v) => v / level)
  return { samples, pad, length: end - start }
}

const clips = ['slt', 'rms'].flatMap((voice) => words.map((word) => speech(voice, word)))
const span = clips.reduce((n, c) => n + c.samples.length + rate * 0.4, rate * 0.1)
const input = new Float32Array(span * levels.length + rate * 0.1)
const windows = []
let pos = rate * 0.1
for (const db of levels) {
  for (const { samples, pad, length } of clips) {
    input.set(
      samples.map((v) => v * 10 ** (db / 20)),
      pos,
    )
    windows.push({ db, start: pos + pad, length })
    pos += samples.length + rate * 0.4
  }
  pos += rate * 0.1
}

const processor = readFileSync(process.argv[2] ?? 'public/voice-processor.js')
const model = readFileSync('node_modules/@micdrop/rnnoise/wasm/rnnoise.wasm')
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM })
try {
  const page = await browser.newPage()
  await page.route('**/*', (route) => {
    switch (new URL(route.request().url()).pathname) {
      case '/':
        return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' })
      case '/voice.js':
        return route.fulfill({ contentType: 'application/javascript', body: processor })
      case '/model':
        return route.fulfill({ body: model })
      case '/input':
        return route.fulfill({ body: Buffer.from(input.buffer) })
      default:
        return route.abort()
    }
  })
  await page.goto('http://127.0.0.1/')
  const results = await page.evaluate(
    async ({ windows, levels, rate }) => {
      const read = async (path) => (await fetch(path)).arrayBuffer()
      const x = new Float32Array(await read('/input'))
      const module = await WebAssembly.compile(await read('/model'))
      const rows = []
      for (const mode of [1, 2]) {
        const ctx = new OfflineAudioContext(1, x.length, rate)
        const url = URL.createObjectURL(
          new Blob([await read('/voice.js')], { type: 'application/javascript' }),
        )
        await ctx.audioWorklet.addModule(url)
        URL.revokeObjectURL(url)
        const gate = new AudioWorkletNode(ctx, 'voice-gate', {
          outputChannelCount: [1],
          processorOptions: { module },
          parameterData: { mode, route: 1 },
        })
        let failed = false
        gate.onprocessorerror = () => (failed = true)
        gate.port.onmessage = ({ data }) => {
          if (data === 'fallback') failed = true
        }
        const src = ctx.createBufferSource()
        src.buffer = ctx.createBuffer(1, x.length, rate)
        src.buffer.copyToChannel(x, 0)
        src.connect(gate).connect(ctx.destination)
        src.start()
        const y = (await ctx.startRendering()).getChannelData(0)
        if (failed || !y.every(Number.isFinite)) throw Error('Audio processor failed')
        // Align with the opening two seconds of the normal-volume reference.
        let lag = 0,
          best = 0
        for (let k = 0; k < rate * 0.08; k += 4) {
          let dot = 0
          for (let j = 0; j < rate * 2; j += 4) dot += x[j] * y[j + k]
          if (dot > best) {
            lag = k
            best = dot
          }
        }
        if (!best) throw Error('Missing voice output')
        const width = rate * 0.06
        function attenuated(start) {
          let ref = 0,
            out = 0
          for (let i = start; i < start + width; i++) {
            ref += x[i] ** 2
            out += y[i + lag] ** 2
          }
          return ref > 0 && out < ref * 10 ** (-12 / 10)
        }
        for (const db of levels) {
          const group = windows.filter((w) => w.db === db)
          rows.push({
            profile: mode === 1 ? 'balanced' : 'strong',
            dBFS: db,
            lagMs: +((lag * 1000) / rate).toFixed(2),
            samples: group.length,
            weakStarts: group.filter((w) => attenuated(w.start)).length,
            weakEnds: group.filter((w) => attenuated(w.start + w.length - width)).length,
          })
        }
      }
      return rows
    },
    { windows, levels, rate },
  )
  console.table(results)
} finally {
  await browser.close()
}
