export const maxPairs = 4
export const maxRate = 512 * 1024 // forwarded bytes per second
export const rateThreshold = 0.8 // leave headroom for the pairs already using this relay

export const gameRate = maxRate * 0.8 // leave room for voice and control
export const voiceRate = 20 * 1024 // per pair, both directions
const maxPing = 300
const maxLoss = 8
const switchMargin = 35

export interface Leg {
  ping?: number
  loss?: number
}

export interface Report {
  peers: (Leg & { id: string })[]
  pairs: number
  rate: number
  rebalance?: string // the other endpoint of the pair allowed to rebalance this round
}

function bounded(n: unknown, max: number) {
  return typeof n === 'number' && n >= 0 && n <= max
}

function valid(leg: Leg) {
  return (
    (leg.ping === undefined || bounded(leg.ping, 60_000)) &&
    (leg.loss === undefined || bounded(leg.loss, 100))
  )
}

// Reports are hints from another player. Keep only the fields used in scoring
// and let the relay enforce its own limits when a new pair actually arrives.
export function parseReport(value: unknown): Report | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const { peers, pairs, rate, rebalance } = value as Report
  if (
    (rebalance !== undefined && (typeof rebalance !== 'string' || !/^[\w-]{22}$/.test(rebalance))) ||
    !Array.isArray(peers) ||
    peers.length > 11 ||
    !Number.isInteger(pairs) ||
    !bounded(pairs, maxPairs) ||
    !bounded(rate, maxRate * 2)
  )
    return
  const result: Report = { peers: [], pairs, rate }
  if (rebalance) result.rebalance = rebalance
  const seen = new Set<string>()
  for (const leg of peers) {
    if (!leg || typeof leg !== 'object' || Array.isArray(leg)) return
    const { id, ping, loss } = leg
    if (typeof id !== 'string' || !/^[\w-]{22}$/.test(id) || seen.has(id) || !valid(leg)) return
    seen.add(id)
    result.peers.push({ id, ping, loss })
  }
  return result
}

// Split equal-cost routes across pairs even when everyone gets the same
// roster and reports at once. Both endpoints choose the same tie breaker.
function tieBreaker(pair: string, via: string) {
  let hash = 0x811c9dc5
  for (const ch of pair + via) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193)
  return hash >>> 0
}

type Choice = { id: string; leg: Leg; report: Report; measured?: number }

export function rankRoutes(me: string, peer: string, choices: Choice[], current?: string): string[] {
  const pair = me < peer ? me + peer : peer + me
  const routes: { id: string; cost: number; tie: number }[] = []
  for (const { id, leg, report, measured = 0 } of choices) {
    if (id === me || id === peer || !valid(leg)) continue
    const other = report.peers.find((p) => p.id === peer)
    if (!other || !valid(other)) continue
    const active = id === current
    if (!active && (report.pairs >= maxPairs || report.rate >= maxRate * rateThreshold)) continue
    if (
      Math.max(measured, (leg.ping ?? 0) + (other.ping ?? 0)) > maxPing ||
      (leg.loss ?? 0) + (other.loss ?? 0) > maxLoss
    )
      continue

    // Missing measurements affect ranking only. A newly connected relay
    // without RTP samples can still be the only usable route.
    const ping = Math.max(measured, (leg.ping ?? 100) + (other.ping ?? 100))
    const loss = (leg.loss ?? 1) + (other.loss ?? 1)
    const pairs = Math.max(0, report.pairs - Number(active))
    // The switching margin exceeds the maximum rate penalty so a pair's own
    // traffic alone cannot push it back and forth between two equal routes.
    // Stagger load-driven moves. A quality problem always counts, including
    // queueing seen in the authenticated end-to-end round trip.
    const load =
      active && report.rebalance !== peer ? 0 : 24 * pairs + 32 * Math.min(1, report.rate / maxRate)
    const cost = ping + 12 * loss + load - (active ? switchMargin : 0)
    routes.push({ id, cost, tie: tieBreaker(pair, id) })
  }
  return routes
    .sort((a, b) => a.cost - b.cost || Number(b.id === current) - Number(a.id === current) || a.tie - b.tie)
    .map(({ id }) => id)
}
