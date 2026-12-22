// Local research only. The public aliases below exist only in signed test messages.
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdtemp, unlink, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { listener } from '../../server/check/listener.mjs'
import { gateway, peer, route, socket } from '../../tests/fixtures/wanFixture.ts'

const mode = process.argv[2]
if (!['roles', 'copies', 'shared', 'mesh', 'rebind'].includes(mode))
  throw Error('Use roles, copies, shared, mesh or rebind')
const n = mode === 'mesh' ? (process.argv[3] === '12' ? 12 : 8) : 2
const temp = await mkdtemp(join(tmpdir(), 'weavora-review-'))
const bin = join(temp, process.platform === 'win32' ? 'signal.exe' : 'signal')
const browsers = []
let server, child
const log = (result) => console.log(JSON.stringify(result))
async function wait(predicate, ms = 8000) {
  const until = performance.now() + ms
  do {
    if (await predicate()) return
    await sleep(20)
  } while (performance.now() < until)
  throw Error('Observation timeout')
}

async function scenario(host, policy, signal, baseURL) {
  const nets = [],
    pages = [],
    players = []
  const dual = mode === 'roles' && policy !== 'v4-second'
  const both = (fn) => Promise.all(players.map((p, i) => fn(p, i)))
  const all = (fn) => both((p) => p.evaluate(fn)).then((rows) => rows.every(Boolean))
  try {
    for (const alias of [
      '8.8.8.8',
      '1.1.1.1',
      '9.9.9.9',
      '8.8.4.4',
      '1.0.0.1',
      '9.9.9.10',
      '8.8.8.9',
      '1.1.1.2',
      '8.8.8.10',
      '1.1.1.3',
      '9.9.9.11',
      '8.8.4.5',
    ].slice(0, n))
      nets.push(await gateway(alias, { slots: n === 2 ? 6 : 2 * n + 2 }))
    if (policy !== 'open' && mode === 'roles') nets[1].blockMappings = 1
    if (policy.endsWith('second')) nets[1].blockFrom = 2
    if (policy === 'dual-third') {
      nets[1].blockMappings = 2
      nets[1].blockFrom = 3
    }
    for (const a of nets) for (const b of nets) if (a !== b) route(a, b)
    const v6 = dual ? await gateway('2400:3200::1', { slots: 6 }) : undefined
    if (v6) nets.push(v6)
    for (const browser of browsers) pages.push(await browser.newPage({ baseURL }))
    // A counterfactual, not a production fix: keep the extra offer PC, but let only
    // that PC query the lab IPv6 STUN service. The fixture still checks signatures.
    if (policy === 'aux-v6-only-second')
      await pages[1].addInitScript(
        ({ v4, v6 }) => {
          let created = 0
          window.RTCPeerConnection = class extends RTCPeerConnection {
            constructor(config) {
              if (++created === 2) {
                const urls = config.iceServers.map((s) => s.urls)
                if (urls.length !== 2 || !urls.includes(v4) || !urls.includes(v6))
                  throw Error('Unexpected probe')
                config = { ...config, iceServers: config.iceServers.filter((s) => s.urls === v6) }
                window.v6OnlyProbe = true
              }
              super(config)
            }
          }
        },
        { v4: nets[1].endpoint.url, v6: v6.endpoint.url },
      )
    const other = (i) => (i === host ? (host + 1) % n : host)
    const errors = []
    await Promise.all(
      pages.map(async (page, i) => {
        page.on('pageerror', () => errors.push(i))
        players[i] = await peer(
          page,
          i === host ? 'Host' : 'Guest' + i,
          nets[i],
          nets[other(i)],
          i === 1 ? v6 : undefined,
          other(i) === 1 ? v6 : undefined,
          signal,
          undefined,
          undefined,
          nets.slice(0, n).filter((_, j) => j !== i && j !== other(i)),
        )
      }),
    )
    // Check the signed extra IPv6 offer independently of native PC creation order.
    if (mode === 'roles' && dual && host === 1)
      await players[0].evaluate(({ room }) => {
        const read = room.packet.bind(room)
        room.packet = async (mode, text) => {
          const description = await read(mode, text)
          if (description.round === 1 && description.type === 'offer') {
            const ice = (s) => s?.match(/^a=ice-ufrag:(.+)$/m)?.[1]
            const extra = description.ipv6
            window.independentV6 =
              !!ice(extra) &&
              ice(extra) !== ice(description.sdp) &&
              /^a=candidate:\S+ \d+ udp \d+ [\da-f:]*:[\da-f:]+ \d+ typ srflx/im.test(extra)
          }
          return description
        }
      })
    const h = players[host]
    await h.evaluate(({ room }, n) => room.create('Lab', n), n)
    await wait(() => h.evaluate((p) => !!p.room.state.code))
    const code = await h.evaluate((p) => p.room.state.code)
    const enter = (p) =>
      p.evaluate(async (p, code) => {
        const start = performance.now()
        await p.joinLink(code, '')
        while (p.room.state.phase === 'joining' && performance.now() - start < 30000)
          await new Promise((done) => setTimeout(done, 5))
        return { phase: p.room.state.phase, ms: Math.round(performance.now() - start) }
      }, code)
    const guests = players.filter((p) => p !== h)
    while (guests.length > 2) {
      const result = await enter(guests.shift())
      if (result.phase !== 'connected') throw Error('Early join failed')
      const count = n - guests.length
      await wait(async () =>
        (
          await Promise.all(
            players
              .slice(0, count)
              .map((p) =>
                p.evaluate(
                  ({ room }, count) =>
                    room.state.members.filter((m) => m.status === 'connected').length === count,
                  count,
                ),
              ),
          )
        ).every(Boolean),
      )
    }
    const start = performance.now()
    const joined = await Promise.all(guests.map(enter))
    const out = { mode, policy, host, joined }
    if (joined.every((r) => r.phase === 'connected')) {
      await wait(
        () =>
          all(
            ({ room }) =>
              room.state.members.length === room.state.max &&
              room.state.members.every((m) => m.status === 'connected') &&
              room.links.size === room.state.max - 1 &&
              [...room.links.values()].every((l) => l.active && l.game.readyState === 'open'),
          ),
        15000,
      )
      out.linksMs = Math.round(performance.now() - start)
      await both((p) => p.evaluate(({ room }) => room.flags({ game: true, muted: false })))
      await wait(() => all(({ room }) => room.state.members.every((m) => m.game)))
      await both((p) =>
        p.evaluate(({ room }) => {
          for (const { id } of room.state.members)
            if (id !== room.state.me) room.game(id, new Uint8Array(180))
        }),
      )
      await wait(() =>
        all(
          ({ room, packets }) =>
            packets.length === room.state.max - 1 &&
            new Set(packets.map((x) => x.id)).size === room.state.max - 1,
        ),
      )
      out.gameMs = Math.round(performance.now() - start)
      const owner = await h.evaluate(({ room }) => room.state.me)
      out.owner = (await both((p) => p.evaluate(({ room }, id) => room.state.host === id, owner))).every(
        Boolean,
      )
      if (mode === 'roles') {
        const winners = await both((p) => p.evaluate(({ room }) => [...room.links.values()][0].round))
        if (!winners[0] || winners[0] !== winners[1]) throw Error('Mismatched winners')
        out.winner = winners[0]
      }
      if (mode === 'copies' || mode === 'shared') await copies(nets, players[1], policy)
      if (mode === 'mesh') await mesh(players, both)
      if (mode === 'rebind') out.change = await rebind(nets, both)
    }
    out.rounds = await both((p) => p.evaluate((p) => p.rounds.map((r) => r.round)))
    if (mode === 'roles' && dual && host === 1) {
      out.independentV6 = await pages[0].evaluate(() => window.independentV6 === true)
      if (policy === 'aux-v6-only-second' && !out.independentV6) throw Error('Missing signed IPv6 offer')
    }
    if (policy === 'aux-v6-only-second' && !(await pages[1].evaluate(() => window.v6OnlyProbe)))
      throw Error('No intervention')
    out.open = await both((p) => p.evaluate((p) => p.openTransports()))
    out.violations =
      errors.length + (await both((p) => p.evaluate((p) => p.violations.length))).reduce((a, b) => a + b)
    if (mode === 'roles')
      out.Bv4 = nets[1].mappings
        .filter((m) => m.internal)
        .map((m) => (m.records ? 'data' : m.opened ? 'check' : 'gather'))
    log(out)
    if (mode === 'mesh' && out.open.some((count) => count !== n - 1)) throw Error('Incomplete mesh')
    if (mode !== 'roles' && joined.some((r) => r.phase !== 'connected')) throw Error('Missing workload')
    if (out.violations || out.owner === false || joined.some((r) => r.phase === 'joining'))
      throw Error('Invalid run')
  } finally {
    await Promise.allSettled(pages.map((page) => page.close()))
    for (const net of nets) net.close()
  }
}

