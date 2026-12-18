import type { Link } from './rtcLink'
// The diagnostic boundary accepts numbers and closed vocabularies, never a
// browser event, session description, signaling message or exception object.
export const events = [
  'room.create',
  'room.join',
  'room.failed',
  'room.epoch',
  'network.change',
  'loop.late',
  'signal.connect',
  'signal.ready',
  'signal.retry',
  'signal.rejected',
  'signal.closed',
  'signal.invalid',
  'signal.sent',
  'signal.stale',
  'signal.timeout',
  'signal.restart',
  'turn.eligible',
  'turn.unavailable',
  'turn.request',
  'turn.timeout',
  'turn.empty',
  'turn.endpoint',
  'turn.filtered',
  'turn.authorized',
  'turn.allocated',
  'turn.failed',
  'turn.selected',
  'turn.traffic',
  'turn.quota',
  'turn.denied',
  'turn.unknown',
  'turn.release',
  'path.created',
  'path.warm',
  'path.offer',
  'path.answer',
  'path.winner',
  'path.release',
  'path.failed',
  'path.selected',
  'path.probe',
  'path.ready',
  'path.commit',
  'path.ack',
  'path.abort',
  'path.drain',
  'path.rollback',
  'helper.ready',
  'helper.ended',
  'description.verified',
  'description.signed',
  'description.applied',
  'description.rejected',
  'description.local',
  'description.remote',
  'ice.sent',
  'ice.verified',
  'ice.invalid',
  'ice.applied',
  'ice.rejected',
  'ice.checking',
  'ice.connected',
  'ice.disconnected',
  'ice.failed',
  'dtls.connected',
  'dtls.failed',
  'sctp.connected',
  'channel.control',
  'channel.game',
  'channel.file',
  'channel.screen',
  'admission.hello',
  'admission.denied',
  'admission.welcome',
  'member.active',
  'clock.sample',
  'member.removed',
  'game.ready',
  'game.first',
  'voice.level',
  'voice.failed',
  'budget.level',
] as const
export type TraceEvent = (typeof events)[number]
const counters = [
  'submit',
  'length',
  'denied',
  'unavailable',
  'queuedDrop',
  'sendFailed',
  'sent',
  'received',
  'invalid',
  'limited',
  'encryptFailed',
  'cancelled',
  'duplicate',
  'stale',
  'verified',
  'delivered',
  'ack',
  'probe',
  'probeAck',
  'probeSent',
  'probeReceived',
  'ackSent',
  'ackReceived',
  'expired',
  'replay',
  'unauthorized',
  'bridgeSent',
  'bridgeRejected',
  'injectOK',
  'injectRejected',
  'bridgeRead',
  'bridgeDropped',
  'helperSent',
  'helperReceived',
  'directSent',
  'directReceived',
  'turnSent',
  'turnReceived',
] as const
export type GameCounter = (typeof counters)[number]
const metrics = [
  'ms',
  'peer',
  'path',
  'gen',
  'attempt',
  'round',
  'count',
  'v4',
  'v6',
  'host',
  'srflx',
  'prflx',
  'relay',
  'aux',
  'turn',
  'rttMs',
  'jitterMs',
  'lossPermille',
  'txBytes',
  'rxBytes',
  'level',
  'concealed',
  'late',
  'gaps',
  'bufferMs',
  'gameQueue',
  'fileQueue',
  'fileInFlight',
  'fileAckMs',
  'videoFrames',
  'freezes',
  'activeMs',
  'idleMs',
  'udp',
  'tcp',
  'tls',
  'offerer',
  'coordinator',
  'epoch',
  'uncertaintyMs',
  'offsetPlusMs',
  'offsetMinusMs',
] as const
type Metric = (typeof metrics)[number]
type Values = Partial<Record<Metric, number>>
type Entry = Values & { event: TraceEvent }
type Path = { peer: string; round?: number; turn: boolean }
const integer = (n: number) => Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(n)))
function numbers<T extends string>(input: Partial<Record<T, number>>, keys: readonly T[]) {
  const result: Partial<Record<T, number>> = {}
  for (const key of keys) {
    const value = input[key]
    if (typeof value === 'number' && Number.isFinite(value)) result[key] = integer(value)
  }
  return result
}
const bytesLimit = 256 * 1024
const maxPeers = 64

