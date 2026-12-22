import { PathSwitch } from '../network/pathSwitch'
import type { GameCounter } from '../network/connectionTrace'
import { nonce } from '../rtc/rtcIdentity'
import type { Flags, Member, Profile, RoomState } from '../contract'
import type { Link } from '../rtc/rtcLink'
import { RelayCrypto } from './relayCrypto'
import { RelayVoice } from './relayVoice'
import { Budget, Kind, readFrame, RelaySwitch, sendFrame } from './relaySwitch'
import {
  DeliveryWindow,
  gameRate,
  parseReport,
  rankRoutes,
  reportLifetime,
  type Bridge,
  type Report,
} from './relayPolicy'
import { t } from '../i18n'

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
  game(id: string, data: Uint8Array, path: object, allowed: boolean): void
  validateGame(id: string, path: object): boolean
  epoch(): number
  count(id: string, event: GameCounter): void
  control(id: string, packet: Record<string, unknown>): void
  edit(id: string, changes: Partial<Member>): void
  pairs(count: number): void
  voiceFallback(id: string): void
  relayReady?(id: string): void
  relayEnded?(id: string): void
  error(text: string): void
}

type Session = {
  id: string
  path: string
  via: string
  viaSecond?: string
  instance: string
  key: string
  handover?: { transaction: PathSwitch; timer: number; prior: string }
  crypto: RelayCrypto
  last: number
  chain: Promise<void>
  queued: number
  inflight: number
  game: Budget
  delivery: DeliveryWindow
  sentAt?: number
  measured?: number
  departed?: () => void
  nativeVoice?: boolean
  receiver?: ReturnType<RelayVoice['receiver']>
}

