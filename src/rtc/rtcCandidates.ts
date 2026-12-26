import { signIce, verifyIce, type Description, type Verified } from './rtcIdentity'
import type { InviteStatus } from '../contract'
import { candidateSummary, hasPublicCandidate, internetSDP } from '../network/stun'

type CandidatePath = {
  readonly pc: RTCPeerConnection
  readonly closed: boolean
  readonly call: string
  localCandidates: ReturnType<typeof candidateSummary>
  remoteCandidates: ReturnType<typeof candidateSummary>
  inviteStatus?: InviteStatus
}
type IceTarget = {
  readonly call: string
  readonly updates?: Pick<CandidateUpdates, 'receive'>
}

type Address = [index: number, line: string]
type Addition = { address: Address; state: 'queued' | 'adding' | 'retry' | 'applied' | 'rejected' }
type Stage = 'ice.sent' | 'ice.verified' | 'ice.invalid' | 'ice.applied' | 'ice.rejected'
type Families = { v4: number; v6: number }
const addressKey = ([index, line]: Address) => index + ':' + line
const limit = 12
const maxReports = 3
const maxPacket = 8192
function addresses(sdp: string) {
  const result = new Map<string, Address>()
  let index = -1
  for (const line of internetSDP(sdp).split('\r\n')) {
    if (line.startsWith('m=')) index++
    if (index >= 0 && line.startsWith('a=candidate:') && line.length <= 512) {
      const address: Address = [index, line]
      result.set(addressKey(address), address)
    }
  }
  return result
}
function supplemented(sdp: string, added: Address[]) {
  return candidateSummary([sdp, ...added.map(([, line]) => line)].join('\r\n'))
}
function validBatch(batch: unknown, sections: number): batch is Address[] {
  if (!Array.isArray(batch) || !batch.length || batch.length > limit) return false
  return batch.every((item) => {
    if (!Array.isArray(item) || item.length !== 2) return false
    const [index, line] = item
    return (
      Number.isInteger(index) &&
      index >= 0 &&
      index < sections &&
      typeof line === 'string' &&
      line.length <= 512 &&
      !/[^\x20-\x7e]/.test(line) &&
      hasPublicCandidate(line) &&
      internetSDP(line) === line
    )
  })
}

// Automatic direct invitations and mesh links can send signed late addresses
// via the rendezvous service or host. Keep batches small and cumulative, so
// two replies arriving in reverse order cannot lose or reapply a candidate.
export class CandidateUpdates {
  private readonly pc: RTCPeerConnection
  private readonly original: Set<string>
  private readonly remoteOriginal = new Set<string>()
  private readonly additions = new Map<string, Addition>()
  private remote?: Verified
  private send?: (packet: string) => Promise<void>
  private readonly pending = new Set<string>()
  private last = ''
  private reports = 0
  private published = 0
  private awaitingFamily = false
  private timer?: number
  private retryTimer?: number
  private closed = false

  constructor(
    private link: CandidatePath,
    private local: Description,
    private observe?: (stage: Stage, count: number, families?: Families) => void,
    private current?: () => boolean,
  ) {
    this.pc = link.pc
    this.original = new Set(addresses(local.sdp).keys())
  }
  private live() {
    return (
      !this.closed &&
      !this.link.closed &&
      (!this.current || this.current()) &&
      this.link.pc === this.pc &&
      (!this.link.call || this.link.call === this.local.call) &&
      this.pc.signalingState !== 'closed' &&
      this.pc.connectionState !== 'closed'
    )
  }
  private record(stage: Stage, batch?: Address[]) {
    try {
      if (!batch) return this.observe?.(stage, 1)
      const v6 = batch.filter(([, line]) => line.split(/\s+/)[4].includes(':')).length
      this.observe?.(stage, batch.length, { v4: batch.length - v6, v6 })
    } catch {
      // Diagnostics must never interrupt the original connection attempt.
    }
  }
  // Never accept a key from an update. Wait for both signed descriptions.
  verified(remote: Verified) {
    if (
      !this.live() ||
      this.remote ||
      remote.call !== this.local.call ||
      remote.probeFor !== this.local.probeFor
    )
      return
    this.remote = remote
    for (const key of addresses(remote.sdp).keys()) this.remoteOriginal.add(key)
    this.pc.addEventListener('signalingstatechange', this.apply)
    for (const packet of this.pending) void this.verify(remote, packet)
    this.schedule()
  }
  sent(send: (packet: string) => Promise<void>) {
    if (!this.live()) return
    this.send = send
    this.pc.addEventListener('icecandidate', this.schedule)
    this.pc.addEventListener('icegatheringstatechange', this.schedule)
    this.schedule()
  }
  private schedule = () => {
    if (!this.live() || !this.remote || !this.send || this.timer !== undefined) return
    if (this.reports >= maxReports || (this.reports === 2 && !this.awaitingFamily)) return
    this.timer = window.setTimeout(() => {
      this.timer = undefined
      void this.report().catch(() => {}) // A supplement can never cancel the original attempt.
    }, 40)
  }
  private async report() {
    if (!this.live() || !this.remote || !this.send || this.local.expires <= Date.now()) return
    if (this.local.probeFor && !this.local.icePending) return
    const sdp = this.pc.localDescription?.sdp
    if (!sdp) return
    const added = [...addresses(sdp).values()].filter((a) => !this.original.has(addressKey(a)))
    if (!added.length) return
    // Several STUN nodes can return different IPv4 ports before IPv6
    // responds, or vice versa. Send the second mapping promptly. Only
    // allow a third report to deliver the missing address family.
    const summary = candidateSummary(sdp)
    if (this.reports === 2 && summary.families.length < 2) return
    const awaitingFamily = this.pc.iceGatheringState === 'gathering' && summary.families.length < 2
    if (awaitingFamily) {
      added.splice(limit - 1)
    } else if (added.length > limit) {
      const advertised = supplemented(this.local.sdp, added.slice(0, limit))
      const missing = summary.families.find((family) => !advertised.families.includes(family))
      if (missing) {
        const late = added.find(([, line]) => hasPublicCandidate(line, false, missing))
        if (late) added[limit - 1] = late
      }
      added.splice(limit)
    }
    const payload = JSON.stringify(added)
    if (payload === this.last) return
    this.last = payload
    this.awaitingFamily = awaitingFamily
    const report = ++this.reports
    const packet = await signIce(this.local, this.remote.key, payload)
    if (!this.live() || packet.length > maxPacket || this.local.expires <= Date.now()) return
    await this.send(packet)
    if (!this.live()) return
    // A slow earlier send must not replace a newer cumulative summary.
    if (report > this.published) {
      this.published = report
      this.link.localCandidates = supplemented(this.local.sdp, added)
      this.link.inviteStatus = 'public'
    }
    this.record('ice.sent', added)
  }

