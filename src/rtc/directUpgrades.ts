import { PathSwitch } from '../network/pathSwitch'
import { nonce } from './rtcIdentity'
import type { Link } from './rtcLink'

type Proposal = { prior: Link; next: Link; epoch: number }
type Switching = Proposal & {
  transaction: PathSwitch
  timer: number
  draining: boolean
}

type SwitchHooks = {
  live(): boolean
  blocked(): boolean
  sample(): { game: boolean; ready: boolean; ping?: number }
  record(event: 'path.commit' | 'path.drain' | 'path.abort' | 'path.rollback' | 'game.ready'): void
  move(): void
}

// One signed TURN-to-direct upgrade per peer. The game may move before
// the file picker and screen share. Only the latter retire the old link.
export class DirectUpgrades {
  private readonly pending = new Map<string, Proposal>()
  private readonly active = new Map<string, Switching>()
  private readonly retiring = new WeakMap<Link, Link>()

  constructor(private readonly dispose: (link: Link) => void) {}

  get size() {
    return this.pending.size
  }
  has(id: string) {
    return this.pending.has(id)
  }
  get(id: string) {
    return this.pending.get(id)?.next
  }
  *values() {
    for (const { next } of this.pending.values()) yield next
  }
  get switches(): ReadonlyMap<string, Readonly<Switching>> {
    return this.active
  }

  propose(prior: Link, next: Link, epoch: number) {
    if (this.pending.has(prior.peer) || next.peer !== prior.peer || next === prior) return false
    next.mesh = true
    next.key = prior.key
    next.probeFor = prior.call
    this.pending.set(prior.peer, { prior, next, epoch })
    return true
  }

  begin(prior: Link, next: Link, epoch: number, coordinator: boolean, hooks: SwitchHooks) {
    const id = next.peer
    const proposal = this.pending.get(id)
    if (
      !proposal ||
      proposal.next !== next ||
      proposal.prior !== prior ||
      proposal.epoch !== epoch ||
      this.active.has(id) ||
      next.probeFor !== prior.call
    )
      return this.dispose(next)
    next.clearTimeout()
    const transaction = new PathSwitch({
      call: next.call,
      prior: prior.call,
      coordinator,
      nonce,
      send: (packet, both) => {
        if (this.get(id) !== next) return
        next.send(packet)
        if (both) prior.send(packet)
      },
      activate: () => hooks.record('path.commit'),
      stop: (reason) => {
        const active = this.active.get(id)
        if (active?.next !== next) return
        hooks.record(reason === 'drain' ? 'path.drain' : reason === 'abort' ? 'path.abort' : 'path.rollback')
        if (reason === 'drain') active.draining = true
        else this.dispose(next)
      },
    })
    let gameReady = false
    const check = () => {
      const active = this.active.get(id)
      if (active?.next !== next) return
      if (!hooks.live() || next.closed || next.control.readyState !== 'open') return this.dispose(next)
      if (active.draining) {
        if (!hooks.blocked()) hooks.move()
        return
      }
      const { game, ready, ping } = hooks.sample()
      if (ready && !gameReady) hooks.record('game.ready')
      gameReady = ready
      transaction.tick(game, !game || ready, ping)
    }
    this.active.set(id, {
      ...proposal,
      transaction,
      timer: window.setInterval(check, 120),
      draining: false,
    })
    check()
  }

  // A committed candidate can rescue a failed prior link before drain.
  // A late timer or an old failure must never consume a different pair.
  commit(prior: Link, next: Link, epoch: number) {
    const active = this.active.get(next.peer)
    if (
      !active ||
      active.epoch !== epoch ||
      active.prior !== prior ||
      active.next !== next ||
      !(active.draining || active.transaction.committed) ||
      next.closed ||
      next.probeFor !== prior.call
    )
      return false
    return this.cancel(next)
  }

  cancel(next: Link) {
    if (this.get(next.peer) !== next) return false
    clearInterval(this.active.get(next.peer)?.timer)
    this.active.delete(next.peer)
    return this.pending.delete(next.peer)
  }

  retire(prior: Link, next: Link) {
    this.retiring.set(next, prior)
    prior.retire(() => this.release(next))
  }

  moved(next: Link, packet: Record<string, unknown>) {
    const prior = this.retiring.get(next)
    if (!prior || packet.call !== next.call || packet.prior !== prior.call) return
    // The first notice can arrive before the peer binds the new link.
    if (!packet.ack) next.send({ type: 'pathMoved', call: next.call, prior: prior.call, ack: true })
    this.release(next)
  }

  release(next: Link) {
    const prior = this.retiring.get(next)
    if (!prior) return
    this.retiring.delete(next)
    this.dispose(prior)
  }
}
