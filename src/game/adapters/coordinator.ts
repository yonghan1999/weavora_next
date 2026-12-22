import type { RoomEngine } from '../../contract'
import type { GameAdapter, PeerAdapter } from './adapter'
import { gameAdapters } from './registry'

type ActiveGame = {
  until: number
  peers: Map<string, { ip: string; handler: PeerAdapter }>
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
    if (game) game.until = Math.max(game.until, until)
    else this.active.set(adapter, { until, peers: new Map() })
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

  received(id: string, ip: string, packet: Uint8Array) {
    for (const [adapter, game] of this.active) {
      const peer = game.peers.get(id)
      if (peer?.ip === ip && peer.handler.received)
        this.guard(adapter, () => peer.handler.received?.(packet, this.now()))
    }
  }

  private tick(localActivity?: GameAdapter) {
    const now = this.now()
    const { phase, me, members } = this.room.state
    if (me !== this.me || phase === 'closed') return this.close()
    const enabled =
      phase === 'connected' &&
      members.some((m) => m.id === me && m.game && m.ip === this.ip && m.status === 'connected')
    const peers = enabled
      ? members.filter((m) => m.id !== me && m.game && m.status === 'connected' && m.ip)
      : []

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
        for (const { id, ip } of peers) {
          if (game.peers.has(id)) continue
          const handler = adapter.connect(this.ip, { id, ip }, now)
          if (handler) game.peers.set(id, { ip, handler })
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