  async receive(packet: string) {
    if (!this.live() || this.additions.size >= limit) return
    if (packet.length > maxPacket) return this.record('ice.invalid')
    // Bound both the pre-answer queue and concurrent signature checks.
    if (this.pending.has(packet) || this.pending.size >= maxReports) return
    this.pending.add(packet)
    if (this.remote) await this.verify(this.remote, packet)
  }
  private async verify(remote: Verified, packet: string) {
    let batch: unknown
    try {
      if (remote.probeFor && !remote.icePending) return this.record('ice.invalid')
      batch = JSON.parse(await verifyIce(remote, packet))
    } catch {
      if (this.live()) this.record('ice.invalid')
      return
    } finally {
      this.pending.delete(packet)
    }
    if (!this.live()) return
    if (remote.expires <= Date.now() || !validBatch(batch, remote.sdp.split(/^m=/m).length - 1))
      return this.record('ice.invalid')
    const accepted: Address[] = []
    for (const address of batch) {
      if (this.additions.size >= limit) break
      const key = addressKey(address)
      if (this.remoteOriginal.has(key) || this.additions.has(key)) continue
      this.additions.set(key, { address, state: 'queued' })
      accepted.push(address)
    }
    if (!accepted.length) return
    this.record('ice.verified', accepted)
    this.apply()
  }

  // The primary remote answer can be deferred during the IPv6 head start.
  // Never add its addresses to the independent IPv6 or TURN transport.
  private apply = () => {
    if (!this.live() || !this.remote || this.remote.expires <= Date.now() || !this.pc.remoteDescription)
      return
    for (const entry of this.additions.values()) {
      if (entry.state === 'queued' || entry.state === 'retry') void this.add(entry)
    }
  }
  private async add(entry: Addition) {
    const [sdpMLineIndex, line] = entry.address
    const retry = entry.state === 'retry'
    entry.state = 'adding'
    try {
      await this.pc.addIceCandidate({ sdpMLineIndex, candidate: line.slice(2) })
    } catch (error) {
      if (!this.live()) return
      // Only a race with remote description installation merits one retry.
      // Keep terminal failures in the same 12-address budget to bound replays.
      if (!retry && error instanceof DOMException && error.name === 'InvalidStateError') {
        entry.state = 'retry'
        this.retryTimer ??= window.setTimeout(() => {
          this.retryTimer = undefined
          this.apply()
        }, 40)
      } else entry.state = 'rejected'
      this.record('ice.rejected')
      return
    }
    if (!this.live() || !this.remote) return
    entry.state = 'applied'
    const applied = [...this.additions.values()].filter((item) => item.state === 'applied')
    this.link.remoteCandidates = supplemented(
      this.remote.sdp,
      applied.map((item) => item.address),
    )
    this.record('ice.applied', [entry.address])
  }

  stop() {
    this.closed = true
    clearTimeout(this.timer)
    clearTimeout(this.retryTimer)
    this.pc.removeEventListener('icecandidate', this.schedule)
    this.pc.removeEventListener('icegatheringstatechange', this.schedule)
    this.pc.removeEventListener('signalingstatechange', this.apply)
    this.pending.clear()
    this.additions.clear()
    this.remoteOriginal.clear()
    this.remote = undefined
    this.send = undefined
  }
}

export function receiveIce(paths: Iterable<IceTarget>, packet: string) {
  if (packet.length > maxPacket) return
  for (const link of paths) {
    if (packet.startsWith('ice:' + link.call + '.')) {
      void link.updates?.receive(packet)
      return
    }
  }
}
