import type { Flags, Member, Profile, RoomState } from './contract'
import type { Link } from './rtcLink'
import { RelayCrypto } from './relayCrypto'
import { RelayVoice } from './relayVoice'
import { Budget, Kind, readFrame, RelaySwitch, sendFrame } from './relaySwitch'
import { gameRate, parseReport, rankRoutes, type Report } from './relayPolicy'

const encode = new TextEncoder()
const decode = new TextDecoder('utf-8', { fatal: true })

interface Options {
  state(): RoomState
  room(): string
  user(): Profile & Flags
  key(id: string): string | undefined
  link(id: string): Link | undefined
  track: MediaStreamTrack
  audio(id: string, track: MediaStreamTrack | null): void
  game(id: string, data: Uint8Array): void
  control(id: string, packet: Record<string, unknown>): void
  edit(id: string, changes: Partial<Member>): void
  pairs(count: number): void
  error(text: string): void
}

type Session = {
  id: string
  via: string
  crypto: RelayCrypto
  last: number
  chain: Promise<void>
  queued: number
  inflight: number
  game: Budget
  sentAt?: number
  measured?: number
  departed?: () => void
  receiver?: ReturnType<RelayVoice['receiver']>
}

type Peer = {
  since: number
  active?: Session
  pending?: Session
  retry: Map<string, number>
  preferred?: string
  sampled?: { current?: Report; alternate?: Report }
  wins: number
}

// Only the smaller ID initiates, as with the mesh offer. Forwarding is
// independent of room ownership and uses only established direct links.
export class PeerRelay {
  private peers = new Map<string, Peer>()
  private reports = new Map<string, { time: number; report: Report }>()
  private router: RelaySwitch
  private voice: RelayVoice

  constructor(private o: Options) {
    this.router = new RelaySwitch(
      (id) => this.direct(id),
      (id) => !!this.member(id)?.game,
      o.pairs,
    )
    this.voice = new RelayVoice(
      o.track,
      (data) => {
        for (const { active } of this.peers.values()) if (active) this.datagram(active, 'voice', data)
      },
      o.error,
    )
  }

  private member(id: string) {
    return this.o.state().members.find((m) => m.id === id)
  }
  private direct(id: string) {
    const link = this.o.link(id)
    if (link?.active && !link.closed && this.member(id)?.status === 'connected') return link
  }
  private get connected() {
    return this.o.state().phase === 'connected'
  }

  // Only advertise direct neighbours. Reports are hints, never membership,
  // never authority to send. A recipient cannot recursively use another relay.
  report(from: string, data: unknown) {
    if (!this.connected || !this.direct(from)) return
    const report = parseReport(data)
    if (report) this.reports.set(from, { time: Date.now(), report })
  }

  sync() {
    const { members, me, host } = this.o.state()
    if (!this.connected || me === host) return
    for (const { id } of members) {
      if (id === me || id === host || !this.o.key(id) || this.direct(id) || this.peers.has(id)) continue
      this.peers.set(id, { since: Date.now(), retry: new Map(), wins: 0 })
    }
  }

  tick() {
    if (!this.connected) return
    this.router.tick()
    const { members, me } = this.o.state()
    if (members.length < 3) return
    const peers = members.filter((m) => this.direct(m.id)).map(({ id, ping, loss }) => ({ id, ping, loss }))
    const report: Report = { peers, pairs: this.router.load, rate: this.router.rate }
    for (const { id } of peers)
      this.direct(id)?.send({ type: 'routes', report: { ...report, rebalance: this.router.rebalance(id) } })
    this.sync()
    const now = Date.now()
    for (const [id, p] of this.peers) {
      if (p.pending && now - p.pending.last > 6000) this.end(p.pending)
      if (p.active) {
        const s = p.active
        if (now - s.last > 14_000) this.end(s)
        else {
          s.sentAt = performance.now()
          this.send(s, { type: 'ping', time: s.sentAt })
        }
      }
      if (me > id || p.pending || now - p.since < 5000) continue
      const choices = peers.flatMap((leg) => {
        const entry = this.reports.get(leg.id)
        if (!entry || now - entry.time > 10_000 || now < (p.retry.get(leg.id) ?? 0)) return []
        return [
          {
            id: leg.id,
            leg,
            report: entry.report,
            measured: p.active?.via === leg.id ? p.active.measured : undefined,
          },
        ]
      })
      const routes = rankRoutes(me, id, choices, p.active?.via)
      const via = routes[0]
      if (p.active) {
        // Require three consecutive measurements before moving a working pair.
        if (via === p.active.via) {
          p.wins = 0
          continue
        }
        const current = choices.find((c) => c.id === p.active?.via)?.report
        const alternate = choices.find((c) => c.id === via)?.report
        if ((current && current === p.sampled?.current) || (alternate && alternate === p.sampled?.alternate))
          continue
        p.sampled = { current, alternate }
        p.wins = via === p.preferred ? p.wins + 1 : 1
        p.preferred = via
        if (p.wins < 3) continue
        if (!via) {
          this.end(p.active)
          continue
        }
      }
      if (!via) continue
      const s = this.begin(id, via, p)
      this.ordered(s, async () => {
        const offer = await s.crypto.offer()
        this.write(s, Kind.offer, encode.encode(offer))
      })
    }
  }

