import { gameHeader } from '../game/gameDelivery'
import { gameRate, maxPairs, maxRate, rateThreshold, voiceRate } from './relayPolicy'
import type { Link } from '../rtc/rtcLink'

// Header flags encode the hop explicitly. A request with a second helper is
// rewritten to a transit packet between helpers, then to a final delivery.
// Transit cannot carry another next hop. Deliveries cannot be forwarded.
export const Kind = { offer: 1, answer: 2, control: 3, game: 4, voice: 5, stop: 6 } as const
const delivered = 128
const extended = 64
const transit = 32
const idLength = 22
const header = 1 + idLength
const encode = new TextEncoder()
const decode = new TextDecoder()

type RelayLink = Pick<Link, 'sendRelay'>
type Extension = { via: string } | { origin: string }

export function sendFrame(link: RelayLink, kind: number, id: string, body?: Uint8Array, extra?: Extension) {
  const size = header + (extra ? idLength : 0)
  const frame = new Uint8Array(size + (body?.length ?? 0))
  frame[0] = kind | (extra ? ('via' in extra ? extended : transit) : 0)
  frame.set(encode.encode(id), 1)
  if (extra) frame.set(encode.encode('via' in extra ? extra.via : extra.origin), header)
  if (body) frame.set(body, size)
  const type = kind & 127
  return link.sendRelay(frame, type === Kind.game || type === Kind.voice)
}

export function readFrame(data: ArrayBuffer, fast: boolean) {
  const frame = new Uint8Array(data)
  const flags = frame[0] & (extended | transit | delivered)
  if (flags & transit && flags !== transit) return
  const offset = header + (flags & (extended | transit) ? idLength : 0)
  const size = frame.length - offset
  const kind = frame[0] & 31
  if (fast !== (kind === Kind.game || kind === Kind.voice)) return
  // Each sealed payload includes a 4-byte counter and 16-byte authentication tag.
  switch (kind) {
    case Kind.offer:
    case Kind.answer:
      if (size <= idLength || size > 1024) return
      break
    case Kind.control:
      if (size <= 20 || size > 40_000) return
      break
    case Kind.game:
      if (size < 20 + gameHeader || size > 1520 + gameHeader) return
      break
    case Kind.voice:
      if (size < 25 || size > 1120) return
      break
    case Kind.stop:
      if (size !== idLength) return
      break
    default:
      return
  }
  const id = decode.decode(frame.subarray(1, header))
  if (!/^[\w-]{22}$/.test(id)) return
  let extra: Extension | undefined
  if (offset !== header) {
    const other = decode.decode(frame.subarray(header, offset))
    if (other === id || !/^[\w-]{22}$/.test(other)) return
    extra = flags === transit ? { origin: other } : { via: other }
  }
  return { kind, id, delivery: !!(flags & delivered), extra, body: frame.subarray(offset) }
}

// Short bursts are allowed. Bound both tiny packets and bytes before
// copying data, including traffic competing with our own voice and game.
export class Budget {
  private remaining: number
  private last = performance.now()
  constructor(private burst: number) {
    this.remaining = burst
  }
  take(cost: number, rate: number, reserve = 0, burst = this.burst) {
    const now = performance.now()
    this.remaining = Math.min(this.burst, burst, this.remaining + ((now - this.last) * rate) / 1000)
    this.last = now
    if (this.remaining < cost + reserve) return false
    this.remaining -= cost
    return true
  }
}

// At most one end is behind a neighbouring helper. A pair is pinned to
// precisely these links, so a different helper cannot hijack an active pair.
type End = { id: string; via?: string }
type Queued = { from: End; to: End; body: Uint8Array; size: number; since: number }
type Pair = {
  instance: Uint8Array
  low: End
  high: End
  active: boolean
  lastLow: number
  lastHigh: number
  share: Budget
  voice: Budget
}

export class RelaySwitch {
  private pairs = new Map<string, Pair>()
  private waiting = new Map<string, Queued[]>()
  private drain?: number
  private budget = new Budget(maxRate / 4)
  private pressure = new Map<string, number>()
  private bytes = 0
  private last = performance.now()
  rate = 0
  allowNew = true
  private nominated?: Pair
  private rotateAt = 0

  constructor(
    private direct: (id: string) => RelayLink | undefined,
    private game: (id: string) => boolean,
    private changed: (count: number) => void,
    private advertised: (helper: string, endpoint: string) => boolean = () => false,
  ) {}

  // Local observations matter even if a remote player ignores our reports.
  // Stop reserving routes on a saturated upload and preserve voice/control.
  setPressure(legs: { id: string; pressure?: number }[]) {
    this.pressure = new Map(legs.map(({ id, pressure }) => [id, pressure ?? 0]))
  }

  get load() {
    return this.pairs.size
  }

  // Nominate a single pair for load-driven migration. Rotate every five
  // measurement intervals, without revealing other pairs to the recipient.
  rebalance(id: string) {
    return this.nominated?.low.id === id && !this.nominated.low.via ? this.nominated.high.id : undefined
  }

  // The initiator can be behind one other helper. Only tell that helper
  // which of its existing routes may move, never broadcast the entire pair.
  delegated(id: string) {
    if (this.nominated?.low.via === id)
      return { origin: this.nominated.low.id, target: this.nominated.high.id }
  }

  private publish() {
    this.changed([...this.pairs.values()].filter((p) => p.active).length)
  }

  private send(from: End, to: End, kind: number, data?: Uint8Array) {
    const link = this.direct(to.via ?? to.id)
    if (!link) return false
    if (to.via) return sendFrame(link, kind, to.id, data, { origin: from.id })
    return sendFrame(link, kind | delivered, from.id, data, from.via ? { via: from.via } : undefined)
  }

