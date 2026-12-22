export const maxPairs = 4
export const maxRate = 512 * 1024 // forwarded bytes per second
export const rateThreshold = 0.8 // leave headroom for the pairs already using this relay
export const reportLifetime = 10_000
export const gameRate = maxRate * 0.8 // leave room for voice and control
export const voiceRate = 20 * 1024 // per pair, both directions
const maxPing = 300
const maxLoss = 8
const maxJitter = 90
const switchMargin = 35
// Prefer one helper unless two are materially better for the players.
const extraHopCost = 90

export interface Leg {
  ping?: number
  loss?: number
  jitter?: number
  pressure?: number // 0–100 uplink pressure, not a raw bandwidth measurement
}

interface Neighbours {
  rebalance?: string // the other endpoint of the pair allowed to rebalance this round
  peers: (Leg & { id: string })[]
  pairs: number
  rate: number
}

// The first helper can include a recent, non-recursive extract from its direct
// neighbours. Each bridge describes a possible second helper, never a third.
export interface Bridge extends Neighbours {
  id: string
  age: number
}

export interface Report extends Neighbours {
  delegated?: { origin: string; target: string } // for the preceding helper only
  bridges?: Bridge[]
}

function bounded(n: unknown, max: number) {
  return typeof n === 'number' && n >= 0 && n <= max
}

function validId(id: unknown) {
  return typeof id === 'string' && /^[\w-]{22}$/.test(id)
}

function valid(leg: Leg) {
  return (
    (leg.ping === undefined || bounded(leg.ping, 60_000)) &&
    (leg.loss === undefined || bounded(leg.loss, 100)) &&
    (leg.jitter === undefined || bounded(leg.jitter, 60_000)) &&
    (leg.pressure === undefined || bounded(leg.pressure, 100))
  )
}

function readNeighbours({ peers, pairs, rate }: Neighbours): Neighbours | undefined {
  if (
    !Array.isArray(peers) ||
    peers.length > 11 ||
    !Number.isInteger(pairs) ||
    !bounded(pairs, maxPairs) ||
    !bounded(rate, maxRate * 2)
  )
    return
  const result: Neighbours = { peers: [], pairs, rate }
  const seen = new Set<string>()
  for (const leg of peers) {
    if (!leg || typeof leg !== 'object' || Array.isArray(leg)) return
    const { id, ping, loss, jitter, pressure } = leg
    if (!validId(id) || seen.has(id) || !valid(leg)) return
    seen.add(id)
    result.peers.push({ id, ping, loss, jitter, pressure })
  }
  return result
}

// Reports are hints, never membership or permission to forward. Retain only
// measurements, bound both lists to the room size and reject recursive reports.
export function parseReport(value: unknown): Report | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { bridges, rebalance, delegated } = value as Report
  const result: Report | undefined = readNeighbours(value as Report)
  if (!result || (rebalance !== undefined && !validId(rebalance))) return
  if (rebalance) result.rebalance = rebalance
  if (delegated !== undefined) {
    if (
      !delegated ||
      typeof delegated !== 'object' ||
      !validId(delegated.origin) ||
      !validId(delegated.target) ||
      delegated.origin >= delegated.target ||
      !result.peers.some((p) => p.id === delegated.target)
    )
      return
    result.delegated = { origin: delegated.origin, target: delegated.target }
  }
  if (bridges !== undefined) {
    if (!Array.isArray(bridges) || bridges.length > result.peers.length) return
    const direct = new Set(result.peers.map((p) => p.id))
    result.bridges = []
    for (const bridge of bridges) {
      if (
        !bridge ||
        typeof bridge !== 'object' ||
        Array.isArray(bridge) ||
        'bridges' in bridge ||
        !direct.delete(bridge.id) ||
        !bounded(bridge.age, reportLifetime)
      )
        return
      const next = readNeighbours(bridge)
      if (!next) return
      if (bridge.rebalance !== undefined) {
        if (!validId(bridge.rebalance) || !next.peers.some((p) => p.id === bridge.rebalance)) return
        next.rebalance = bridge.rebalance
      }
      result.bridges.push({ ...next, id: bridge.id, age: bridge.age })
    }
  }
  return result
}

// Split equally good routes across pairs with the same roster, without
// reshuffling them whenever a new report arrives.
function tieBreaker(pair: string, via: string) {
  let hash = 0x811c9dc5
  for (const ch of pair + via) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193)
  return hash >>> 0
}

type Choice = { id: string; leg: Leg; report: Report; measured?: number; measuredLoss?: number; age?: number }
type Ranked = { id: string; hops: number; cost: number; tie: number }