export class ConnectionTrace {
  private start = performance.now()
  private paths = new WeakMap<Path, number>()
  private peers = new Map<string, number>()
  private sequence = 0
  private pathNumber = 0
  private entries: Entry[] = []
  private samples: Values[] = []
  private correlations = new Map<number, string>()
  private game = new Map<number, Partial<Record<GameCounter, number>>>()
  private stopped = false
  private side: 'host' | 'guest' = 'guest'
  private gen = 0
  private epoch = 0
  private dropped = 0
  private now() {
    return integer(performance.now() - this.start)
  }
  begin(host: boolean) {
    this.side = host ? 'host' : 'guest'
    this.record(host ? 'room.create' : 'room.join')
  }
  private index(id: string) {
    if (!id || this.stopped) return 0
    const known = this.peers.get(id)
    if (known) return known
    if (this.peers.size >= maxPeers) this.peers.delete(this.peers.keys().next().value!)
    this.peers.set(id, ++this.sequence)
    return this.sequence
  }
  private number(link: Path) {
    let path = this.paths.get(link)
    if (!path) this.paths.set(link, (path = ++this.pathNumber))
    return path
  }
  // A call is random per negotiation and covered by the signed offer. Never
  // hash the stable signing key or the invitation, even for troubleshooting.
  async correlate(link: Path, call: string) {
    if (this.stopped || !/^[\w-]{22}$/.test(call)) return
    const path = this.number(link)
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode('weavora/diagnostic/1/' + call),
    )
    if (this.stopped) return
    this.correlations.set(
      path,
      Array.from(new Uint8Array(digest, 0, 12), (v) => v.toString(16).padStart(2, '0')).join(''),
    )
    if (this.correlations.size > 128) this.correlations.delete(this.correlations.keys().next().value!)
  }
  record(event: TraceEvent, link?: Path, values: Values = {}) {
    if (this.stopped || !events.includes(event)) return
    if (event === 'signal.connect') this.gen++
    if (event === 'room.epoch') this.epoch++
    const row = numbers(values, metrics)
    if (link) {
      row.path = this.number(link)
      if (link.peer) row.peer = this.index(link.peer)
      if (link.round) row.round = link.round
      if (link.turn) row.turn = 1
    }
    this.entries.push({ ...row, ms: this.now(), event, gen: this.gen, epoch: this.epoch })
    if (this.entries.length > 512) {
      this.entries.shift()
      this.dropped++
    }
  }
  member(event: TraceEvent, id: string, values: Values = {}) {
    this.record(event, undefined, { ...values, peer: this.index(id) })
  }
  // Relative clocks only. The midpoint is an estimate within half the RTT,
  // not a one-way delay measurement. One response per authenticated path.
  private syncs = new WeakMap<Link, { start: number; answered: boolean }>()
  sync(link: Link) {
    if (this.stopped || this.syncs.has(link)) return
    const start = this.now()
    this.syncs.set(link, { start, answered: false })
    link.send({ type: 'tracePing', start })
  }
  clock(link: Link, packet: Record<string, unknown>) {
    const sync = this.syncs.get(link)
    if (
      !sync ||
      this.stopped ||
      typeof packet.start !== 'number' ||
      !Number.isSafeInteger(packet.start) ||
      packet.start < 0 ||
      packet.start >= 86400000
    )
      return
    const now = this.now()
    if (packet.type === 'tracePing' && !sync.answered) {
      sync.answered = true
      link.send({ type: 'tracePong', start: packet.start, remote: now })
    } else if (
      packet.type === 'tracePong' &&
      packet.start === sync.start &&
      sync.start >= 0 &&
      typeof packet.remote === 'number' &&
      Number.isSafeInteger(packet.remote) &&
      packet.remote >= 0 &&
      packet.remote < 86400000
    ) {
      const rttMs = now - sync.start,
        offset = packet.remote - (now + sync.start) / 2
      sync.start = -1
      if (rttMs >= 0 && rttMs < 5000)
        this.record('clock.sample', link, {
          rttMs,
          uncertaintyMs: Math.ceil(rttMs / 2) + 1,
          offsetPlusMs: offset,
          offsetMinusMs: -offset,
        })
    }
  }
  observe(link: Link) {
    const pc = link.pc
    const live = () => !this.stopped && !link.closed && link.pc === pc
    pc.addEventListener('iceconnectionstatechange', () => {
      if (!live()) return
      switch (pc.iceConnectionState) {
        case 'checking':
          this.record('ice.checking', link)
          break
        case 'connected':
          this.record('ice.connected', link)
          break
        case 'disconnected':
          this.record('ice.disconnected', link)
          break
        case 'failed':
          this.record('ice.failed', link)
          break
      }
    })
    pc.addEventListener('connectionstatechange', () => {
      if (!live()) return
      const dtls = pc.sctp?.transport.state
      if (dtls === 'connected' || dtls === 'failed')
        this.record(dtls === 'connected' ? 'dtls.connected' : 'dtls.failed', link)
    })
    if (link.turn)
      pc.addEventListener('icecandidateerror', (e) => {
        if (!live()) return
        const code = (e as RTCPeerConnectionIceErrorEvent).errorCode
        this.record(
          code === 486
            ? 'turn.quota'
            : code === 403
              ? 'turn.denied'
              : code === 701
                ? 'turn.timeout'
                : 'turn.unknown',
          link,
        )
      })
    for (const [channel, event] of [
      [link.game, 'channel.game'],
      [link.file, 'channel.file'],
      [link.screen, 'channel.screen'],
    ] as const)
      channel.addEventListener(
        'open',
        () => {
          if (live()) this.record(event, link)
        },
        { once: true },
      )
  }
  candidates(link: Path, local: boolean, sdp: string, aux = false) {
    const count = { v4: 0, v6: 0, host: 0, srflx: 0, prflx: 0, relay: 0, aux: Number(aux) }
    for (const line of sdp.split(/\r?\n/)) {
      if (!line.startsWith('a=candidate:')) continue
      const fields = line.split(/\s+/)
      const type = fields[7]
      if (type !== 'host' && type !== 'srflx' && type !== 'prflx' && type !== 'relay') continue
      count[type]++
      if (fields[4]?.includes(':')) count.v6++
      else if (/^\d+\.\d+\.\d+\.\d+$/.test(fields[4])) count.v4++
    }
    this.record(local ? 'description.local' : 'description.remote', link, count)
    if (local && count.relay) this.record('turn.allocated', link, { count: count.relay })
  }
  sample(link: Path, values: Values) {
    if (this.stopped) return
    this.samples.push({
      ...numbers(values, metrics),
      ms: this.now(),
      peer: this.index(link.peer),
      path: this.number(link),
    })
    if (this.samples.length > 60) this.samples.shift()
  }
  count(id: string, event: GameCounter, n = 1) {
    if (this.stopped || !counters.includes(event) || !Number.isSafeInteger(n) || n <= 0) return
    const peer = this.index(id)
    let row = this.game.get(peer)
    if (!row) {
      if (this.game.size >= maxPeers) this.game.delete(this.game.keys().next().value!)
      this.game.set(peer, (row = {}))
    }
    row[event] = integer((row[event] ?? 0) + n)
  }
  report() {
    // Reconstruct on export. No object from a remote party is serialized.
    const rows = this.entries
      .filter((row) => events.includes(row.event))
      .map((row) => ({ event: row.event, ...numbers(row, metrics) }))
    const samples = this.samples.map((row) => numbers(row, metrics))
    const game = [...this.game].map(([peer, value]) => ({ peer, ...numbers(value, counters) }))
    const paths = [...this.correlations]
      .filter(([, trace]) => /^[a-f0-9]{24}$/.test(trace))
      .map(([path, trace]) => ({ path, trace }))
    // ASCII fields only, so measured characters are also exact UTF-8 bytes.
    for (;;) {
      const body = {
        v: 1,
        side: this.side,
        iceRole: 'unknown',
        dropped: this.dropped + this.entries.length - rows.length,
        paths,
        events: rows,
        samples,
        game,
      }
      const readable = JSON.stringify(body, null, 2)
      if (readable.length <= bytesLimit) return readable
      const result = JSON.stringify(body)
      if (result.length <= bytesLimit) return result
      if (!rows.length) return '{}'
      rows.splice(0, Math.max(1, Math.ceil(rows.length / 8)))
    }
  }
  close() {
    this.stopped = true
    this.paths = new WeakMap()
    this.peers.clear()
    this.entries.length = this.samples.length = 0
    this.correlations.clear()
    this.game.clear()
  }
}