  // A small image is a reliable room message. Several recipients may use
  // the same helper. Briefly queue the excess rather than disconnecting the
  // last recipient when the upload budget is temporarily empty. Never queue
  // stale voice/game, skip an ordered message or send after a route is gone.
  private schedule() {
    if (!this.waiting.size || this.drain !== undefined) return
    this.drain = window.setTimeout(() => {
      this.drain = undefined
      for (const [key, queue] of this.waiting) {
        const pair = this.pairs.get(key)!
        const { from, to, body, size, since } = queue[0]
        if (performance.now() - since > 2000) {
          this.remove(key, pair)
          continue
        }
        if (!this.budget.take(size, maxRate, 8192)) continue
        if (!this.send(from, to, Kind.control, body)) {
          this.remove(key, pair)
          continue
        }
        this.bytes += size
        queue.shift()
        if (!queue.length) this.waiting.delete(key)
      }
      this.schedule()
    }, 25)
  }

  private remove(key: string, pair: Pair) {
    this.pairs.delete(key)
    if (this.waiting.delete(key) && !this.waiting.size) {
      clearTimeout(this.drain)
      this.drain = undefined
    }
    if (this.nominated === pair) this.nominated = undefined
    this.send(pair.high, pair.low, Kind.stop, pair.instance)
    this.send(pair.low, pair.high, Kind.stop, pair.instance)
    if (pair.active) this.publish()
  }

  forward(sender: string, target: string, kind: number, body: Uint8Array, extra?: Extension) {
    if (!this.direct(sender) || sender === target || kind & ~31) return
    const from: End = extra && 'origin' in extra ? { id: extra.origin, via: sender } : { id: sender }
    const to: End = extra && 'via' in extra ? { id: target, via: extra.via } : { id: target }
    const helper = from.via ?? to.via
    if (from.id === to.id || (helper && (helper === from.id || helper === to.id))) return
    const [low, high] = from.id < to.id ? [from, to] : [to, from]
    const key = [low.id, high.id, low.via, high.via].join('/')
    let pair = this.pairs.get(key)
    const now = Date.now()
    if (kind === Kind.offer) {
      if (from !== low || pair || body.length <= idLength) return
      const instance = body.slice(0, idLength)
      if (
        !this.direct(to.via ?? to.id) ||
        !this.allowNew ||
        this.load >= maxPairs ||
        this.waiting.size ||
        this.rate >= maxRate * rateThreshold ||
        (this.pressure.get(sender) ?? 0) >= 100 ||
        (this.pressure.get(to.via ?? to.id) ?? 0) >= 100 ||
        (helper && !this.advertised(helper, from.via ? from.id : to.id))
      ) {
        this.send(to, from, Kind.stop, instance)
        return
      }
      pair = {
        instance,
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
    if ((kind === Kind.answer || kind === Kind.stop) && !pair.instance.every((byte, i) => body[i] === byte))
      return
    if (!this.direct(to.via ?? to.id) || kind === Kind.stop) return this.remove(key, pair)
    if (kind === Kind.answer) {
      if (from !== high || pair.active) return
      pair.active = true
      this.publish()
    } else if (!pair.active && kind !== Kind.offer) return
    // Each helper checks its adjacent actual player. Both endpoints also
    // enforce both game flags; the middle link cannot grant game permission.
    if (kind === Kind.game && ((!from.via && !this.game(from.id)) || (!to.via && !this.game(to.id)))) return
    const size = header + body.length + (helper ? idLength : 0)
    const fast = kind === Kind.voice || kind === Kind.game
    // Limit bulk traffic per pair, leaving room for key exchange, heartbeats
    // and chat. Never replace an ordered message with an unnoticed gap.
    if (kind === Kind.game) {
      const pressure = this.pressure.get(to.via ?? to.id) ?? 0
      const available = Math.min(1, Math.max(0.25, (110 - pressure) / 80))
      // Split the *burst* as well as the sustained rate. Otherwise the first
      // two pairs can empty the entire shared bucket in a single event loop.
      if (!pair.share.take(size, (gameRate * available) / this.load, 0, maxRate / (8 * this.load))) return
    }
    // Two-hop voice carries 22 extra bytes for each of 100 frames/s per pair.
    if (kind === Kind.voice && !pair.voice.take(size, voiceRate + (helper ? idLength * 100 : 0))) return
    // Across all pairs allow at most 64 KiB of concurrent game bursts.
    // The rest covers four voice bursts (~20 KiB) and one full control frame.
    // Large image messages must also leave a short reserve for live speech.
    const reserve = kind === Kind.game ? maxRate / 8 : kind === Kind.control && size > 1024 ? 8192 : 0
    const pending = kind === Kind.control && this.waiting.get(key)
    if (pending || !this.budget.take(size, maxRate, reserve)) {
      if (fast) return
      const queue = pending || []
      if (
        kind !== Kind.control ||
        queue.length >= 12 ||
        queue.reduce((sum, f) => sum + f.size, size) > 80 * 1024
      )
        return this.remove(key, pair)
      queue.push({ from, to, body, size, since: performance.now() })
      this.waiting.set(key, queue)
      this.schedule()
    } else {
      if (!this.send(from, to, kind, body)) {
        if (!fast) this.remove(key, pair)
        return
      }
      this.bytes += size
    }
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

  // Repairing a direct link to a distant endpoint need not interrupt its
  // existing circuit through another helper. Explicit removal always does.
  drop(id?: string, removed = true) {
    for (const [key, pair] of this.pairs) {
      if (
        !id ||
        [pair.low, pair.high].some((end) => end.via === id || (end.id === id && (removed || !end.via)))
      )
        this.remove(key, pair)
    }
  }
}
