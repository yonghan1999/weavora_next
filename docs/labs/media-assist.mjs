// Offline L0 fixture, Node 24 only. No tracks, sockets, product code or persistent keys.
import { strict as assert } from 'node:assert'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from 'node:crypto'

const STEP = 50, BATCH = 20, DEADLINE = 100, PAYLOAD = 5000
const HEADER = 36, TAG = 16, SIGNATURE = 64
export const FRAME_BYTES = HEADER + PAYLOAD + TAG + SIGNATURE
const COPY_BPS = (FRAME_BYTES * 8000) / STEP

function header(scope, number) {
  const bytes = Buffer.alloc(HEADER)
  scope.copy(bytes)
  bytes.writeUInt32BE(number, 32)
  return bytes
}

function nonce(counter) {
  const iv = Buffer.alloc(12)
  iv.writeUInt32BE(counter, 8)
  return iv
}

function seal(key, counter, aad, bytes) {
  const cipher = createCipheriv('aes-256-gcm', key, nonce(counter))
  cipher.setAAD(aad)
  return Buffer.concat([aad, cipher.update(bytes), cipher.final(), cipher.getAuthTag()])
}

function open(key, counter, body) {
  const cipher = createDecipheriv('aes-256-gcm', key, nonce(counter))
  cipher.setAAD(body.subarray(0, HEADER))
  cipher.setAuthTag(body.subarray(-TAG))
  return Buffer.concat([cipher.update(body.subarray(HEADER, -TAG)), cipher.final()])
}

// Both directions need current evidence. Unknown links and TURN are ineligible even for fallback.
function cost(nodes, a, b) {
  const directions = [nodes[a].links[b], nodes[b].links[a]]
  if (!directions.every((d) => d?.direct === true && d.authenticated === true && d.stable === true &&
    Number.isFinite(d.ms) && d.ms >= 0 && d.ms <= 20 && Number.isFinite(d.loss) && d.loss >= 0 && d.loss <= 0.02))
    return Infinity
  return Math.max(...directions.map((d) => d.ms + 100 * d.loss))
}

function slots(node) {
  if (node.metered !== false || node.lowBattery !== false || node.cpuOK !== true ||
    !Number.isFinite(node.queueMs) || node.queueMs < 0 || node.queueMs > 10 || !Number.isFinite(node.spareBps)) return 0
  return Math.max(0, Math.min(2, Math.floor(node.spareBps / COPY_BPS)))
}

// Roots always receive directly from 0. Only non-roots can be children, with exactly one parent.
function plan(nodes, audience, assist) {
  const parents = new Map(audience.map(({ id }) => [id, 0]))
  if (assist !== true) return parents
  const roots = audience.filter((v) => v.help && slots(nodes[v.id]) > 0)
    .sort((a, b) => cost(nodes, 0, a.id) - cost(nodes, 0, b.id) || a.id - b.id)
    .slice(0, Math.ceil(audience.length / 3))
  const load = new Map(roots.map(({ id }) => [id, 0]))
  for (const child of audience) {
    if (!child.via || load.has(child.id)) continue
    const score = (id) => Math.max(cost(nodes, 0, id), cost(nodes, id, child.id)) + nodes[id].queueMs
    const [best] = [...load.keys()].filter((id) => load.get(id) < slots(nodes[id]) && Number.isFinite(score(id)))
      .sort((a, b) => score(a) - score(b) || load.get(a) - load.get(b) || a - b)
    if (best !== undefined) {
      parents.set(child.id, best)
      load.set(best, load.get(best) + 1)
    }
  }
  return parents
}

export class MediaLab {
  #source = generateKeyPairSync('ed25519')
  #room = randomUUID()
  #stream = randomUUID()
  #channels
  #epoch = 0
  #parents = new Map()
  #key
  #scope
  #start
  #last