try {
  execFileSync('go', ['build', '-o', bin, './cmd/signald'])
  child = spawn(bin, ['-listen', '127.0.0.1:0'])
  const signal = `ws://${await listener(child)}/ws`
  server = await createServer({
    configFile: 'tests/vite.config.ts',
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0 },
  })
  await server.listen()
  const baseURL = 'http://127.0.0.1:' + server.httpServer.address().port
  for (let i = 0; i < n; i++)
    browsers.push(
      await chromium.launch({
        args: [
          '--autoplay-policy=no-user-gesture-required',
          '--use-fake-device-for-media-stream',
          '--disable-background-networking',
          '--no-proxy-server',
        ],
      }),
    )
  log({ chromium: browsers[0].version(), mode })
  if (mode === 'roles') {
    for (const policy of ['open', 'drop-first', 'v4-second', 'dual-second', 'dual-third'])
      for (const host of [0, 1, 1, 0]) await scenario(host, policy, signal, baseURL)
    // This counterfactual depends on the old PC order and is for d3bff90 only.
    if (process.argv[3] === 'baseline')
      for (let i = 0; i < 2; i++) await scenario(1, 'aux-v6-only-second', signal, baseURL)
  } else if (mode === 'rebind') {
    for (const host of [0, 1, 1, 0]) await scenario(host, 'open', signal, baseURL)
  } else if (mode === 'mesh') await scenario(0, 'open', signal, baseURL)
  else if (mode === 'shared')
    for (const policy of ['loss', 'late15', 'late90', 'late90', 'late15', 'loss'])
      await scenario(0, policy, signal, baseURL)
  else
    for (const policy of ['clean', 'loss', 'late15', 'late90', 'late90', 'late15', 'loss', 'clean'])
      await scenario(0, policy, signal, baseURL)
} catch (e) {
  // Never dump browser exceptions, signaling data or process arguments into a report.
  console.error(
    'Research run incomplete',
    e?.stack
      ?.split('\n')
      .filter((l) => l.includes('paths.mjs:'))
      .map((l) => l.match(/paths.mjs:\d+/)?.[0]),
  )
  process.exitCode = 1
} finally {
  await Promise.allSettled(browsers.map((b) => b.close()))
  await server?.close()
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, 'exit')
    child.kill()
    await closed
  }
  await unlink(bin).catch(() => {})
  await rmdir(temp)
}

