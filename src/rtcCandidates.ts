import { signIce, verifyIce, type Description, type Verified } from './rtcIdentity'
import type { Link } from './rtcLink'
import { candidateSummary, hasPublicCandidate, internetSDP } from './stun'

type Address = [index: number, line: string]
const addressKey = ([index, line]: Address) => index + ':' + line
const limit = 12
function addresses(sdp: string) {
  const result: Address[] = []
  let index = -1
  for (const line of internetSDP(sdp).split('\r\n')) {
    if (line.startsWith('m=')) index++
    if (index >= 0 && line.startsWith('a=candidate:') && line.length <= 512) result.push([index, line])
  }
  return result
}

// Only automatic direct invitations have an authenticated signaling channel
// on which to send late addresses. Keep each batch small and cumulative, so
// two replies arriving in reverse order cannot lose or reapply a candidate.
export class CandidateUpdates {
  private readonly pc: RTCPeerConnection
  private readonly original: Set<string>
  private readonly received = new Set<string>()
  private readonly additions = new Map<string, Address>()
  private remote?: Verified
  private send?: (packet: string) => Promise<void>
  private readonly early = new Set<string>()
  private last = ''
  private reports = 0
  private timer?: number
  private closed = false

  constructor(
    private link: Link,
    private local: Description,
  ) {
    this.pc = link.pc
    this.original = new Set(addresses(local.sdp).map(addressKey))
  }
  // Never accept a key from an update. Wait for both signed descriptions.
  verified(remote: Verified) {
    this.remote = remote
    for (const address of addresses(remote.sdp)) this.received.add(addressKey(address))
    for (const packet of this.early) void this.receive(packet)
    this.early.clear()
    this.schedule()
  }
  sent(send: (packet: string) => Promise<void>) {
    if (this.closed) return
    this.send = send
    this.pc.addEventListener('icecandidate', this.schedule)
    this.pc.addEventListener('signalingstatechange', this.apply)
    this.schedule()
  }
  private schedule = () => {
    if (this.closed || !this.remote || !this.send || this.timer !== undefined || this.reports >= 2) return
    this.timer = window.setTimeout(() => {
      this.timer = undefined
      void this.report().catch(() => {}) // A supplement can never cancel the original attempt.
    }, 100)
  }
  private async report() {
    if (this.closed || !this.remote || !this.send || this.local.expires <= Date.now()) return
    const sdp = this.pc.localDescription?.sdp
    if (!sdp) return
    const added = addresses(sdp)
      .filter((a) => !this.original.has(addressKey(a)))
      .slice(0, limit)
    if (!added.length) return
    const payload = JSON.stringify(added)
    if (payload === this.last) return
    this.last = payload
    this.reports++
    this.link.localCandidates = candidateSummary(sdp)
    this.link.inviteStatus = 'public'
    const packet = await signIce(this.local, this.remote.key, payload)
    if (!this.closed && packet.length <= 8192) await this.send(packet)
  }

  async receive(packet: string) {
    if (this.closed || packet.length > 8192 || this.additions.size >= limit) return
    if (!this.remote) {
      // Decryption and signature verification are asynchronous. The two
      // batches can precede the answer and arrive in either order.
      if (this.early.size < 2) this.early.add(packet)
      return
    }
    try {
      const batch: unknown = JSON.parse(await verifyIce(this.remote, packet))
      if (this.closed || !Array.isArray(batch) || !batch.length || batch.length > limit) return
      const count = this.remote.sdp.split(/^m=/m).length - 1
      for (const item of batch) {
        if (!Array.isArray(item) || item.length !== 2) return
        const [index, line] = item
        if (
          !Number.isInteger(index) ||
          index < 0 ||
          index >= count ||
          typeof line !== 'string' ||
          line.length > 512 ||
          /[^\x20-\x7e]/.test(line) ||
          !hasPublicCandidate(line) ||
          internetSDP(line) !== line
        )
          return
      }
      for (const address of batch as Address[]) {
        const key = addressKey(address)
        if (!this.received.has(key) && this.additions.size < limit) this.additions.set(key, address)
      }
      this.apply()
    } catch {
      /* Ignore expired, forged or malformed supplements. */
    }
  }

  // The primary remote answer can be deferred during the IPv6 head start.
  // Never add its addresses to the independent IPv6 or TURN transport.
  private apply = () => {
    if (this.closed || !this.remote || !this.pc.remoteDescription || !this.additions.size) return
    for (const [key, [sdpMLineIndex, line]] of this.additions) {
      if (this.received.has(key)) continue
      this.received.add(key)
      void this.pc.addIceCandidate({ sdpMLineIndex, candidate: line.slice(2) }).catch(() => {})
    }
    this.link.remoteCandidates = candidateSummary(
      this.remote.sdp + '\r\n' + [...this.additions.values()].map(([, line]) => line).join('\r\n'),
    )
  }

  stop() {
    this.closed = true
    clearTimeout(this.timer)
    this.pc.removeEventListener('icecandidate', this.schedule)
    this.pc.removeEventListener('signalingstatechange', this.apply)
    this.send = undefined
  }
}

export function receiveIce(paths: Set<Link>, packet: string) {
  if (packet.length > 8192) return
  for (const link of paths) {
    if (packet.startsWith('ice:' + link.call + '.')) {
      void link.updates?.receive(packet)
      return
    }
  }
}
