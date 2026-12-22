// From the repository root: node docs/labs/pressure.mjs (Node 24). Offline, one fresh call per row.
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { gateway, peer, route } from '../../tests/fixtures/wanFixture.ts'

const profiles = [
  {},
  { delay: 60 },
  { delay: 60, jitter: 30 },
  { kbps: 192, queue: 200 },
  { cut: 150 },
  { cut: 500 },
]
const now = () => performance.now(),
  round = (x) => +x.toFixed(2)
const gaps = (xs) => xs.slice(1).map((x, i) => x - xs[i])
function stats(xs) {
  xs.sort((a, b) => a - b)
  const q = (p) => round(xs[Math.ceil(xs.length * p) - 1])
  return { p50: q(0.5), p95: q(0.95), p99: q(0.99), max: q(1) }
}

// Anchor each renderer to the Node monotonic clock at the shortest bridge round trip.
async function clock(p) {
  let best = { rtt: Infinity }
  for (let i = 0; i < 9; i++) {
    const t = now(),
      stamp = await p.evaluate(() => performance.now()),
      rtt = now() - t
    if (rtt < best.rtt) best = { rtt, offset: t + rtt / 2 - stamp }
  }
  return best
}

// Shape all forwarded UDP payloads together, including Opus and ICE, never the reverse leg.
function shape(net, { delay = 0, jitter = 0, kbps, queue, cut = 0 }) {
  const timers = new Set(),
    count = { inUDP: 0, bytes: 0, dropCut: 0, dropQueue: 0 }
  const start = now(),
    end = start + 2000 + cut
  let free = start
  for (const { external } of net.mappings) {
    const send = external.send.bind(external)
    external.send = (bytes, port, host) => {
      const t = now(),
        n = count.inUDP++
      count.bytes += bytes.length
      if (t >= start + 2000 && t < end) return count.dropCut++
      if (kbps) {
        const finish = Math.max(free, t) + (8 * bytes.length) / kbps
        if (finish - t > queue) return count.dropQueue++
        free = finish
      }
      const wait = kbps ? free - t : delay + jitter * [0, -1, 0.5, 1, -0.5][n % 5]
      if (!wait) return send(bytes, port, host)
      const timer = setTimeout(() => {
        timers.delete(timer)
        send(bytes, port, host)
      }, wait)
      timers.add(timer)
    }
  }
  return { start, end, count, stop: () => timers.forEach(clearTimeout) }
}

async function audio(p) {
  return p.evaluate(async ({ room }) => {
    const [link] = room.links.values(),
      rows = await link.pc.getStats()
    const r = [...rows.values()].find(
      (x) =>
        x.type === 'inbound-rtp' &&
        x.totalSamplesReceived > 0 &&
        rows.get(x.codecId)?.mimeType.toLowerCase() === 'audio/opus',
    )
    return [r.packetsReceived, r.concealedSamples, r.totalSamplesReceived]
  })
}

let phase = 'setup',
  server,
  cache
const browsers = [],
  lines = []