  private begin(id: string, via: string, p: Peer) {
    // Bind both the room and this particular intermediary into the signature.
    const crypto = new RelayCrypto(this.o.room() + '/' + via, this.o.state().me, id, this.o.key(id)!)
    const s: Session = {
      id,
      via,
      crypto,
      last: Date.now(),
      chain: Promise.resolve(),
      queued: 0,
      inflight: 0,
      game: new Budget(32 * 1024),
    }
    p.pending = s
    p.wins = 0
    return s
  }

  private live(s: Session) {
    const p = this.peers.get(s.id)
    return this.connected && (p?.active === s || p?.pending === s)
  }

  private ordered(s: Session, job: () => Promise<void>) {
    if (s.queued >= 48) return false
    s.queued++
    s.chain = s.chain
      .then(async () => {
        if (this.live(s)) await job()
      })
      .catch(() => this.end(s))
      .finally(() => {
        s.queued--
      })
    return true
  }

  private write(s: Session, kind: number, data: Uint8Array) {
    if (!this.live(s)) return
    const via = this.direct(s.via)
    if (!via || !sendFrame(via, kind, s.id, data)) this.end(s)
  }

  private async sealed(s: Session, packet: object) {
    const data = await s.crypto.seal('control', encode.encode(JSON.stringify(packet)))
    this.write(s, Kind.control, data)
  }
  private send(s: Session, packet: object) {
    return this.ordered(s, () => this.sealed(s, packet))
  }

  broadcast(packet: { type: string }) {
    let sent = 0
    if (['chat', 'user', 'flags'].includes(packet.type))
      for (const { active } of this.peers.values()) if (active && this.send(active, packet)) sent++
    return sent
  }

  // Without a host, an already authenticated pair can retry its own direct
  // link over its encrypted relay. It cannot introduce a new member.
  exchange(id: string, text: string) {
    const s = this.peers.get(id)?.active
    return s && text.length < 39_000 && this.send(s, { type: 'peerMesh', text })
  }

  async depart() {
    // The intermediary can close its forwarding channel as soon as it
    // receives our direct bye. Wait briefly for the far end to release
    // each session before telling our direct neighbours that we left.
    const stops: Promise<void>[] = []
    for (const { active } of this.peers.values()) {
      if (active && this.send(active, { type: 'peerLeft' })) {
        stops.push(
          new Promise<void>((resolve) => {
            active.departed = resolve
          }),
        )
      }
    }
    if (!stops.length) return
    let timer: number | undefined
    const limit = new Promise<void>((resolve) => {
      timer = window.setTimeout(resolve, 250)
    })
    await Promise.race([Promise.all(stops), limit])
    clearTimeout(timer)
  }

  game(id: string, data: Uint8Array) {
    const s = this.peers.get(id)?.active
    if (!s) return
    // Shape the upload before it consumes the intermediary's downlink.
    const pairs = Math.max(1, this.reports.get(s.via)?.report.pairs ?? 1)
    if (s.game.take(data.length + 43, gameRate / (2 * pairs))) this.datagram(s, 'game', data)
  }
  private datagram(s: Session, kind: 'game' | 'voice', plain: Uint8Array) {
    if (s.inflight >= 64) return
    s.inflight++
    void s.crypto
      .seal(kind, plain)
      .then((data) => {
        if (!this.live(s) || (kind === 'voice' ? !this.o.track.enabled : !this.o.user().game)) return
        const via = this.direct(s.via)
        if (via) sendFrame(via, Kind[kind], s.id, data)
      })
      .catch(() => {})
      .finally(() => {
        s.inflight--
      })
  }

  // Limit inbound processing before parsing or invoking Web Crypto.
  bind(link: Link) {
    const controls = new Budget(60)
    const fastPackets = new Budget(500)
    const bytes = new Budget(256 * 1024)
    link.onRelay = (data, fast) => {
      if (!this.connected || this.direct(link.peer) !== link || !bytes.take(data.byteLength, 1024 * 1024))
        return
      if (fast ? !fastPackets.take(1, 2000) : !controls.take(1, 30)) return
      const frame = readFrame(data, fast)
      if (!frame) return
      const { id, kind, body, delivery } = frame
      if (id === link.peer || id === this.o.state().me || !this.o.key(id)) return
      if (!delivery) return this.router.forward(link.peer, id, kind, body)
      this.receive(link.peer, id, kind, body)
    }
  }

