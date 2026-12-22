// Opt-in, local-only soak test. No signald, TURN, STUN, fixture server or account.
// node scripts/test-large-transfer.mjs [--smoke | --sample] [--game] [--workdir EXISTING_DIRECTORY]
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { createReadStream, mkdtempSync, rmSync, statfsSync, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright'
import { build } from 'vite'

const { values } = parseArgs({
  options: {
    game: { type: 'boolean' },
    workdir: { type: 'string' },
    smoke: { type: 'boolean' },
    sample: { type: 'boolean' },
  },
})
const MiB = 1024 ** 2
const boundary = 2 ** 32
assert.ok(!values.smoke || !values.sample, 'Select --smoke or --sample')
const size = (values.smoke ? 8 * MiB : values.sample ? 128 * MiB : boundary + MiB) + 137
const parent = resolve(values.workdir || tmpdir())
const fs = statfsSync(parent)
assert.ok(fs.bavail * fs.bsize >= size * 3 + 256 * MiB, 'Need room for the source, private copy and download')
const dir = mkdtempSync(join(parent, 'weavora-transfer-'))
const source = join(dir, 'game-data.bin')
const contexts = []
const origin = 'http://127.0.0.1:38127'
const cancel = new AbortController()
const log = (event, data) => console.log(JSON.stringify({ at: new Date(), event, ...data }))

async function closeBrowsers() {
  await Promise.allSettled(contexts.map((c) => c.close()))
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
  process.once(signal, () => {
    cancel.abort()
    void closeBrowsers()
  })

// Only the input file is sparse. Every byte must cross the real channel.
async function makeSource() {
  const file = await open(source, 'wx', 0o600)
  try {
    await file.truncate(size)
    const marker = async (offset) => {
      cancel.signal.throwIfAborted()
      const bytes = createHash('sha512')
        .update('weavora-marker-' + offset)
        .digest()
      const result = await file.write(bytes, 0, bytes.length, offset)
      assert.equal(result.bytesWritten, bytes.length)
    }
    for (let i = 0; i + 64 <= size; i += 256 * 1024) await marker(i)
    if (size > boundary) {
      await marker(boundary / 2 - 32)
      await marker(boundary - 32)
    }
    await marker(size - 64)
  } finally {
    await file.close()
  }
}

async function sha256(path) {
  assert.equal(statSync(path).size, size)
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path, { signal: cancel.signal })) hash.update(bytes)
  return hash.digest('hex')
}

// Snapshot the production modules once, in memory. Fulfil browser requests
// locally and refuse anything outside this fixture.
async function bundle() {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const result = await build({
    root,
    configFile: false,
    publicDir: false,
    cacheDir: join(dir, 'vite-cache'),
    logLevel: 'error',
    build: {
      write: false,
      minify: false,
      outDir: join(dir, 'app'),
      lib: { entry: join(root, 'src', 'rtc', 'rtc.ts'), formats: ['es'], fileName: () => 'rtc.js' },
    },
  })
  const chunks = new Map()
  for (const output of [result].flat())
    for (const item of output.output)
      if (item.type === 'chunk') chunks.set(origin + '/' + item.fileName, item.code)
  assert.ok(chunks.has(origin + '/rtc.js'))
  log('bundle', {
    sha256: createHash('sha256')
      .update(chunks.get(origin + '/rtc.js'))
      .digest('hex'),
  })
  return chunks
}