async function trial(profile, baseURL) {
  const nets = [],
    pages = []
  let pipe,
    errors = 0
  try {
    phase = 'fixture'
    // Signed placeholders only; wanFixture translates them before native ICE.
    for (const alias of ['8.8.8.8', '1.1.1.1']) nets.push(await gateway(alias, { slots: 4 }))
    route(nets[0], nets[1])
    route(nets[1], nets[0])
    for (const browser of browsers) {
      const page = await browser.newPage({ baseURL, serviceWorkers: 'block' })
      pages.push(page)
      page.on('pageerror', () => errors++)
      await page.route('**/*', (r) =>
        new URL(r.request().url()).origin === baseURL ? r.continue() : r.abort(),
      )
      await page.route('**/mark.svg', (r) =>
        r.fulfill({ contentType: 'text/html', body: '<title>Lab</title>' }),
      )
      await page.addInitScript(() => {
        window.WebSocket = class {
          constructor() {
            throw Error()
          }
        }
        navigator.mediaDevices.getUserMedia = async () => {
          throw Error()
        }
      })
    }
    phase = 'peer'
    const peers = await Promise.all(pages.map((p, i) => peer(p, i ? 'Guest' : 'Host', nets[i], nets[1 - i])))
    const [a, b] = peers,
      both = (fn) => Promise.all(peers.map((p) => p.evaluate(fn)))
    phase = 'manual'
    const offer = await a.evaluate(async (p) => {
      p.room.create('Lab', 2)
      return p.signed(await p.room.offer())
    })
    const answer = await b.evaluate(async (p, s) => {
      await p.join(s)
      return p.signed(p.room.state.answer)
    }, offer)
    await a.evaluate((p, s) => p.accept(s), answer)
    const until = now() + 12000
    async function ready(fn) {
      while (!(await both(fn)).every(Boolean)) {
        if (now() > until) throw Error()
        await sleep(50)
      }
    }
    await ready(({ room }) => [...room.links.values()].some((l) => l.active && l.game.readyState === 'open'))
    await both(({ room }) => room.flags({ game: true, muted: false }))
    phase = 'warmup'
    await ready(async (p) => p.room.state.members.every((m) => m.game) && (await p.received()).opus)
    const valid = async () =>
      (
        await Promise.all(
          peers.map((p, i) =>
            p.evaluate(
              async (p, ports) => {
                const pair = await p.selected()
                return (
                  !p.violations.length &&
                  !p.sessions() &&
                  pair?.state === 'succeeded' &&
                  [pair.local, pair.remote].every(
                    (e, j) => e.address === '127.0.0.1' && ports[j].includes(e.port),
                  )
                )
              },
              [nets[i].endpoint.ports, nets[1 - i].endpoint.ports],
            ),
          ),
        )
      ).every(Boolean) && !errors
    if (!(await valid())) throw Error()
    await b.evaluate((p) => {
      p.rx = []
      p.packets.push = ({ bytes }) => p.rx.push([performance.now(), bytes[0] * 256 + bytes[1]])
    })
    await sleep(1000)
    phase = 'sample'
    const ca = await clock(a),
      cb = await clock(b),
      before = await audio(b)
    pipe = shape(nets[0], profile)
    const tx = (
      await a.evaluate(async ({ room }) => {
        const [id] = room.links.keys(),
          t = performance.now(),
          sent = []
        for (let i = 0; i < 250; i++) {
          if (i) await new Promise((r) => setTimeout(r, Math.max(0, t + i * 20 - performance.now())))
          const data = new Uint8Array(180)
          data[0] = i >> 8
          data[1] = i & 255
          sent.push(performance.now())
          room.game(id, data)
        }
        return sent
      })
    ).map((t) => t + ca.offset)
    await sleep(1000)
    const rx = (await b.evaluate((p) => p.rx)).map(([t, i]) => [t + cb.offset, i])
    const duration = now() - pipe.start,
      counts = { ...pipe.count }
    const [opus, hidden, total] = (await audio(b)).map((x, i) => x - before[i])
    phase = 'validate'
    const times = rx.map(([t]) => t),
      unique = new Set(rx.map(([, i]) => i)).size
    if (!(await valid()) || unique < 2 || !(opus > 0 && total > 0) || (profile.cut && !counts.dropCut))
      throw Error()
    const first = rx.find(([t]) => t >= pipe.end),
      fresh = rx.find(([t, i]) => t >= pipe.end && tx[i] >= pipe.end)
    return {
      profile,
      ...counts,
      elapsedMs: round(duration),
      clockRttMs: [ca, cb].map((c) => round(c.rtt)),
      txStartMs: round(tx[0] - pipe.start),
      txEndMs: round(tx.at(-1) - pipe.start),
      txGapMs: stats(gaps(tx)),
      sent: tx.length,
      unique,
      lost: tx.length - unique,
      duplicates: rx.length - unique,
      rxGapMs: stats(gaps(times)),
      transitMs: stats(rx.map(([t, i]) => t - tx[i])),
      opus,
      concealedPct: round((100 * hidden) / total),
      ...(profile.cut && {
        firstMs: first ? round(first[0] - pipe.end) : null,
        freshMs: fresh ? round(fresh[0] - pipe.end) : null,
      }),
    }
  } finally {
    await Promise.allSettled(pages.map((p) => p.close()))
    pipe?.stop()
    nets.forEach((n) => n.close())
  }
}

try {
  cache = await mkdtempDisposable(join(tmpdir(), 'wv-pressure-'))
  server = await createServer({
    configFile: false,
    envFile: false,
    cacheDir: cache.path,
    logLevel: 'silent',
    server: {
      host: '127.0.0.1',
      port: 0,
      hmr: false,
      ws: false,
      watch: null,
      fs: { allow: [process.cwd(), cache.path] },
    },
  })
  await server.listen()
  const baseURL = 'http://127.0.0.1:' + server.httpServer.address().port
  for (let i = 0; i < 2; i++)
    browsers.push(
      await chromium.launch({
        args: [
          '--use-fake-device-for-media-stream',
          '--autoplay-policy=no-user-gesture-required',
          '--disable-background-networking',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
          '--no-proxy-server',
        ],
      }),
    )
  lines.push({
    startUTC: new Date().toISOString(),
    node: process.version,
    os: process.platform,
    chromium: browsers[0].version(),
    method:
      'Loopback manual, both synthetic Opus default. A->B game 180 B / 20 ms, 250 attempts, 1 s drain. Lost = attempts - unique at snapshot. Nearest rank ms; transit = room.game to B fixture push, min-RTT clock sync.',
    model:
      '{} clean; delay + jitter * [0,-1,.5,1,-.5] per UDP; kbps decimal FIFO, queue ms includes service, tail drop. Cut [2000,2000+cut) ms since shaping just before TX. first/fresh from cut end to first RX / first RX sent after end. Opus and UDP totals include drain.',
  })
  for (const profile of [...profiles, ...profiles.toReversed()]) {
    lines.push(await trial(profile, baseURL))
  }
  phase = 'save'
  const dir = 'release/dev/review-d3bff90'
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, `pressure-${Date.now()}.jsonl`),
    lines.map((r) => JSON.stringify(r) + '\n').join(''),
    { flag: 'wx' },
  )
} catch {
  console.error('Incomplete:', phase, lines.length)
  process.exitCode = 1
} finally {
  await Promise.allSettled(browsers.map((b) => b.close()))
  await server?.close().catch(() => {})
  await cache?.remove().catch(() => {})
}