  private receive(via: string, id: string, kind: number, body: Uint8Array) {
    const p = this.peers.get(id)
    if (!p || this.direct(id)) return
    if (kind === Kind.offer) {
      if (id > this.o.state().me || p.pending || p.active?.via === via) return
      const s = this.begin(id, via, p)
      this.ordered(s, async () => {
        const answer = await s.crypto.answer(decode.decode(body))
        this.write(s, Kind.answer, encode.encode(answer))
      })
      return
    }
    const s = p.pending?.via === via ? p.pending : p.active?.via === via ? p.active : undefined
    if (!s) return
    if (kind === Kind.stop) {
      // A control packet sent before stop may still be decrypting.
      if (!this.ordered(s, async () => this.end(s, false))) this.end(s, false)
      return
    }
    if (kind === Kind.answer && p.pending === s && id > this.o.state().me) {
      this.ordered(s, async () => {
        await s.crypto.accept(decode.decode(body))
        await this.sealed(s, { type: 'ready', user: this.o.user() })
      })
    } else if (kind === Kind.control) {
      this.ordered(s, async () => {
        const data = await s.crypto.open('control', body)
        if (!this.live(s)) return
        const packet = JSON.parse(decode.decode(data))
        if (p.pending === s) {
          if (packet?.type !== 'ready' || !packet.user) return
          this.o.control(id, { type: 'user', user: packet.user })
          if (id < this.o.state().me) await this.sealed(s, { type: 'ready', user: this.o.user() })
          if (this.live(s)) this.activate(p, s)
          return
        }
        s.last = Date.now()
        if (packet.type === 'ping') this.send(s, { type: 'pong', time: packet.time })
        else if (packet.type === 'pong' && s.sentAt !== undefined && packet.time === s.sentAt) {
          s.measured = Math.round(performance.now() - s.sentAt)
          s.sentAt = undefined
          this.o.edit(id, { relayPing: s.measured })
        } else this.o.control(id, packet)
      })
    } else if (p.active === s && (kind === Kind.game || kind === Kind.voice)) {
      if (s.inflight >= 64) return
      s.inflight++
      void s.crypto
        .open(kind === Kind.game ? 'game' : 'voice', body)
        .then((data) => {
          if (p.active !== s || !this.live(s)) return
          if (kind === Kind.voice) s.receiver?.push(data)
          else if (this.o.user().game && this.member(id)?.game) this.o.game(id, data)
        })
        .catch(() => {})
        .finally(() => {
          s.inflight--
        })
    }
  }

  private activate(p: Peer, s: Session) {
    const old = p.active
    p.pending = undefined
    p.active = s
    // Retire the old route only after the initiator received the confirmation.
    // A stop sent by the responder could overtake ready on the new path.
    if (old) this.release(old, this.o.state().me < s.id)
    s.last = Date.now()
    this.o.edit(s.id, {
      status: 'connected',
      path: 'relay',
      via: s.via,
      relayPing: undefined,
      family: undefined,
      ping: undefined,
      loss: undefined,
    })
    this.send(s, { type: 'user', user: this.o.user() })
    try {
      s.receiver = this.voice.receiver()
      this.o.audio(s.id, s.receiver.track)
      this.voice.start()
    } catch {
      this.o.error('中转语音不可用，请更新 WebView2。聊天和游戏仍可使用。')
    }
  }

  private release(s: Session, notify: boolean) {
    s.departed?.()
    const via = this.direct(s.via)
    if (via && notify) sendFrame(via, Kind.stop, s.id)
    if (s.receiver) {
      this.o.audio(s.id, null)
      s.receiver.close()
    }
  }
  private end(s: Session, notify = true) {
    const p = this.peers.get(s.id)
    if (!p || (p.pending !== s && p.active !== s)) return
    p.retry.set(s.via, Date.now() + 9000)
    if (p.pending === s) p.pending = undefined
    else {
      p.active = undefined
      if (!this.direct(s.id))
        this.o.edit(s.id, {
          status: 'reconnecting',
          path: undefined,
          via: undefined,
          relayPing: undefined,
          ping: undefined,
        })
    }
    this.release(s, notify)
    if (![...this.peers.values()].some((p) => p.active)) this.voice.stop()
  }

  // Called on direct recovery, removal, loss of a neighbour, or suspension.
  drop(id?: string) {
    this.router.drop(id)
    if (id) this.reports.delete(id)
    else this.reports.clear()
    for (const [peer, p] of this.peers) {
      for (const s of [p.pending, p.active]) if (s && (!id || peer === id || s.via === id)) this.end(s)
      if (!id || peer === id) this.peers.delete(peer)
      else if (id) p.retry.delete(id)
    }
  }
  close() {
    this.drop()
    this.voice.close()
  }
}
