import type { Member, RoomEngine } from '../../contract'
import { gameRouteKey } from '../gameRoute'
import type { Discovery, GameAdapter, PeerAdapter } from './adapter'
import { gameAdapters } from './registry'

export type { Discovery } from './adapter'

type ActivePeer = { ip: string; route: string; handler: PeerAdapter }
type ActiveGame = {
  until: number
  peers: Map<string, ActivePeer>
}

const spacing = 250 // Shared budget for extra packets, never for ordinary game traffic.
const packetActivity = 15_000

// Owned by one ready GameLink. Only evidence from this PC activates a game.
// A native heartbeat also drives progress when WebView throttles timers.
export class GameCoordinator {
  private readonly me: string
  private readonly active = new Map<GameAdapter, ActiveGame>()
  private readonly failed = new Set<GameAdapter>()
  private readonly incompatibleUntil = new Map<GameAdapter, number>()
  private timer?: ReturnType<typeof setInterval>
  private nextSend = 0
  private lastTick?: number
  private closed = false

  constructor(
    private room: Pick<RoomEngine, 'state' | 'game'>,
    private ip: string,
    private adapters = gameAdapters,
    private now = () => performance.now(),
  ) {
    this.me = room.state.me
  }

  private stop(adapter: GameAdapter) {
    const game = this.active.get(adapter)
    this.active.delete(adapter)
    if (!this.active.size && this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
      this.lastTick = undefined
    }
    game?.peers.forEach(({ handler }) => this.release(handler))
  }

  private release(handler: PeerAdapter) {
    try {
      handler.close?.()
    } catch {
      // Other peers and the game link must still be released.
    }
  }

  private guard(adapter: GameAdapter, run: () => void) {
    if (this.failed.has(adapter)) return
    try {
      run()
    } catch {
      // Disable a faulty adapter for this link, never interrupt normal delivery.
      this.failed.add(adapter)
      this.stop(adapter)
    }
  }

  private activate(adapter: GameAdapter, until: number) {
    const game = this.active.get(adapter)
    if (game && this.now() < game.until) game.until = Math.max(game.until, until)
    else {
      // A tray timer might not have run the expiry tick before the next
      // activity hint. Never revive stale observations from that game.
      if (game) this.stop(adapter)
      this.active.set(adapter, { until, peers: new Map() })
    }
    this.timer ??= setInterval(() => this.tick(), spacing)
  }

  activity(id: string, enabled: boolean) {
    if (this.closed) return
    const adapter = this.adapters.find((a) => a.id === id)
    if (!adapter || this.failed.has(adapter)) return
    if (!enabled) {
      this.incompatibleUntil.delete(adapter)
      return this.stop(adapter)
    }
    if (this.now() < (this.incompatibleUntil.get(adapter) ?? 0)) return
    this.activate(adapter, Infinity)
    this.tick()
  }

  outgoing(packet: Uint8Array) {
    if (this.closed) return
    for (const adapter of this.adapters) {
      this.guard(adapter, () => {
        const signal = adapter.identifyLocal?.(packet)
        if (!signal) return
        // A game-specific version observed locally overrides a weaker
        // endpoint hint. Expire it even if a quick restart skipped 'off'.
        if (signal === 'incompatible') {
          this.incompatibleUntil.set(adapter, this.now() + packetActivity)
          return this.stop(adapter)
        }
        this.incompatibleUntil.delete(adapter)
        this.activate(adapter, this.now() + packetActivity)
        this.tick(adapter)
      })
    }
  }

  private eligiblePeers() {
    const { phase, me, members } = this.room.state
    if (
      this.closed ||
      me !== this.me ||
      phase !== 'connected' ||
      !members.some((m) => m.id === me && m.game && m.ip === this.ip && m.status === 'connected')
    )
      return []
    return members.filter((m) => m.id !== me && m.game && m.status === 'connected' && m.ip)
  }

  // A local, read-only observation. Never assume that Windows delivered the
  // announcement to a game, or that a player saw or joined a lobby.
  discovery(peerId: string, gameId = 'war3'): Discovery {
    const member = this.eligiblePeers().find((m) => m.id === peerId)
    const adapter = this.adapters.find((a) => a.id === gameId)
    if (!member || !adapter || this.failed.has(adapter)) return 'idle'
    const now = this.now()
    if (now < (this.incompatibleUntil.get(adapter) ?? 0)) return 'incompatible'
    const game = this.active.get(adapter)
    const peer = game?.peers.get(peerId)
    if (!game || now >= game.until || !peer || peer.ip !== member.ip || peer.route !== gameRouteKey(member))
      return 'idle'
    let evidence: Discovery = 'idle'
    this.guard(adapter, () => {
      evidence = peer.handler.discovery?.(now) ?? 'idle'
    })
    return evidence
  }

  private refreshRoute(peer: ActivePeer, member: Member, now: number) {
    const current = gameRouteKey(member)
    if (peer.route !== current) {
      peer.route = current
      peer.handler.routeChanged?.(now)
    }
  }

  received(member: Member, packet: Uint8Array) {
    if (!member.game || member.status !== 'connected') return
    for (const [adapter, game] of this.active) {
      const peer = game.peers.get(member.id)
      if (peer?.ip !== member.ip || !peer.handler.received) continue
      this.guard(adapter, () => {
        const now = this.now()
        if (now >= game.until) return
        this.refreshRoute(peer, member, now)
        peer.handler.received?.(packet, now)
      })
    }
  }

  private tick(localActivity?: GameAdapter) {
    const now = this.now()
    const { phase, me } = this.room.state
    if (me !== this.me || phase === 'closed') return this.close()
    const peers = this.eligiblePeers()

    // Normally stagger queries. If timers stalled, use at most one second
    // of missed slots per wake-up, never a whole backlog after resuming.
    const elapsed = this.lastTick === undefined ? spacing : now - this.lastTick
    let budget = now < this.nextSend ? 0 : Math.min(4, Math.max(1, Math.floor(elapsed / spacing)))
    this.lastTick = now
    for (const [adapter, game] of [...this.active]) {
      if (now >= game.until) {
        this.stop(adapter)
        continue
      }
      this.guard(adapter, () => {
        for (const [id, peer] of game.peers) {
          if (!peers.some((m) => m.id === id && m.ip === peer.ip)) {
            game.peers.delete(id)
            this.release(peer.handler)
          }
        }
        for (const member of peers) {
          const { id, ip } = member
          const peer = game.peers.get(id)
          if (peer) this.refreshRoute(peer, member, now)
          else {
            const handler = adapter.connect(this.ip, { id, ip }, now)
            if (handler) game.peers.set(id, { ip, route: gameRouteKey(member), handler })
          }
        }
        if (adapter === localActivity) game.peers.forEach(({ handler }) => handler.localActivity?.(now))
        if (budget === 0) return
        for (const [id, peer] of [...game.peers]) {
          const packet = peer.handler.poll?.(now)
          if (!packet) continue
          this.nextSend = now + spacing
          game.peers.delete(id)
          game.peers.set(id, peer)
          this.active.delete(adapter)
          this.active.set(adapter, game)
          this.room.game(id, packet)
          if (--budget === 0) break
        }
      })
    }
  }

  close() {
    this.closed = true
    for (const adapter of this.active.keys()) this.stop(adapter)
  }
}
