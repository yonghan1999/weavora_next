import type { Link } from './rtcLink'

// Negotiation and selection overlap. A mesh offer already owns its peer
// slot while awaiting an answer. An upgrade stays pending beside that slot.
export class PeerLinks {
  private readonly negotiating = new Set<Link>()
  private readonly selected = new Map<string, Link>()

  get pending(): ReadonlySet<Link> {
    return this.negotiating
  }
  get current(): ReadonlyMap<string, Link> {
    return this.selected
  }

  track(link: Link) {
    this.negotiating.add(link)
  }

  // Claim only an empty slot or promote its exact negotiating instance.
  // A competing admission must explicitly release the previous owner first.
  register(link: Link) {
    const current = this.selected.get(link.peer)
    if (!link.peer || link.closed || (current && current !== link)) return false
    this.selected.set(link.peer, link)
    return true
  }

  finishNegotiation(link: Link) {
    this.negotiating.delete(link)
  }

  release(link: Link) {
    this.finishNegotiation(link)
    if (this.selected.get(link.peer) !== link) return false
    return this.selected.delete(link.peer)
  }
}
