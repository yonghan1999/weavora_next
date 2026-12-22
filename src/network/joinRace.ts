import type { IPFamily } from '../contract'

// The signed chain belongs to one live mailbox. Attempts, relay permission
// and the overall deadline belong to the join, not to its WebSocket.
export class JoinRace {
  private attempts = 0
  private round = 0
  private rebuilt = false
  private requested = false
  constructor(
    private readonly until: number,
    private readonly now = Date.now,
  ) {}
  get count() {
    return this.attempts
  }
  get canAdvance() {
    return this.round < 3 && this.attempts < 5 && this.now() < this.until
  }
  next(round: number) {
    if (!this.canAdvance || round !== this.round + 1) return false
    this.round = round
    this.attempts++
    return true
  }
  relay() {
    if (this.round !== 2 || this.requested || !this.canAdvance) return false
    this.requested = true
    return true
  }
  restart() {
    if (!this.round) return this.now() < this.until
    if (this.rebuilt || this.requested || !this.canAdvance) return false
    this.rebuilt = true
    this.round = 0
    return true
  }
}

// One dual-stack endpoint alone cannot establish a shared IPv6 pair.
// If both already offer IPv4, start the second direct check on the IPv4
// schedule. Keep the original sockets and the late candidate path alive.
export function firstCheckTiming(local: IPFamily[], remote: IPFamily[]) {
  const local6 = local.includes('IPv6')
  const remote6 = remote.includes('IPv6')
  const common4 = local.includes('IPv4') && remote.includes('IPv4')
  // With a one-sided fallback, a live pair can still be negotiating DTLS
  // when the browser rejects the extra family. Allow one extra second
  // for a DTLS retransmission only after seeing verified ICE progress.
  if (common4 && local6 !== remote6) return { delay: 280, extraGrace: 1000 }
  return { delay: local6 || remote6 ? 500 : 280, extraGrace: 0 }
}

// Only change the delay of an eligible, fully answered second round. Even
// the lab-only upper bound can't create a TURN offer in the first two rounds.
export function secondDelay(eligible: boolean, experiment?: 'early' | 200 | 350 | 500) {
  if (!eligible) return 5000
  switch (experiment) {
    case 'early':
      return 0
    case 200:
    case 350:
      return experiment
    default:
      return 500
  }
}

const retrySeconds = [2, 5, 10, 20, 40, 60, 90, 100]
export class ProbeBudget {
  private recent: number[] = []
  private misses = new Map<string, number>()
  private last = new Map<string, number>()
  constructor(private readonly random = Math.random) {}
  delay(id: string) {
    const misses = this.misses.get(id) ?? 0
    return Math.round(retrySeconds[misses] * 1000 * (0.8 + this.random() * 0.4))
  }
  failed(id: string) {
    this.misses.set(id, Math.min(retrySeconds.length - 1, (this.misses.get(id) ?? 0) + 1))
  }
  cooldown(id: string, now: number) {
    const last = this.last.get(id)
    return last === undefined ? 0 : Math.max(0, 1500 - Math.max(0, now - last))
  }
  take(id: string, now: number, active: number) {
    this.recent = this.recent.filter((t) => now - t < 60_000)
    if (active >= 2 || this.recent.length >= 12 || this.cooldown(id, now)) return false
    this.recent.push(now)
    this.last.set(id, now)
    return true
  }
  reset(id: string) {
    this.misses.delete(id)
  }
  forget(id: string) {
    this.reset(id)
    this.last.delete(id)
  }
}