// Replace B's active mapping with a destination-specific return path. The old
// STUN mapping still exists, but it no longer accepts packets from A. A can
// return packets on the new port without any new signaling from the lab.
async function rebind([a, b], both) {
  const active = (net) => {
    const matches = net.mappings.filter((m) => m.records > 0)
    if (matches.length !== 1) throw Error('Ambiguous initial path')
    return matches[0]
  }
  const src = active(b),
    dst = active(a)
  const loopback = b.endpoint.loopback
  const send = src.external.send.bind(src.external)
  await both((p) =>
    p.evaluate((p) => {
      p.initialLink = [...p.room.links.values()][0]
      p.initialPeers = p.room.state.members.map((m) => [m.id, m.ip])
      p.receivedAfterChange = []
      p.packets.push = ({ bytes }) => p.receivedAfterChange.push([bytes[0], performance.now()])
    }),
  )
  const replacement = await socket(loopback)
  let contacted = false,
    replies = 0
  try {
    replacement.on('message', (bytes, peer) => {
      if (!contacted || peer.address !== loopback || peer.port !== dst.internal) return
      replies++
      dst.external.send(bytes, src.internal, loopback)
    })
    src.external.send = (bytes, port, host) => {
      if (host !== loopback || port !== dst.internal) return send(bytes, port, host)
      contacted = true
      replacement.send(bytes, port, host)
    }
    const blocked = b.blocked
    b.blockMappings = b.mappings.indexOf(src) + 1
    const start = performance.now()
    await both((p) =>
      p.evaluate(async (p) => {
        const [id] = p.room.links.keys()
        p.afterChangeStart = performance.now()
        for (let i = 0; i < 120; i++) {
          const frame = new Uint8Array(180)
          frame[0] = i
          p.room.game(id, frame)
          await new Promise((r) => setTimeout(r, 100))
        }
      }),
    )
    await sleep(300)
    const rx = await both((p, i) =>
      p.evaluate(
        async (p, port) => {
          const [id] = p.room.links.keys()
          const times = p.receivedAfterChange.map(([, stamp]) => Math.round(stamp - p.afterChangeStart))
          const pair = await p.selected()
          return {
            count: times.length,
            unique: new Set(p.receivedAfterChange.map(([seq]) => seq)).size,
            firstMs: times[0],
            lastMs: times.at(-1),
            maxGapMs: times.length > 1 ? Math.max(...times.slice(1).map((t, i) => t - times[i])) : null,
            sameLink: p.initialLink === p.room.links.get(id),
            sameMembers:
              JSON.stringify(p.initialPeers) ===
              JSON.stringify(p.room.state.members.map((m) => [m.id, m.ip])),
            remoteType: pair?.remote.candidateType,
            ...(port && { replacementSelected: pair?.remote.port === port }),
          }
        },
        i === 0 ? replacement.address().port : undefined,
      ),
    )
    if (!contacted || b.blocked === blocked) throw Error('Missing turnover')
    return { elapsed: Math.round(performance.now() - start), blocked: b.blocked - blocked, replies, rx }
  } finally {
    src.external.send = send
    replacement.close()
  }
}