  constructor(size, onVerify) {
    // Assume already authenticated pairwise channels and a pinned source key, not a key exchange.
    this.#channels = Array.from({ length: size }, () => randomBytes(32))
    this.onVerify = onVerify
    this.nodes = Array.from({ length: size }, () => ({
      links: Array.from({ length: size }, () => ({ direct: true, authenticated: true, stable: true, ms: 8, loss: 0 })),
      metered: false, lowBattery: false, cpuOK: true, queueMs: 0, spareBps: 2_000_000,
      key: undefined, seen: new Set(),
    }))
  }

  stop() {
    this.#parents.clear()
    this.#key?.fill(0)
    this.#key = undefined
    for (const node of this.nodes) {
      node.key?.fill(0)
      node.key = undefined
      node.seen.clear()
    }
  }

  // The sole membership/consent transition. Synchronous barrier, no queued frames or old leases.
  begin(now, grants, assist = false) {
    this.stop()
    this.#start = now
    this.#last = -1
    this.#epoch++
    const audience = []
    for (let id = 1; id < this.nodes.length; id++) {
      const g = grants[id]
      if (g?.member === true && g.trusted === true && g.grant === true && g.watch === true &&
        Number.isFinite(cost(this.nodes, 0, id))) {
        audience.push({ id, via: g.via === true, help: g.help === true })
      }
    }
    if (!audience.length) return 0
    const context = ['lab/screen/v1', this.#room, 0, this.#stream, this.#epoch, now, BATCH, STEP, DEADLINE, audience]
    this.#scope = createHash('sha256').update(JSON.stringify(context)).digest()
    this.#key = randomBytes(32)
    let bytes = 0
    for (const { id } of audience) {
      const envelope = seal(this.#channels[id], this.#epoch, header(this.#scope, id), this.#key)
      this.nodes[id].key = open(this.#channels[id], this.#epoch, envelope)
      bytes += envelope.length
    }
    this.#parents = plan(this.nodes, audience, assist)
    return bytes
  }

  #active(now) {
    if (now >= this.#start + BATCH * STEP) this.stop()
    return this.#key !== undefined && Number.isSafeInteger(now) && now >= this.#start
  }

  // Only demotions within a lease. A failed helper cannot re-enlist midway through a batch.
  routes(now) {
    const live = new Map()
    if (!this.#active(now)) return live
    for (const [to, from] of this.#parents) {
      if (!Number.isFinite(cost(this.nodes, 0, to))) continue
      if (from !== 0) {
        const count = [...this.#parents.values()].filter((id) => id === from).length
        if (count > slots(this.nodes[from]) || !Number.isFinite(cost(this.nodes, 0, from)) ||
          !Number.isFinite(cost(this.nodes, from, to))) this.#parents.set(to, 0)
      }
      live.set(to, this.#parents.get(to))
    }
    return live
  }

  issue(now) {
    const seq = (now - this.#start) / STEP
    assert(this.#active(now) && Number.isInteger(seq) && seq > this.#last, 'Inactive batch or reused sequence')
    this.#last = seq
    const body = seal(this.#key, seq, header(this.#scope, seq), Buffer.alloc(PAYLOAD, seq))
    return Buffer.concat([body, sign(null, body, this.#source.privateKey)])
  }

  // `from` is the authenticated incoming edge, never a sender field supplied by a packet.
  receive(from, to, packet, now) {
    if (!Buffer.isBuffer(packet) || packet.length !== FRAME_BYTES) return 'format'
    const routes = this.routes(now)
    if (!routes.has(to) || routes.get(to) !== from) return 'route'
    if (!packet.subarray(0, 32).equals(this.#scope)) return 'scope'
    const seq = packet.readUInt32BE(32)
    const age = now - (this.#start + seq * STEP)
    if (seq >= BATCH || age < 0 || age >= DEADLINE) return 'deadline'
    if (from !== 0 && (routes.get(from) !== 0 || !this.nodes[from].seen.has(seq))) return 'hop'
    const receiver = this.nodes[to]
    if (receiver.seen.has(seq)) return 'replay'
    const body = packet.subarray(0, -SIGNATURE)
    const start = performance.now()
    const valid = verify(null, body, this.#source.publicKey, packet.subarray(-SIGNATURE))
    this.onVerify?.((performance.now() - start) * 1000)
    if (!valid) return 'signature'
    try {
      open(receiver.key, seq, body)
    } catch {
      return 'auth'
    }
    receiver.seen.add(seq)
    return 'accepted'
  }
}

export const profiles = ['mesh', 'assist', 'congestion', 'failure', 'limited', 'leave']

export function simulate(size, profile, onVerify) {
  assert([8, 12].includes(size) && profiles.includes(profile))
  const lab = new MediaLab(size, onVerify)
  const grants = lab.nodes.map(() => ({ member: true, trusted: true, grant: true, watch: true, via: true, help: true }))
  const sent = Array(size).fill(0)
  const received = Array(size).fill(0)
  let keyBytes = 0, expected = 0, fallback = 0, lost = 0, paused = 0, peak = 0
  const ticks = 2 * BATCH
  const duration = ticks * STEP
  const budget = profile === 'limited' ? Math.ceil((size - 1) / 3) + 1 : size - 1
  let nominal
  for (let tick = 0; tick < ticks; tick++) {
    const now = tick * STEP
    if (tick % BATCH === 0) {
      keyBytes += lab.begin(now, grants, profile !== 'mesh')
      nominal = lab.routes(now)
    }
    if (tick === BATCH + 5 && profile === 'leave') {
      grants[1] = undefined
      keyBytes += lab.begin(now, grants) // emergency direct-only rekey after the first helper leaves
    }
    if (tick === BATCH && profile === 'congestion') lab.nodes[1].queueMs = 60
    const dropping = tick === BATCH && ['failure', 'limited'].includes(profile)
    const packet = lab.issue(now)
    const initial = sent[0]
    const delivered = new Set()
    const send = (from, to, at, drop = false) => {
      assert.equal(lab.routes(at).get(to), from)
      if (from === 0 && sent[0] - initial >= budget * FRAME_BYTES) {
        paused++
        return
      }
      sent[from] += packet.length // count attempts, including the missing second hop
      if (drop) {
        lost++
        return
      }
      assert.equal(lab.receive(from, to, packet, at + 8), 'accepted')
      assert(!delivered.has(to))
      delivered.add(to)
      received[to]++
      if (from === 0 && nominal.get(to) !== 0) fallback++
    }
    const routes = lab.routes(now)
    expected += grants.slice(1).filter(Boolean).length
    for (const [to, from] of routes) if (from === 0) send(from, to, now)
    for (const [to, from] of routes) if (from !== 0) send(from, to, now + 8, dropping && from === 1)
    if (dropping) {
      for (const [to, from] of routes) {
        if (from !== 1) continue
        lab.nodes[from].links[to].stable = false
        send(0, to, now + 30) // synthetic timeout, same packet, no new nonce or signer
      }
    }
    peak = Math.max(peak, sent[0] - initial)
  }
  lab.stop()
  const accepted = received.reduce((sum, n) => sum + n, 0)
  assert.equal(accepted + paused, expected)
  const sourceBytes = sent[0] + keyBytes
  const helperBytes = sent.slice(1).reduce((sum, n) => sum + n, 0)
  return { size, profile, sourceBytes, keyBytes, helperBytes, roomBytes: sourceBytes + helperBytes,
    sourceBps: sourceBytes * 8000 / duration, peakMediaBps: peak * 8000 / STEP, byHelper: sent.slice(1),
    expected, accepted, fallback, lost, paused, byViewer: received.slice(1) }
}

if (import.meta.main) {
  const us = []
  const rows = [8, 12].flatMap((n) => profiles.map((p) => simulate(n, p, (value) => us.push(value))))
  us.sort((a, b) => a - b)
  const p = (fraction) => Math.round(us[Math.ceil(fraction * us.length) - 1])
  console.log(JSON.stringify({ model: 'offline-synthetic', rows, verifyUs: { n: us.length, p50: p(0.5), p95: p(0.95) } }))
}