async function peer(name, chunks) {
  cancel.signal.throwIfAborted()
  const context = await chromium.launchPersistentContext(join(dir, name), {
    executablePath: process.env.CHROMIUM,
    acceptDownloads: true,
    downloadsPath: join(dir, 'downloads-' + name),
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: [
      '--disable-background-networking',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--disable-background-timer-throttling',
      '--autoplay-policy=no-user-gesture-required',
    ],
  })
  contexts.push(context)
  cancel.signal.throwIfAborted()
  const page = context.pages()[0] ?? (await context.newPage())
  await page.route('**/*', (route) => {
    const url = route.request().url()
    if (url === origin + '/')
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><input type="file"><button>Save</button>',
      })
    if (chunks.has(url)) return route.fulfill({ contentType: 'text/javascript', body: chunks.get(url) })
    return route.abort()
  })
  await page.goto(origin + '/')
  const info = await page.evaluate(async (name) => {
    // Exercise the actual OPFS fallback with no native save prompt.
    Reflect.deleteProperty(window, 'showSaveFilePicker')
    if (window.showSaveFilePicker) throw Error('Could not select private file storage')
    const { Room } = await import('/rtc.js')
    const audio = new AudioContext()
    const track = audio.createMediaStreamDestination().stream.getAudioTracks()[0]
    const noop = () => {}
    const room = (window.room = new Room(
      { name, avatar: '' },
      { allowLocal: true, stun: [], server: '', lan: '', track },
      noop,
      noop,
      (id, bytes) => {
        if (name === 'receiver') return room.game(id, bytes)
        const index = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0)
        const data = window.measure
        if (data?.sent.has(index)) {
          const elapsed = performance.now() - data.sent.get(index)
          if (item()?.status === 'transferring') data.transferring.push(elapsed)
          data.times.push(elapsed)
          data.sent.delete(index)
        }
      },
    ))
    if (name === 'sender') room.create('File test', 2)
    window.peerId = () => room.state.members.find((m) => m.id !== room.state.me)?.id
    window.item = () => room.state.transfers?.[0]
    return {
      quota: (await navigator.storage.estimate()).quota,
      chromium: navigator.userAgent.match(/Chrome\/[\d.]+/)?.[0],
    }
  }, name)
  log(name, info)
  if (name === 'receiver') assert.ok(info.quota > size, 'Insufficient browser storage quota')
  return page
}

async function connect(sender, receiver) {
  const offer = await sender.evaluate(() => room.offer())
  const answer = await receiver.evaluate(async (offer) => {
    await room.join(offer)
    return room.state.answer
  }, offer)
  await sender.evaluate((answer) => room.accept(answer), answer)
  for (const p of [sender, receiver]) {
    await p.waitForFunction(() => room.state.phase === 'connected' && room.canShare(peerId()))
    assert.ok(
      await p.evaluate(() => {
        const link = room.links.get(peerId())
        return (
          !link.turn &&
          !link.pc.getConfiguration().iceServers.length &&
          link.pc.connectionState === 'connected'
        )
      }),
    )
  }
  await receiver.evaluate(
    (threshold) => {
      // Count offsets and exercise the public pause action. The production
      // receiver remains responsible for validation, hashing and disk writes.
      const wire = (window.wire = { bytes: 0, frames: 0, gaps: 0 })
      room.links.get(peerId()).file.addEventListener('message', ({ data }) => {
        if (!(data instanceof ArrayBuffer)) return
        const offset = Number(new DataView(data).getBigUint64(22))
        if (offset !== wire.bytes || data.byteLength <= 30) wire.gaps++
        wire.frames++
        wire.bytes += data.byteLength - 30
        if (offset < threshold && wire.bytes >= threshold) room.files.pause(item().id)
      })
    },
    Math.min(16 * MiB, Math.floor(size / 2)),
  )
}

async function transfer(sender, receiver) {
  await sender.locator('input').setInputFiles(source)
  await sender.evaluate(() => room.files.send(peerId(), document.querySelector('input').files[0]))
  await receiver.waitForFunction(() => item()?.status === 'pending')
  assert.deepEqual(await receiver.evaluate(() => [item().size, item().bytes, wire.frames]), [size, 0, 0])
  const start = Date.now()
  await receiver.evaluate(() => room.files.accept(item().id))
  for (const page of [sender, receiver])
    await page.waitForFunction(() => item()?.status === 'paused', null, { timeout: 120_000 })
  await sleep(500, undefined, { signal: cancel.signal })
  const paused = await receiver.evaluate(() => wire.bytes)
  await sleep(3000, undefined, { signal: cancel.signal })
  assert.equal(await receiver.evaluate(() => wire.bytes), paused)
  log('paused', { bytes: paused, seconds: 3 })
  await receiver.evaluate(() => room.files.resume(item().id))
  let last = 0,
    next = 0,
    lastChange = Date.now()
  while (true) {
    cancel.signal.throwIfAborted()
    const [a, b] = await Promise.all(
      [sender, receiver].map((page) =>
        page.evaluate(() => {
          const { status, bytes, error } = item()
          return { status, bytes, error, wire: window.wire }
        }),
      ),
    )
    for (const end of [a, b])
      assert.ok(['transferring', 'paused', 'complete'].includes(end.status), JSON.stringify(end))
    assert.equal(b.wire.gaps, 0)
    const seconds = (Date.now() - start) / 1000
    if (seconds >= next || b.status === 'complete') {
      log('progress', {
        seconds,
        averageMiBps: +(b.bytes / MiB / seconds).toFixed(3),
        bytes: b.bytes,
        frames: b.wire.frames,
        percent: +((100 * b.bytes) / size).toFixed(2),
      })
      next = seconds + (values.sample ? 5 : 30)
    }
    if (b.bytes !== last) {
      lastChange = Date.now()
      last = b.bytes
    }
    assert.ok(Date.now() - lastChange < 90_000, 'Transfer stalled')
    if (a.status === 'complete' && b.status === 'complete') {
      assert.deepEqual([a.bytes, b.bytes, b.wire.bytes], [size, size, size])
      assert.equal(b.wire.frames, Math.ceil(size / (16384 - 30)))
      return
    }
    await sleep(values.smoke || values.sample ? 250 : 3000, undefined, { signal: cancel.signal })
  }
}