// Compare ideal or co-impaired copies within one SRTP session. Never send outside the loopback fixture.
async function copies(nets, receiver, policy) {
  const stats = () =>
    receiver.evaluate(async ({ room }) => {
      const [link] = room.links.values()
      const report = await link.pc.getStats()
      const row = [...report.values()].find(
        (r) => r.type === 'inbound-rtp' && r.kind === 'audio' && r.totalSamplesReceived > 0,
      )
      if (!row || report.get(row.codecId)?.mimeType.toLowerCase() !== 'audio/opus')
        throw Error('Missing Opus')
      const {
        totalSamplesReceived,
        concealedSamples,
        concealmentEvents,
        packetsReceived,
        packetsLost,
        jitterBufferDelay,
        jitterBufferEmittedCount,
      } = row
      return {
        totalSamplesReceived,
        concealedSamples,
        concealmentEvents,
        packetsReceived,
        packetsLost,
        jitterBufferDelay,
        jitterBufferEmittedCount,
        ssrc: row.ssrc,
        pt: report.get(row.codecId).payloadType,
      }
    })
  await sleep(1500)
  const before = await stats()
  const started = performance.now()
  const source = nets[0].mappings.find((m) => m.records > 0).external
  const send = source.send.bind(source)
  let rtp = 0,
    dropped = 0,
    cloned = 0,
    cloneDrops = 0,
    firstRtp
  // Replay a common 100 ms outage every 2 s at actual send time, not by packet index.
  const outage = () => {
    const t = (performance.now() - firstRtp) % 2000
    return t >= 800 && t < 900
  }
  const delay = policy === 'late15' ? 15 : policy === 'late90' ? 90 : 0
  const timers = new Set()
  const seen = new Set()
  let retransmits = 0
  try {
    source.send = (bytes, port, host) => {
      if (rtp >= 400 || bytes[0] >> 6 !== 2 || (bytes[1] >= 192 && bytes[1] <= 223))
        return send(bytes, port, host)
      if (bytes.length < 12 || bytes.readUInt32BE(8) !== before.ssrc || (bytes[1] & 127) !== before.pt)
        return send(bytes, port, host)
      // Do not count retransmissions as new primary media frames. Leave them to WebRTC.
      const seq = bytes.readUInt16BE(2)
      if (seen.has(seq)) {
        retransmits++
        return send(bytes, port, host)
      }
      seen.add(seq)
      firstRtp ??= performance.now()
      const pos = rtp++ % 100
      if (delay) {
        const timer = setTimeout(() => {
          timers.delete(timer)
          if (mode === 'shared' && outage()) cloneDrops++
          else {
            send(bytes, port, host)
            cloned++
          }
        }, delay)
        timers.add(timer)
      }
      if (mode === 'shared' ? outage() : policy !== 'clean' && pos >= 40 && pos < 45) dropped++
      else send(bytes, port, host)
    }
    await wait(() => rtp >= 400, 16000)
    await sleep(300)
    const after = await stats()
    if (before.ssrc !== after.ssrc) throw Error('Changed stream')
    const d = (k) => after[k] - before[k]
    const ratio = (100 * d('concealedSamples')) / d('totalSamplesReceived')
    if (
      !Number.isFinite(ratio) ||
      d('totalSamplesReceived') <= 0 ||
      d('jitterBufferEmittedCount') <= 0 ||
      (delay && cloned + cloneDrops !== 400)
    )
      throw Error('Invalid sample')
    log({
      policy,
      elapsed: Math.round(performance.now() - started),
      rtp,
      dropped,
      cloned,
      cloneDrops,
      retransmits,
      ratioPercent: +ratio.toFixed(3),
      samples: d('totalSamplesReceived'),
      concealed: d('concealedSamples'),
      events: d('concealmentEvents'),
      received: d('packetsReceived'),
      lost: d('packetsLost'),
      bufferMs: +((1000 * d('jitterBufferDelay')) / d('jitterBufferEmittedCount')).toFixed(1),
    })
  } finally {
    source.send = send
    for (const timer of timers) clearTimeout(timer)
  }
}

