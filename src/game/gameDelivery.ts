import type { GameCounter } from '../network/connectionTrace'

// Authentication and membership are checked by Room/PeerRelay before entry.
// A sequence belongs to the directed pair, never to a particular transport.
export const gameHeader = 24
const business = 1,
  receipt = 2,
  challenge = 3,
  echo = 4
const windowSize = 8192
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n))
function frame(type: number, size = 0) {
  const bytes = new Uint8Array(gameHeader + size)
  bytes.set([87, 71, 1, type])
  return bytes
}
function reply(packet: Uint8Array, type: number) {
  const result = packet.slice(0, gameHeader)
  result[3] = type
  return result
}
function same(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}

class Direction {
  readonly stream = random(8)
  sent = 0n
  remote?: bigint
  high = 0n
  seen = new BigUint64Array(windowSize)
  nextReceipt = 0
  receiptPath?: object
  requestPath?: object
  nextRequest = 0
  pending?: { bytes: Uint8Array; until: number; route: object }
}
type Probe = {
  next: number
  respond: number
  until: number
  heard: number
  token?: Uint8Array
  deadline: number
}
type Send = (packet: Uint8Array) => void
export class GameDelivery {
  private pairs = new Map<string, Direction>()
  private probes = new WeakMap<object, Probe>()
  private routes = new WeakMap<object, number>()
  private generation = 0
  constructor(
    private count: (id: string, event: GameCounter) => void,
    private deliver: (id: string, packet: Uint8Array) => void,
    private now = () => performance.now(),
  ) {}
  private pair(id: string) {
    let p = this.pairs.get(id)
    if (!p) this.pairs.set(id, (p = new Direction()))
    return p
  }
  private state(path: object) {
    let p = this.probes.get(path)
    if (!p) this.probes.set(path, (p = { next: 0, respond: 0, until: 0, heard: 0, deadline: 0 }))
    return p
  }
  forget(id: string) {
    this.pairs.delete(id)
  }
  resetProbes() {
    this.probes = new WeakMap()
  }
  close() {
    this.pairs.clear()
    this.resetProbes()
  }
  validate(id: string, path: object, send: Send) {
    const now = this.now(),
      p = this.state(path)
    if (now >= p.next) {
      const bytes = frame(challenge)
      bytes.set(random(20), 4)
      p.token = reply(bytes, echo)
      p.next = now + 450
      p.deadline = now + 350
      this.count(id, 'probeSent')
      send(bytes)
    }
    return p.until > now && p.heard > now
  }
  send(id: string, path: object, packet: Uint8Array, send: Send) {
    if (packet.length < 20 || packet.length > 1500) return this.count(id, 'length')
    const p = this.pair(id)
    if (p.sent === 0xffffffffffffffffn) return this.count(id, 'stale')
    const bytes = frame(business, packet.length),
      view = new DataView(bytes.buffer)
    bytes.set(p.stream, 4)
    view.setBigUint64(12, ++p.sent)
    let route = this.routes.get(path)
    if (!route) this.routes.set(path, (route = ++this.generation))
    view.setUint32(20, route)
    bytes.set(packet, gameHeader)
    const now = this.now()
    if (now >= p.nextRequest || p.requestPath !== path) {
      p.requestPath = path
      bytes[2] |= 128
      p.pending = { bytes: reply(bytes, receipt), until: now + 2000, route: path }
      p.nextRequest = now + 2000
    }
    send(bytes)
  }
  receive(id: string, path: object, packet: Uint8Array, send: Send, allowed = true) {
    const kind = packet[3],
      now = this.now()
    if (
      packet[0] !== 87 ||
      packet[1] !== 71 ||
      (packet[2] & 127) !== 1 ||
      kind < business ||
      kind > echo ||
      (kind === business
        ? packet.length < gameHeader + 20 || packet.length > gameHeader + 1500
        : packet.length !== gameHeader)
    )
      return this.count(id, 'invalid')
    if (kind === challenge || kind === echo) {
      const p = this.state(path)
      if (kind === challenge) {
        if (now < p.respond) return this.count(id, 'limited')
        p.respond = now + 150
        p.heard = now + 1300
        this.count(id, 'probeReceived')
        send(reply(packet, echo))
      } else if (p.token && now <= p.deadline && same(packet, p.token)) {
        p.token = undefined
        p.until = now + 1300
        this.count(id, 'probeAck')
      } else this.count(id, 'replay')
      return
    }
    if (!allowed) return this.count(id, 'unauthorized')
    const p = this.pair(id)
    if (kind === receipt) {
      if (!p.pending || p.pending.route !== path || now > p.pending.until || !same(p.pending.bytes, packet))
        return this.count(id, 'stale')
      p.pending = undefined
      this.count(id, 'ackReceived')
      return
    }
    const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
    const stream = view.getBigUint64(4),
      seq = view.getBigUint64(12)
    if (
      !seq ||
      !view.getUint32(20) ||
      (p.remote !== undefined && p.remote !== stream) ||
      seq + BigInt(windowSize) <= p.high
    )
      return this.count(id, 'stale')
    const slot = Number(seq % BigInt(windowSize))
    if (p.seen[slot] === seq) return this.count(id, 'duplicate')
    p.remote = stream
    p.seen[slot] = seq
    if (seq > p.high) p.high = seq
    this.count(id, 'verified')
    this.deliver(id, packet.subarray(gameHeader))
    this.count(id, 'delivered')
    if (packet[2] & 128 && (now >= p.nextReceipt || p.receiptPath !== path)) {
      p.receiptPath = path
      p.nextReceipt = now + 500
      this.count(id, 'ackSent')
      send(reply(packet, receipt))
    }
  }
}
