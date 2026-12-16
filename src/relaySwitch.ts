import { gameRate, maxPairs, maxRate, rateThreshold, voiceRate } from './relayPolicy'
import type { Link } from './rtcLink'

// Requests name a destination. The intermediate replaces that ID with the
// authenticated sender and sets the high bit. A delivery can never be routed.
export const Kind = { offer: 1, answer: 2, control: 3, game: 4, voice: 5, stop: 6 } as const
const delivered = 128
const header = 23
const encode = new TextEncoder()
const decode = new TextDecoder()

export function sendFrame(link: Link, kind: number, id: string, body?: Uint8Array) {
  const frame = new Uint8Array(header + (body?.length ?? 0))
  frame[0] = kind
  frame.set(encode.encode(id), 1)
  if (body) frame.set(body, header)
  const type = kind & 127
  return link.sendRelay(frame, type === Kind.game || type === Kind.voice)
}

export function readFrame(data: ArrayBuffer, fast: boolean) {
  const frame = new Uint8Array(data)
  const size = frame.length - header
  const kind = frame[0] & 127
  if (fast !== (kind === Kind.game || kind === Kind.voice)) return
  // Each sealed payload includes a 4-byte counter and 16-byte authentication tag.
  switch (kind) {
    case Kind.offer:
    case Kind.answer:
      if (size < 1 || size > 1024) return
      break
    case Kind.control:
      if (size <= 20 || size > 40_000) return
      break
    case Kind.game:
      if (size < 40 || size > 1520) return
      break
    case Kind.voice:
      if (size < 25 || size > 1120) return
      break
    case Kind.stop:
      if (size !== 0) return
      break
    default:
      return
  }
  const id = decode.decode(frame.subarray(1, header))
  if (!/^[\w-]{22}$/.test(id)) return
  return { kind, id, delivery: !!(frame[0] & delivered), body: frame.subarray(header) }
}

// Short bursts are allowed. Bound both tiny packets and bytes before
// copying data, including traffic competing with our own voice and game.
export class Budget {
  private remaining: number
  private last = performance.now()
  constructor(private burst: number) {
    this.remaining = burst
  }
  take(cost: number, rate: number) {
    const now = performance.now()
    this.remaining = Math.min(this.burst, this.remaining + ((now - this.last) * rate) / 1000)
    this.last = now
    if (this.remaining < cost) return false
    this.remaining -= cost
    return true
  }
}

type Pair = {
  low: string
  high: string
  active: boolean
  lastLow: number
  lastHigh: number
  share: Budget
  voice: Budget
}

export class RelaySwitch {
  private pairs = new Map<string, Pair>()
  private budget = new Budget(maxRate / 4)
  private bytes = 0
  private last = performance.now()
  rate = 0
  private nominated?: Pair
  private rotateAt = 0

  constructor(
    private direct: (id: string) => Link | undefined,
    private game: (id: string) => boolean,
    private changed: (count: number) => void,
  ) {}

  get load() {
    return this.pairs.size
  }

  // Nominate a single pair for load-driven migration. Rotate every five
  // measurement intervals, without revealing other pairs to the recipient.
  rebalance(id: string) {
    return this.nominated?.low === id ? this.nominated.high : undefined
  }

  private publish() {
    this.changed([...this.pairs.values()].filter((p) => p.active).length)
  }
  private remove(key: string, pair: Pair) {
    this.pairs.delete(key)
    if (this.nominated === pair) this.nominated = undefined
    for (const [id, other] of [
      [pair.low, pair.high],
      [pair.high, pair.low],
    ]) {
      const link = this.direct(id)
      if (link) sendFrame(link, Kind.stop | delivered, other)
    }
    if (pair.active) this.publish()
  }

  forward(from: string, to: string, kind: number, body: Uint8Array) {
    const source = this.direct(from)
    if (!source || from === to || kind & delivered) return
    const target = this.direct(to)
    const [low, high] = from < to ? [from, to] : [to, from]
    const key = low + high
    let pair = this.pairs.get(key)
    const now = Date.now()
    if (kind === Kind.offer) {
      if (from !== low || pair) return
      if (!target || this.load >= maxPairs || this.rate >= maxRate * rateThreshold) {
        sendFrame(source, Kind.stop | delivered, to)
        return
      }
      pair = {
        low,
        high,
        active: false,
        lastLow: now,
        lastHigh: now,
        share: new Budget(maxRate / 8),
        voice: new Budget(voiceRate / 4),
      }
      this.pairs.set(key, pair)
    }
    if (!pair) return
    if (!target || kind === Kind.stop) return this.remove(key, pair)
    if (kind === Kind.answer) {
      if (from !== high || pair.active) return
      pair.active = true
      this.publish()
    } else if (!pair.active && kind !== Kind.offer) return
    if (kind === Kind.game && (!this.game(from) || !this.game(to))) return
    const size = header + body.length
    const fast = kind === Kind.voice || kind === Kind.game
    // Limit bulk traffic per pair, leaving room for key exchange, heartbeats
    // and chat. Never replace an ordered message with an unnoticed gap.
    if (kind === Kind.game && !pair.share.take(size, gameRate / this.load)) return
    if (kind === Kind.voice && !pair.voice.take(size, voiceRate)) return
    if (!this.budget.take(size, maxRate) || !sendFrame(target, kind | delivered, from, body)) {
      if (!fast) this.remove(key, pair)
      return
    }
    this.bytes += size
    if (from === low) pair.lastLow = now
    else pair.lastHigh = now
  }

  tick() {
    const now = performance.now()
    this.rate = Math.min(maxRate * 2, Math.round((this.bytes * 1000) / Math.max(1, now - this.last)))
    this.last = now
    this.bytes = 0
    for (const [key, pair] of this.pairs) {
      if (Date.now() - Math.min(pair.lastLow, pair.lastHigh) > (pair.active ? 16_000 : 6_000))
        this.remove(key, pair)
    }
    if (!this.nominated || now >= this.rotateAt) {
      const active = [...this.pairs.values()].filter((p) => p.active)
      const index = this.nominated ? active.indexOf(this.nominated) + 1 : 0
      this.nominated = active[index] ?? active[0]
      this.rotateAt = now + 15_000
    }
  }

  drop(id?: string) {
    for (const [key, pair] of this.pairs)
      if (!id || pair.low === id || pair.high === id) this.remove(key, pair)
  }
}