async function verify(receiver) {
  const written = await receiver.evaluate(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('weavora-incoming')
    const file = await (await dir.getFileHandle(item().id)).getFile()
    document.querySelector('button').onclick = () => {
      const a = document.createElement('a')
      a.href = URL.createObjectURL(item().blob)
      a.download = item().name
      document.body.append(a)
      a.click()
    }
    return file.size
  })
  assert.equal(written, size)
  const [download] = await Promise.all([
    receiver.waitForEvent('download', { timeout: 120_000 }),
    receiver.locator('button').click(),
  ])
  const expected = await sha256(source)
  const received = await sha256(await download.path())
  assert.equal(received, expected)
  log('verified', { size, expected, received })
  await receiver.evaluate(() => room.files.dismiss(item().id))
  await receiver.waitForFunction(async () => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('weavora-incoming')
    for await (const _ of dir.keys()) return false
    return true
  })
  await download.delete()
}

try {
  log('start', { size, smoke: !!values.smoke })
  const chunks = await bundle()
  await makeSource()
  const sender = await peer('sender', chunks)
  const receiver = await peer('receiver', chunks)
  await connect(sender, receiver)
  if (values.game) {
    for (const p of [sender, receiver]) await p.evaluate(() => room.flags({ game: true }))
    for (const p of [sender, receiver])
      await p.waitForFunction(
        () => room.state.members.every((m) => m.game) && room.links.get(peerId()).game.readyState === 'open',
      )
  }
  async function startProbe() {
    await sender.evaluate(() => {
      const data = (window.measure = { sent: new Map(), times: [], transferring: [], count: 0 })
      const packet = new Uint8Array(180)
      data.timer = setInterval(() => {
        new DataView(packet.buffer).setUint32(0, ++data.count)
        data.sent.set(data.count, performance.now())
        room.game(peerId(), packet)
      }, 20)
    })
  }
  async function endProbe(event) {
    await sender.evaluate(() => clearInterval(measure.timer))
    await sleep(500)
    const stats = await sender.evaluate(() => {
      const { sent, times, count, transferring } = measure
      transferring.sort((a, b) => a - b)
      times.sort((a, b) => a - b)
      const p = (fraction) =>
        +times[Math.min(times.length - 1, Math.floor(times.length * fraction))]?.toFixed(2)
      return {
        duringFile: transferring.length,
        duringP95: +transferring[Math.floor(transferring.length * 0.95)]?.toFixed(2),
        sent: count,
        echoed: times.length,
        missing: sent.size,
        under100: times.filter((t) => t <= 100).length,
        p50: p(0.5),
        p95: p(0.95),
        p99: p(0.99),
        max: p(1),
      }
    })
    log(event, stats)
    assert.ok(stats.echoed > 0)
  }
  if (values.game) {
    await startProbe()
    await sleep(5000)
    await endProbe('game-only')
    await startProbe()
  }
  await transfer(sender, receiver)
  if (values.game) await endProbe('game-with-file')
  await verify(receiver)
} finally {
  await closeBrowsers()
  rmSync(dir, { recursive: true, maxRetries: 5 })
  log('cleanup', { removed: true })
}