async function mesh(players, both) {
  const sessions = await Promise.all(browsers.map((b) => b.newBrowserCDPSession()))
  const cpu = async () =>
    (await Promise.all(sessions.map((s) => s.send('SystemInfo.getProcessInfo'))))
      .flatMap((r) => r.processInfo)
      .reduce((v, p) => v + p.cpuTime, 0)
  // Pin the original membership inside each page. Only counts leave the browser.
  const checks = await both((p) =>
    p.evaluateHandle(({ room }, n) => {
      const host = room.state.host,
        session = room.room,
        me = room.state.me
      const peers = room.state.members.filter((m) => m.id !== me).map(({ id }) => [id, room.keys.get(id)])
      if (!host || peers.length !== n - 1 || peers.some(([, key]) => !key)) throw Error('Invalid roster')
      const audience = peers.map(([id]) => id)
      const check = () => {
        if (
          room.room !== session ||
          room.state.me !== me ||
          (room.state.host && room.state.host !== host) ||
          room.state.members.some((m) => m.id !== me && !audience.includes(m.id)) ||
          peers.some(([id, key]) => room.keys.get(id) !== key)
        )
          throw Error('Changed roster')
        return peers.filter(
          ([id]) =>
            room.state.phase !== 'connected' ||
            room.state.host !== host ||
            room.state.members.find((m) => m.id === id)?.status !== 'connected' ||
            !room.canShare(id),
        ).length
      }
      return { room, audience, check }
    }, n),
  )
  const directions = n * (n - 1)
  const snapshot = async () =>
    (
      await both((p) =>
        p.evaluate(async ({ room }) =>
          Promise.all(
            [...room.links].map(async ([peer, l]) => {
              const rows = await l.pc.getStats()
              const mic = l.pc.getTransceivers().find((t) => t.receiver.track === l.remoteTrack)
              const stream = [...rows.values()].find(
                (r) => r.type === 'inbound-rtp' && r.mid === mic.mid && r.kind === 'audio',
              )
              if (!stream || rows.get(stream.codecId)?.mimeType.toLowerCase() !== 'audio/opus')
                throw Error('Missing stream')
              const {
                id,
                timestamp,
                packetsReceived,
                bytesReceived,
                concealedSamples,
                totalSamplesReceived,
              } = stream
              const video =
                peer === room.state.host &&
                [...rows.values()].find((r) => r.type === 'inbound-rtp' && r.kind === 'video')
              return {
                peer,
                id,
                timestamp,
                packetsReceived,
                bytesReceived,
                concealedSamples,
                totalSamplesReceived,
                videoId: video?.id,
                frames: video?.framesDecoded,
              }
            }),
          ),
        ),
      )
    ).flat()
  await sleep(2000)
  for (const profile of process.argv.includes('startup') ? ['auto-mixed'] : ['max', 'auto', 'auto-mixed']) {
    if (profile === 'auto' || process.argv.includes('startup')) {
      await both((p) => p.evaluate(({ room }) => room.setVoiceQuality('auto')))
      await sleep(2000)
    }
    const mixed = profile === 'auto-mixed'
    // Clear every receiver before any sender starts. Tag late packets by profile.
    await both((p) =>
      p.evaluate(({ packets }) => {
        packets.length = 0
      }),
    )
    if (mixed) await startMix(players, checks)
    const first = await snapshot(),
      c0 = await cpu(),
      start = performance.now()
    const tag = mixed ? 3 : profile === 'auto' ? 2 : 1
    // Keep the historical 250-packet run separate. A longer window lets a
    // deliberate background pause cover a short burst and still prove recovery.
    const packetsPerDirection = mixed && process.argv.includes('recovery') ? 1500 : 250
    const progress = await both((p, index) =>
      p.evaluate(
        async ({ room }, { tag, accept, packetsPerDirection }) => {
          let fileBytes = 0
          for (let i = 0; i < packetsPerDirection; i++) {
            if (accept && i === packetsPerDirection - 1) fileBytes = room.state.transfers[0].bytes
            const data = new Uint8Array(180)
            data[0] = i
            data[1] = tag
            data[2] = i >>> 8
            for (const { id } of room.state.members) if (id !== room.state.me) room.game(id, data)
            if (accept && i === 0) await room.files.accept(room.state.transfers[0].id)
            await new Promise((r) => setTimeout(r, 20))
          }
          return fileBytes
        },
        { tag, accept: mixed && index === 1, packetsPerDirection },
      ),
    )
    await sleep(350)
    const elapsed = performance.now() - start,
      c1 = await cpu(),
      last = await snapshot()
    const totals = await both((p) =>
      p.evaluate(({ packets, room }, tag) => {
        const current = packets.filter((x) => x.bytes[1] === tag)
        const counts = room.state.members
          .filter((m) => m.id !== room.state.me)
          .map(
            (m) =>
              new Set(current.filter((x) => x.id === m.id).map((x) => x.bytes[0] + 256 * x.bytes[2])).size,
          )
        return { counts, received: current.length }
      }, tag),
    )
    const counts = totals.flatMap((r) => r.counts)
    if (
      counts.length !== directions ||
      counts.some((c) => c < 1 || c > packetsPerDirection) ||
      first.length !== directions ||
      last.length !== directions
    )
      throw Error('Incomplete directions')
    log({
      profile,
      packetsPerDirection,
      gameDirections: counts.length,
      minGame: Math.min(...counts),
      unique: counts.reduce((a, b) => a + b, 0),
    })
    let audioKbps = 0,
      concealed = 0,
      samples = 0
    const viewers = []
    for (const [i, end] of last.entries()) {
      const begin = first[i]
      if (!end.id || begin.id !== end.id || begin.peer !== end.peer) throw Error('Changed audio stream')
      const delta = (key) => {
        const d = end[key] - begin[key]
        if (!Number.isFinite(d) || d < 0 || (!d && key !== 'concealedSamples'))
          throw Error('Invalid media delta')
        return d
      }
      delta('packetsReceived')
      audioKbps += (8 * delta('bytesReceived')) / delta('timestamp')
      concealed += delta('concealedSamples')
      samples += delta('totalSamplesReceived')
      if (mixed && end.videoId) {
        if (begin.videoId !== end.videoId) throw Error('Changed video stream')
        viewers.push(delta('frames'))
      }
    }
    if (!Number.isFinite(audioKbps) || !(c1 > c0)) throw Error('Invalid sample')
    if (mixed) {
      const overlap = viewers.length === n - 1 && progress[1] > 0 && progress[1] <= 2097152
      if (!overlap) log({ overlap: false, viewers: viewers.length, bytes: progress[1] })
      const file = () =>
        players[1].evaluate(({ room }) => {
          const [job] = room.state.transfers
          return { status: job.status, bytes: job.bytes }
        })
      log({ viewers, gameFileBytes: progress[1], atEnd: await file() })
      let sampleAt = 0
      await wait(async () => {
        if (performance.now() >= sampleAt) {
          sampleAt = performance.now() + 5000
          log({
            sender: await players[0].evaluate(({ room }) => ({
              level: room.budget.current.level,
              voice: [...room.links.values()].map((l) => l.voiceHealth.level),
              paused: room.budget.current.file.paused,
              bytes: room.state.transfers[0].bytes,
              gameQueue: Math.max(...[...room.links.values()].map((l) => l.game.bufferedAmount)),
            })),
          })
        }
        return (await file()).status === 'complete'
      }, 60000)
      const verified = await players[1].evaluate(async ({ room }) => {
        const [job] = room.state.transfers
        if (job.bytes !== 2097152 || job.blob?.size !== job.bytes) return false
        // Read the backing file in this disposable origin, not just the UI blob.
        async function check(dir) {
          for await (const entry of dir.values()) {
            if (entry.kind === 'directory') {
              if (await check(entry)) return true
            } else {
              const file = await entry.getFile()
              if (
                file.size === job.bytes &&
                new Uint8Array(await file.arrayBuffer()).every((b, i) => b === i % 251)
              )
                return true
            }
          }
          return false
        }
        return check(await navigator.storage.getDirectory())
      })
      if (!verified) throw Error('OPFS mismatch')
      log({ file: await file(), verified, storage: 'OPFS' })
      if (!overlap) throw Error('Missing overlap')
    }
    // Do not block the UDP gateway while PowerShell samples private committed memory.
    // Private committed memory is not the resident working set.
    let privateMiB
    if (process.platform === 'win32') {
      const pids = (await Promise.all(sessions.map((s) => s.send('SystemInfo.getProcessInfo'))))
        .flatMap((r) => r.processInfo)
        .map((p) => p.id)
        .filter((v) => Number.isSafeInteger(v) && v > 0)
      if (pids.length)
        privateMiB = Math.round(
          Number(
            (
              await promisify(execFile)(
                'powershell.exe',
                [
                  '-NoProfile',
                  '-NonInteractive',
                  '-Command',
                  `(Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Measure-Object PrivateMemorySize64 -Sum).Sum`,
                ],
                { windowsHide: true },
              )
            ).stdout,
          ) / 1048576,
        )
    }
    log({
      profile,
      privateMiB,
      elapsed: Math.round(elapsed),
      opus: last.length,
      audioKbps: Math.round(audioKbps),
      concealedPct: +((100 * concealed) / samples).toFixed(3),
      cores: +(((c1 - c0) * 1000) / elapsed).toFixed(2),
      gameDirections: counts.length,
      minGame: Math.min(...counts),
      received: totals.reduce((a, b) => a + b.received, 0),
      unique: counts.reduce((a, b) => a + b, 0),
    })
  }
}