type Peer = {
  since: number
  active?: Session
  pending?: Session
  retry: Map<string, number>
  avoid: Map<string, number>
  preferred?: string
  sampled?: { current?: Report; alternate?: Report }
  wins: number
  degraded?: boolean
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
      (helper, endpoint) => {
        const entry = this.reports.get(helper)
        return (
          !!entry &&
          Date.now() - entry.time <= reportLifetime &&
          entry.report.peers.some((p) => p.id === endpoint)
        )
      },
    )
    this.voice = new RelayVoice(
      o.track,
      (data) => {
        for (const { active } of this.peers.values())
          if (active && !active.nativeVoice) this.datagram(active, 'voice', data)
      },
      o.error,
      () => {
        for (const [id, p] of this.peers) if (p.active) this.voiceFallback(id)
      },
    )
  }

  private member(id: string) {
    return this.o.state().members.find((m) => m.id === id)
  }
  private physical(id: string) {
    const link = this.o.link(id)
    if (link?.active && !link.closed && this.member(id)?.status === 'connected') return link
  }
  private direct(id: string) {
    // A server-backed connection can stay up for room control and sharing,
    // but must never become one of the hops in a peer-assisted route.
    const link = this.physical(id)
    return link?.turn ? undefined : link
  }
  using(id: string) {
    return !!this.peers.get(id)?.active
  }
  negotiating(id: string) {
    return !!this.peers.get(id)?.pending
  }
  needsFallback(id: string) {
    return !!this.peers.get(id)?.degraded
  }
  private get connected() {
    return this.o.state().phase === 'connected'
  }

  // Only receive routing reports directly. Reports are hints, never membership
  // or permission to forward traffic on another player's behalf.
  report(from: string, data: unknown) {
    if (!this.connected || !this.direct(from)) return
    const report = parseReport(data)
    if (report) this.reports.set(from, { time: Date.now(), report })
  }

  sync() {
    const { members, me, host } = this.o.state()
    if (!this.connected) return
    for (const { id } of members) {
      if (id === me || !this.o.key(id) || this.direct(id) || this.peers.has(id)) continue
      // Admission, roster changes and host authority always stay on the
      // original authenticated channel. Only room traffic can bypass TURN.
      if ((me === host || id === host) && !this.physical(id)?.turn) continue
      this.peers.set(id, { since: Date.now(), retry: new Map(), avoid: new Map(), wins: 0 })
    }
  }

  private measurements(): Report['peers'] {
    const { members, screen, transfers } = this.o.state()
    // A busy uplink anywhere in this room leaves less room to help others.
    // Advertise a coarse pressure score, not file or viewing information.
    const bulk =
      (screen?.viewers.length ? 40 : 0) +
      (transfers?.some((f) => f.direction === 'send' && f.status === 'transferring') ? 55 : 0)
    return members.flatMap(({ id, ping, loss, jitter }) => {
      const link = this.direct(id)
      if (!link) return []
      const bitrate = link.outgoingBitrate
      const slow = bitrate && bitrate > 0 ? Math.max(0, 50 * (1 - bitrate / 1_500_000)) : 0
      const queue = Math.max(
        link.relayQueue ?? 0,
        link.game.bufferedAmount / (128 * 1024),
        link.file.bufferedAmount / (64 * 1024),
      )
      const pressure = Math.min(100, Math.round(bulk + slow + queue * 80))
      return [{ id, ping, loss, jitter, pressure }]
    })
  }

  private bridges(peers: Report['peers'], now: number): Bridge[] {
    const { me } = this.o.state()
    const direct = new Map(peers.map((p) => [p.id, p]))
    const result: Bridge[] = []
    for (const { id } of peers) {
      const entry = this.reports.get(id)
      if (!entry || now - entry.time > reportLifetime) continue
      const { peers: neighbours, pairs, rate } = entry.report
      // Only pass on a neighbour's direct measurements, never its bridges.
      // Omit healthy direct neighbours to keep reports small. A badly
      // delayed direct leg must not mask a much better two-helper option.
      const distant = neighbours.filter((n) => {
        if (n.id === me || n.id === id || !this.member(n.id)) return false
        const local = direct.get(n.id)
        return (
          !local ||
          (local.ping ?? 0) > 100 ||
          (local.loss ?? 0) >= 2 ||
          (local.jitter ?? 0) > 30 ||
          (local.pressure ?? 0) >= 80
        )
      })
      if (distant.length) result.push({ id, peers: distant, pairs, rate, age: Math.max(0, now - entry.time) })
    }
    return result
  }

  nativeVoice(id: string) {
    return !!this.peers.get(id)?.active?.nativeVoice
  }
  restoreVoice(id: string) {
    const s = this.peers.get(id)?.active
    if (!s?.nativeVoice) return
    s.nativeVoice = false
    this.startVoice(s)
  }
  voiceFallback(id: string) {
    const s = this.peers.get(id)?.active
    if (!s || !this.physical(id)?.turn || s.nativeVoice) return
    this.send(s, { type: 'nativeVoice' })
    this.switchVoice(s)
  }
  private switchVoice(s: Session) {
    if (s.nativeVoice || !this.physical(s.id)?.turn) return
    s.nativeVoice = true
    s.receiver?.close()
    s.receiver = undefined
    this.o.voiceFallback(s.id)
  }
  get forwardingBps() {
    return this.router.rate * 8
  }
  setBudget(allowNew: boolean, voiceBps: number) {
    this.router.allowNew = allowNew
    this.voice.setLimit(voiceBps)
  }
  tick() {
    if (!this.connected) return
    this.router.tick()
    const { members, me } = this.o.state()
    if (members.length < 3) return
    const now = Date.now()
    const peers = this.measurements()
    this.router.setPressure(peers)
    const report: Report = { peers, pairs: this.router.load, rate: this.router.rate }
    const bridges = this.bridges(peers, now)
    for (const { id } of peers) {
      const message: Report = {
        ...report,
        rebalance: this.router.rebalance(id),
        delegated: this.router.delegated(id),
      }
      if (bridges.length)
        message.bridges = bridges.map((bridge) => {
          const pair = this.reports.get(bridge.id)?.report.delegated
          return pair?.origin === id && bridge.peers.some((p) => p.id === pair.target)
            ? { ...bridge, rebalance: pair.target }
            : bridge
        })
      this.direct(id)?.send({ type: 'routes', report: message })
    }
    this.sync()
    for (const [id, p] of this.peers) {
      if (p.pending && !p.pending.handover && now - p.pending.last > 6000) this.end(p.pending)
      if (p.active) {
        const s = p.active
        if (now - s.last > 14_000) this.end(s)
        else this.ping(s)
      }
      if (me > id || p.pending || now - p.since < 5000) continue
      const choices = peers.flatMap((leg) => {
        const entry = this.reports.get(leg.id)
        if (!entry || now - entry.time > reportLifetime) return []
        return [
          {
            id: leg.id,
            leg,
            report: entry.report,
            age: now - entry.time,
            measured: p.active?.via === leg.id ? p.active.measured : undefined,
            measuredLoss: p.active?.delivery.loss,
          },
        ]
      })
      const routes = rankRoutes(me, id, choices, p.active?.path)
      const eligible = routes.filter((route) => {
        if (now < (p.retry.get(route) ?? 0)) return false
        const second = route.split('/')[1]
        return !second || (!!this.member(second) && !!this.o.key(second))
      })
      // A recently discarded path can still look perfect from the first
      // helper's perspective. Let it cool off, unless it is our only lifeline.
      const path =
        eligible.find((route) => route === p.active?.path || now >= (p.avoid.get(route) ?? 0)) ??
        (!p.active && !this.physical(id)?.turn ? eligible[0] : undefined)
      if (p.active) {
        // Require three consecutive fresh measurements before moving a
        // working pair. Keep even a weak route until a replacement is ready.
        if (path === p.active.path) {
          p.wins = 0
          p.degraded = false
          continue
        }
        const current = choices.find((c) => c.id === p.active?.via)?.report
        const alternate = choices.find((c) => c.id === path?.split('/')[0])?.report
        if ((current && current === p.sampled?.current) || (alternate && alternate === p.sampled?.alternate))
          continue
        p.sampled = { current, alternate }
        p.wins = path === p.preferred ? p.wins + 1 : 1
        p.preferred = path
        if (p.wins < 3) continue
        if (!routes.includes(p.active.path)) p.avoid.set(p.active.path, now + 60_000)
        p.degraded = !path
        if (!path && this.physical(id)?.turn) this.end(p.active)
      }
      if (!path) continue
      const s = this.begin(id, path, p)
      this.ordered(s, async () => {
        const offer = await s.crypto.offer()
        this.write(s, Kind.offer, encode.encode(offer))
      })
    }
  }

  private begin(id: string, path: string, p: Peer, instance = nonce()) {
    // Both signatures cover the room and the entire route in initiator order.
    const me = this.o.state().me
    const [via, viaSecond] = path.split('/')
    const canonical = viaSecond && id < me ? viaSecond + '/' + via : path
    const crypto = new RelayCrypto(this.o.room() + '/' + canonical + '/' + instance, me, id, this.o.key(id)!)
    const s: Session = {
      id,
      path,
      via,
      viaSecond,
      crypto,
      instance,
      key: this.o.key(id)!,
      last: Date.now(),
      chain: Promise.resolve(),
      queued: 0,
      inflight: 0,
      game: new Budget(32 * 1024),
      delivery: new DeliveryWindow(),
    }
    p.pending = s
    p.wins = 0
    return s
  }

  private live(s: Session) {
    const p = this.peers.get(s.id)
    return this.connected && this.o.key(s.id) === s.key && (p?.active === s || p?.pending === s)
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

  private transmit(s: Session, kind: number, data?: Uint8Array) {
    const via = this.direct(s.via)
    if (kind === Kind.offer || kind === Kind.answer || kind === Kind.stop) {
      const setup = new Uint8Array(22 + (data?.length ?? 0))
      setup.set(encode.encode(s.instance))
      if (data) setup.set(data, 22)
      data = setup
    }
    return via && sendFrame(via, kind, s.id, data, s.viaSecond ? { via: s.viaSecond } : undefined)
  }

  private write(s: Session, kind: number, data: Uint8Array) {
    if (!this.live(s)) return
    if (!this.transmit(s, kind, data)) this.end(s)
  }

  private async sealed(s: Session, packet: object) {
    const data = await s.crypto.seal('control', encode.encode(JSON.stringify(packet)))
    this.write(s, Kind.control, data)
  }
  private ping(s: Session) {
    const time = performance.now()
    // A regular tick can follow the initial probe almost immediately.
    if (s.sentAt !== undefined && time - s.sentAt < 1000) return
    if (this.send(s, { type: 'ping', time, counts: { ...s.delivery.sent } })) s.sentAt = time
  }
  private send(s: Session, packet: object) {
    return this.ordered(s, () => this.sealed(s, packet))
  }

  broadcast(packet: { type: string }) {
    let sent = 0
    if (['chat', 'image', 'recall', 'user', 'flags'].includes(packet.type))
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

  instance(id: string) {
    return this.peers.get(id)?.active?.instance
  }
  gamePath(id: string): object | undefined {
    const p = this.peers.get(id)
    return p?.pending?.handover?.transaction.committed ? p.pending : p?.active
  }
  private gameSession(id: string, path: object) {
    const p = this.peers.get(id)
    if (p?.active === path) return p.active
    if (p?.pending === path && p.pending.handover) return p.pending
  }
  game(id: string, data: Uint8Array, path: object) {
    const s = this.gameSession(id, path)
    if (!s) return this.o.count(id, 'unavailable')
    // Shape the upload before it consumes the intermediary's downlink.
    const report = this.reports.get(s.via)?.report
    const second = s.viaSecond && report?.bridges?.find((b) => b.id === s.viaSecond)
    const pairs = Math.max(1, report?.pairs ?? 1, second ? second.pairs : 1)
    if (s.game.take(data.length + (s.viaSecond ? 65 : 43), gameRate / (2 * pairs), 0, (32 * 1024) / pairs))
      this.datagram(s, 'game', data)
    else this.o.count(id, 'limited')
  }
  private datagram(s: Session, kind: 'game' | 'voice', plain: Uint8Array) {
    const count = (event: GameCounter) => {
      if (kind === 'game') this.o.count(s.id, event)
    }
    if (s.inflight >= 64) return count('limited')
    s.inflight++
    void s.crypto
      .seal(kind, plain)
      .then((data) => {
        if (
          !this.live(s) ||
          (kind === 'game' ? !this.gameSession(s.id, s) : this.peers.get(s.id)?.active !== s) ||
          (kind === 'voice'
            ? s.nativeVoice || !this.o.track.enabled
            : !this.o.user().game || !this.member(s.id)?.game)
        )
          return count('cancelled')
        if (!this.transmit(s, Kind[kind], data)) return count('sendFailed')
        s.delivery.sent[kind]++
        count('sent')
        count('helperSent')
      })
      .catch(() => count('encryptFailed'))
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
      if (
        !this.connected ||
        this.direct(link.peer) !== link ||
        !bytes.take(data.byteLength, 1024 * 1024, fast ? 40 * 1024 : 0)
      )
        return
      if (fast ? !fastPackets.take(1, 2000) : !controls.take(1, 30)) return
      const frame = readFrame(data, fast)
      if (!frame) return
      const { id, kind, body, delivery, extra } = frame
      const known = (peer: string) =>
        peer !== link.peer && peer !== this.o.state().me && !!this.member(peer) && !!this.o.key(peer)
      if (!known(id) || (extra && !known('via' in extra ? extra.via : extra.origin))) return
      if (!delivery) return this.router.forward(link.peer, id, kind, body, extra)
      const path = extra && 'via' in extra ? link.peer + '/' + extra.via : link.peer
      this.receive(path, id, kind, body)
    }
  }

  private receive(path: string, id: string, kind: number, body: Uint8Array) {
    const p = this.peers.get(id)
    if (!p || this.direct(id)) return
    let instance: string | undefined
    if (kind === Kind.offer || kind === Kind.answer || kind === Kind.stop) {
      instance = new TextDecoder().decode(body.subarray(0, 22))
      if (!/^[\w-]{22}$/.test(instance)) return
      body = body.subarray(22)
    }
    if (kind === Kind.offer) {
      if (id > this.o.state().me || p.pending || p.active?.path === path) return
      const s = this.begin(id, path, p, instance)
      this.ordered(s, async () => {
        const answer = await s.crypto.answer(decode.decode(body))
        this.write(s, Kind.answer, encode.encode(answer))
      })
      return
    }
    const s = p.pending?.path === path ? p.pending : p.active?.path === path ? p.active : undefined
    if (!s || (instance && instance !== s.instance)) return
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
        if (packet?.type === 'switch') {
          p.pending?.handover?.transaction.receive(packet, p.pending === s)
          return
        }
        if (p.pending === s) {
          if (s.handover || packet?.type !== 'ready' || !packet.user) return
          this.o.control(id, { type: 'user', user: packet.user })
          if (id < this.o.state().me) await this.sealed(s, { type: 'ready', user: this.o.user() })
          if (this.live(s)) {
            const prior = this.prior(p, id)
            if (prior) this.handover(p, s, prior)
            else this.activate(p, s)
          }
          return
        }
        s.last = Date.now()
        if (packet.type === 'nativeVoice') {
          this.switchVoice(s)
          return
        }
        if (packet.type === 'ping') {
          s.delivery.sample(packet.counts)
          this.send(s, { type: 'pong', time: packet.time, loss: s.delivery.inbound })
        } else if (packet.type === 'pong' && s.sentAt !== undefined && packet.time === s.sentAt) {
          s.measured = Math.round(performance.now() - s.sentAt)
          s.sentAt = undefined
          s.delivery.acknowledge(packet.loss)
          this.o.edit(id, { relayPing: s.measured, loss: s.delivery.loss })
        } else this.o.control(id, packet)
      })
    } else if ((kind === Kind.game && this.gameSession(id, s)) || (kind === Kind.voice && p.active === s)) {
      if (s.inflight >= 64) return
      s.inflight++
      void s.crypto
        .open(kind === Kind.game ? 'game' : 'voice', body)
        .then((data) => {
          if (!this.live(s) || (kind === Kind.voice ? p.active !== s : !this.gameSession(id, s))) return
          s.delivery.received[kind === Kind.voice ? 'voice' : 'game']++
          if (kind === Kind.voice) s.receiver?.push(data)
          else if (this.o.user().game && this.member(id)?.game)
            this.o.game(id, data, s, p.active === s || !!s.handover?.transaction.receiving)
        })
        .catch(() => {
          if (kind === Kind.game) this.o.count(id, 'invalid')
        })
        .finally(() => {
          s.inflight--
        })
    }
  }

  private prior(p: Peer, id: string) {
    const link = this.physical(id)
    return p.active?.instance ?? (link?.turn ? link.call : undefined)
  }
  private handover(p: Peer, s: Session, prior: string) {
    const epoch = this.o.epoch()
    const transaction = new PathSwitch({
      call: s.instance,
      prior,
      coordinator: this.o.state().me < s.id,
      nonce,
      send: (packet, both) => {
        this.send(s, packet)
        if (both && p.active?.instance === prior) this.send(p.active, packet)
      },
      activate: (rtt) => {
        s.measured = rtt
      },
      stop: (reason) => {
        if (p.pending !== s) return
        if (reason === 'drain' && this.live(s) && this.o.epoch() === epoch) this.activate(p, s)
        else this.end(s)
      },
    })
    const timer = window.setInterval(() => {
      if (!this.live(s) || epoch !== this.o.epoch() || !this.member(s.id) || this.prior(p, s.id) !== prior) {
        if (transaction.committed && this.live(s) && epoch === this.o.epoch() && !this.prior(p, s.id))
          this.activate(p, s)
        else this.end(s)
        return
      }
      const game = this.o.user().game && !!this.member(s.id)?.game
      transaction.tick(game, !game || this.o.validateGame(s.id, s))
    }, 120)
    s.handover = { transaction, timer, prior }
  }

  private activate(p: Peer, s: Session) {
    clearInterval(s.handover?.timer)
    s.handover = undefined
    const old = p.active
    p.pending = undefined
    p.active = s
    p.degraded = false
    // Retire the old route only after the initiator received the confirmation.
    // A stop sent by the responder could overtake ready on the new path.
    if (old) {
      // The sender numbers voice frames across all routes. Keep the same
      // playout clock, decoder and speaker track for this authenticated peer
      // so a healthy handover does not restart the audio device.
      s.nativeVoice = old.nativeVoice && !!this.physical(s.id)?.turn
      s.receiver = old.receiver
      old.receiver = undefined
      this.release(old, this.o.state().me < s.id)
    }
    s.last = Date.now()
    this.o.relayReady?.(s.id)
    this.o.edit(s.id, {
      status: 'connected',
      path: 'relay',
      via: s.via,
      viaSecond: s.viaSecond,
      jitter: undefined,
      relayPing: s.measured,
      family: undefined,
      ping: undefined,
      loss: undefined,
    })
    this.send(s, { type: 'user', user: this.o.user() })
    if (s.measured === undefined) this.ping(s)
    if (s.nativeVoice) this.send(s, { type: 'nativeVoice' })
    else this.startVoice(s)
  }
  private startVoice(s: Session) {
    try {
      if (!s.receiver) {
        s.receiver = this.voice.receiver()
        this.o.audio(s.id, s.receiver.track)
      }
      this.voice.start()
    } catch {
      this.voiceFallback(s.id)
      this.o.error(t('语音暂时不可用，请更新织界和系统组件。聊天和游戏仍可使用。'))
    }
  }

  private release(s: Session, notify: boolean) {
    clearInterval(s.handover?.timer)
    s.handover = undefined
    s.departed?.()
    if (notify) this.transmit(s, Kind.stop)
    if (s.receiver) {
      if (!this.physical(s.id)) this.o.audio(s.id, null)
      s.receiver.close()
    }
  }
  private end(s: Session, notify = true) {
    const p = this.peers.get(s.id)
    if (!p || (p.pending !== s && p.active !== s)) return
    p.retry.set(s.path, Date.now() + 9000)
    const active = p.active === s
    if (
      active &&
      p.pending?.handover?.transaction.committed &&
      p.pending.handover.prior === s.instance &&
      this.live(p.pending) &&
      this.member(s.id) &&
      !this.direct(s.id)
    ) {
      this.activate(p, p.pending)
      return
    }
    if (!active) p.pending = undefined
    else {
      p.active = undefined
      p.degraded = false
      if (!this.direct(s.id)) {
        const turn = this.physical(s.id)?.turn
        this.o.edit(s.id, {
          status: turn ? 'connected' : 'reconnecting',
          path: turn ? 'turn' : undefined,
          via: undefined,
          viaSecond: undefined,
          relayPing: undefined,
          loss: undefined,
          ping: undefined,
          jitter: undefined,
        })
      }
    }
    this.release(s, notify)
    if (active) this.o.relayEnded?.(s.id)
    if (![...this.peers.values()].some((p) => p.active)) this.voice.stop()
  }

  // Called on direct recovery, removal, loss of a neighbour, or suspension.
  drop(id?: string, removed = false) {
    this.router.drop(id, removed)
    if (id) this.reports.delete(id)
    else this.reports.clear()
    for (const [peer, p] of this.peers) {
      for (const s of [p.pending, p.active])
        if (s && (!id || peer === id || s.via === id || (removed && s.viaSecond === id))) this.end(s)
      if (!id || peer === id) this.peers.delete(peer)
      else
        for (const table of [p.retry, p.avoid])
          for (const path of table.keys()) if (path.split('/').includes(id)) table.delete(path)
    }
  }
  close() {
    this.drop()
    this.voice.close()
  }
}