// Route keys are one member ID, or "first/second" in local traversal order.
// Member IDs consist only of base64url characters. The reverse path orders
// them the other way, but uses the same signature scope and tie breaker.
export function rankRoutes(me: string, peer: string, choices: Choice[], current?: string): string[] {
  const pair = me < peer ? me + peer : peer + me
  const routes: Ranked[] = []

  for (const { id, leg, report, measured = 0, measuredLoss = 0, age = 0 } of choices) {
    if (id === me || id === peer || !valid(leg) || age > reportLifetime) continue
    const rate = (load: Neighbours) => Math.min(1, load.rate / maxRate)
    const consider = (last: Leg, middle?: Leg, second?: Bridge) => {
      const key = second ? id + '/' + second.id : id
      const active = key === current
      const helpers = second ? [report, second] : [report]
      if (!active && helpers.some((h) => h.pairs >= maxPairs || rate(h) >= rateThreshold)) return
      const legs = middle ? [leg, middle, last] : [leg, last]
      if (!legs.every(valid)) return
      const rtt = active ? measured : 0
      const deliveredLoss = active ? measuredLoss : 0
      const jitter = legs.reduce((n, l) => n + (l.jitter ?? 0), 0)
      const pressure = Math.max(...legs.map((l) => l.pressure ?? 0))
      if (
        Math.max(
          rtt,
          legs.reduce((n, l) => n + (l.ping ?? 0), 0),
        ) > maxPing ||
        Math.max(
          deliveredLoss,
          legs.reduce((n, l) => n + (l.loss ?? 0), 0),
        ) > maxLoss ||
        jitter > maxJitter ||
        (!active && pressure >= 100)
      )
        return

      // Missing measurements affect ranking only. A newly connected relay
      // without RTP samples can still be the only usable route.
      const ping = Math.max(
        rtt,
        legs.reduce((n, l) => n + (l.ping ?? 100), 0),
      )
      const loss = Math.max(
        deliveredLoss,
        legs.reduce((n, l) => n + (l.loss ?? 1), 0),
      )
      // Stagger load-driven moves on either helper. Only the nominated
      // pair can migrate because of that helper's other passengers. The
      // switching margin exceeds the penalty from the pair's own traffic.
      const load = Math.max(
        ...helpers.map((h) =>
          active && h.rebalance !== peer ? 0 : 24 * Math.max(0, h.pairs - Number(active)) + 32 * rate(h),
        ),
      )
      const cost = ping + 12 * loss + jitter * 1.5 + pressure * 0.5 + load - (active ? switchMargin : 0)
      const canonical = second && me > peer ? second.id + '/' + id : key
      routes.push({ id: key, hops: helpers.length, cost, tie: tieBreaker(pair, canonical) })
    }
    const last = report.peers.find((p) => p.id === peer)
    if (last) consider(last)
    for (const bridge of report.bridges ?? []) {
      if (bridge.age + age > reportLifetime || [me, peer, id].includes(bridge.id)) continue
      const middle = report.peers.find((p) => p.id === bridge.id)
      const end = bridge.peers.find((p) => p.id === peer)
      if (middle && end) consider(end, middle, bridge)
    }
  }
  return routes
    .sort(
      (a, b) =>
        a.cost - b.cost + (a.hops - b.hops) * extraHopCost ||
        a.hops - b.hops ||
        Number(b.id === current) - Number(a.id === current) ||
        a.tie - b.tie,
    )
    .map(({ id }) => id)
}

// RTP statistics from individual direct links do not reveal dropped SCTP
// datagrams at a busy helper. Count encrypted game and voice traffic between
// the two endpoints; counters travel only in the authenticated heartbeat.
// An independent reliable heartbeat also detects a completely silent fast lane.
export class DeliveryWindow {
  readonly sent = { game: 0, voice: 0 }
  readonly received = { game: 0, voice: 0 }
  private previous = { game: 0, voice: 0 }
  private local = { game: 0, voice: 0 }
  inbound?: number
  outbound?: number

  sample(counters: unknown) {
    if (!counters || typeof counters !== 'object') return
    let worst: number | undefined
    for (const kind of ['game', 'voice'] as const) {
      const total = (counters as Record<string, unknown>)[kind]
      if (
        typeof total !== 'number' ||
        !Number.isSafeInteger(total) ||
        total < this.previous[kind] ||
        total > 0xffffffff
      )
        continue
      const sent = total - this.previous[kind]
      const received = this.received[kind] - this.local[kind]
      this.previous[kind] = total
      this.local[kind] = this.received[kind]
      // Small samples are noisy. Tolerate one frame crossing the heartbeat
      // boundary out of order. Three poor reports are required before migration.
      if (sent >= 30) worst = Math.max(worst ?? 0, Math.round((1000 * (sent - received - 1)) / sent) / 10)
    }
    this.inbound = worst
  }

  acknowledge(loss: unknown) {
    this.outbound = typeof loss === 'number' && bounded(loss, 100) ? loss : undefined
  }

  get loss() {
    if (this.inbound !== undefined || this.outbound !== undefined)
      return Math.max(this.inbound ?? 0, this.outbound ?? 0)
  }
}