// Synthetic capture in a fresh browser context. Never request the actual desktop or a save dialog.
async function startMix(players, checks) {
  // Mirror the UI gate. An open channel may already have lost its binding.
  const start = performance.now()
  let initial, missing
  try {
    await wait(async () => {
      const counts = await Promise.all(checks.map((p) => p.evaluate(({ check }) => check())))
      missing = counts.reduce((sum, count) => sum + count, 0)
      initial ??= missing
      if (missing) await sleep(80)
      return !missing
    }, 15000)
  } finally {
    log({ sharing: { initial, missing, waitedMs: Math.round(performance.now() - start) } })
  }
  const capture = await checks[0].evaluate(async ({ room, audience, check }) => {
    let stage = 'canvas'
    try {
      // The fixture navigates to SVG. Use HTML media elements without intercepting requests.
      const canvas = document.createElementNS('http://www.w3.org/1999/xhtml', 'canvas')
      canvas.width = 854
      canvas.height = 480
      const ctx = canvas.getContext('2d')
      let i = 0
      const timer = setInterval(() => {
        ctx.fillStyle = `hsl(${i++ % 360} 85% 45%)`
        ctx.fillRect(0, 0, 854, 480)
        ctx.fillStyle = 'white'
        ctx.fillRect((i * 20) % 800, 100, 50, 280)
      }, 65)
      stage = 'capture'
      document.documentElement.append(canvas)
      const stream = canvas.captureStream(15)
      stage = 'override'
      Object.defineProperty(MediaDevices.prototype, 'getDisplayMedia', { value: async () => stream })
      stage = 'publish'
      if (check()) throw Error('Not ready')
      await room.screens.start(audience, '480p15')
      if (!room.state.screen?.local) {
        clearInterval(timer)
        stage = 'no-local'
        throw Error()
      }
      return { stage: 'ready', audience: room.state.screen.audience.length }
    } catch (e) {
      const reason = [
        '请先结束当前共享',
        '当前环境无法共享屏幕，请更新 WebView2',
        '请先选择要共享给的队友',
        '共享连接尚未就绪，请稍后重试',
        '共享屏幕失败，请检查系统权限和队友连接',
      ].indexOf(e?.message)
      return {
        stage,
        reason,
        bound: room.screens.peers.size,
        exact: [...room.links].filter(([key, l]) => room.screens.peers.get(key)?.channel === l.screen).length,
        live: room.sharingLinks.size,
        links: room.links.size,
        open: [...room.links.values()].filter((link) => link.screen.readyState === 'open').length,
        roomLive: room.state.phase === 'connected',
      }
    }
  })
  log({ capture })
  if (capture.stage !== 'ready' || capture.audience !== players.length - 1) throw Error('Capture not ready')
  const viewers = players.slice(1)
  await wait(
    async () =>
      (
        await Promise.all(
          viewers.map((p) =>
            p.evaluate(({ room }) => room.state.screen?.available.includes(room.state.host)),
          ),
        )
      ).every(Boolean),
    15000,
  )
  // Distinguish subscription, media transport, decode and playout failures.
  // Do not log browser errors, SDP, identities, paths or raw stats.
  const startup = await Promise.all(
    viewers.map((p) =>
      p.evaluate(async ({ room }) => {
        const started = performance.now()
        try {
          room.screens.watch(room.state.host)
        } catch {
          return { stage: 'subscribe' }
        }
        const video = document.createElementNS('http://www.w3.org/1999/xhtml', 'video')
        document.documentElement.append(video)
        video.muted = true
        video.srcObject = new MediaStream([room.state.screen.watching.track])
        const stage = await Promise.race([
          video.play().then(
            () => 'play',
            () => 'rejected',
          ),
          new Promise((resolve) => setTimeout(() => resolve('timeout'), 8000)),
        ])
        const link = room.links.get(room.state.host)
        const reports = await link.pc.getStats()
        const media = [...reports.values()].find((r) => r.type === 'inbound-rtp' && r.kind === 'video')
        return {
          stage,
          ms: Math.round(performance.now() - started),
          ready: video.readyState,
          muted: link.video.receiver.track.muted,
          packets: media?.packetsReceived ?? 0,
          decoded: media?.framesDecoded ?? 0,
        }
      }),
    ),
  )
  const publish = await players[0].evaluate(({ room }) => ({
    capture: room.state.screen?.local?.readyState === 'live',
    subscriptions: room.state.screen?.viewers.length,
    attached: [...room.links.values()].filter((l) => l.video.sender.track).length,
    level: room.budget.current.level,
    paused: room.budget.current.screenBps === 0,
    setupFailed: !!room.state.screen?.error,
  }))
  log({ startup, publish })
  if (publish.subscriptions !== viewers.length || startup.some((s) => s.stage !== 'play'))
    throw Error('Incomplete screen startup')
  const target = await players[1].evaluate(({ room }) => room.state.me)
  await players[0].evaluate(({ room }, id) => {
    const data = Uint8Array.from({ length: 2 * 1024 * 1024 }, (_, i) => i % 251)
    room.files.send(id, new File([data], 'fixture.bin'))
  }, target)
  await wait(() => players[1].evaluate(({ room }) => room.state.transfers?.[0]?.status === 'pending'))
  await players[1].evaluate(({ room }) => {
    Reflect.deleteProperty(window, 'showSaveFilePicker')
    if (typeof window.showSaveFilePicker === 'function') throw Error('Not isolated')
    if (room.state.transfers[0].bytes !== 0) throw Error('Unexpected initial progress')
  })
}
