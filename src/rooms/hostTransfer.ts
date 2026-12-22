import type { Link } from '../rtc/rtcLink'
import { nonce } from '../rtc/rtcIdentity'

type Candidate = {
  link: Link
  route?: 'code' | 'lanCode'
}

// A planned exit has one authority, the current host. Do not elect a
// replacement on transport failure, which could split a room or undo a kick.
export class HostTransfer {
  private token = nonce()
  private paths = new Map<string, Set<string>>()
  private timer?: number
  private acknowledgements?: Set<string>
  private resolve!: () => void
  readonly finished = new Promise<void>((resolve) => {
    this.resolve = resolve
  })

  constructor(
    private candidates: () => Candidate[],
    private banned: Set<string>,
    private directory: boolean,
  ) {}

  start(immediate: boolean) {
    const players = this.candidates()
    if (immediate || players.length < 2) return this.commit(immediate)
    // Give newly admitted players time to finish their signed mesh exchange.
    this.timer = window.setTimeout(() => this.commit(false), 1200)
    for (const { link } of players) link.send({ type: 'survey', token: this.token })
  }

  receive(from: string, packet: Record<string, unknown>) {
    if (packet.token !== this.token) return
    if (this.acknowledgements) {
      if (packet.type === 'acceptedHost' && this.acknowledgements.delete(from) && !this.acknowledgements.size)
        this.finish()
      return
    }
    const paths = packet.paths
    if (packet.type !== 'directPeers' || !Array.isArray(paths) || paths.length > 11) return
    this.paths.set(from, new Set(paths.filter((p) => typeof p === 'string')))
    const players = this.candidates()
    if (
      players.every(({ link }) => this.paths.has(link.peer)) &&
      players.some(({ link }) => this.coverage(link.peer, players) === players.length - 1)
    )
      this.commit(false)
  }

  private coverage(id: string, players: Candidate[]) {
    // A one-sided report may describe a link still opening or already gone.
    return players.filter(
      ({ link }) =>
        link.peer !== id && this.paths.get(id)?.has(link.peer) && this.paths.get(link.peer)?.has(id),
    ).length
  }

  private commit(immediate: boolean) {
    clearTimeout(this.timer)
    if (this.acknowledgements) return
    const players = this.candidates()
    // Prefer a responsive player who reaches the most teammates directly.
    // Stable roster order breaks ties. Only an approved route may be reused.
    const score = (id: string) => (this.paths.has(id) ? this.coverage(id, players) : -1)
    const ranked = [...players].sort((a, b) => score(b.link.peer) - score(a.link.peer))
    this.acknowledgements = new Set()
    for (const next of ranked) {
      const host = next.link.peer
      const peers = players.filter((p) => p.route && p.route === next.route).map((p) => p.link.peer)
      const missing = this.coverage(host, players) < players.length - 1
      const salt = missing && next.route ? nonce() : undefined
      const packet = { type: 'handoff', host, token: this.token }
      // Only a synchronous refusal is safe to retry with another candidate.
      // Once enqueued, a missing acknowledgement cannot prove the handoff failed.
      if (
        !this.sendBans(next.link) ||
        !next.link.send({ ...packet, route: next.route, salt, peers, directory: this.directory })
      )
        continue
      this.acknowledgements.add(host)
      for (const { link } of players) {
        if (link === next.link) continue
        const reconnect = peers.includes(link.peer) ? { route: next.route, salt } : {}
        if (link.send({ ...packet, ...reconnect })) this.acknowledgements.add(link.peer)
      }
      break
    }
    if (immediate || !this.acknowledgements.size) return this.finish()
    this.timer = window.setTimeout(() => this.finish(), 700)
  }

  private sendBans(link: Link) {
    // Keep even a long-lived room below the control message size limit.
    const keys = Array.from(this.banned)
    for (let i = 0; i < keys.length; i += 256)
      if (!link.send({ type: 'hostBans', keys: keys.slice(i, i + 256) })) return false
    return true
  }

  private finish() {
    clearTimeout(this.timer)
    this.resolve()
  }
}
