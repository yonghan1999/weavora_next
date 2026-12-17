import type { Member } from './contract'
import type { Link } from './rtcLink'

export interface FilePressure {
  active: boolean
  congested: boolean
  ping?: number
}

// Every peer shares the sender's uplink. Keep the file recipient's RTT
// separate so a distant teammate cannot inflate the acknowledgement window.
export function filePressure(
  active: boolean,
  ping: number | undefined,
  members: readonly Member[],
  links: Iterable<Link>,
): FilePressure {
  let congested = false
  for (const member of members) {
    if (member.status !== 'connected') continue
    const realtime = member.game || !member.muted
    active ||= realtime
    if (
      (member.loss ?? 0) >= 2 ||
      (member.jitter ?? 0) > 30 ||
      (realtime && Math.max(member.ping ?? 0, member.relayPing ?? 0) > 150)
    )
      congested = true
  }
  // React before the game and relay channels start dropping packets.
  // File queue backpressure is handled independently by the transfer loop.
  for (const link of links) {
    if (!link.active || link.closed) continue
    if (
      link.pc.connectionState !== 'connected' ||
      link.game.bufferedAmount >= 16 * 1024 ||
      link.control.bufferedAmount >= 64 * 1024 ||
      link.relayQueue >= 0.25
    ) {
      congested = true
      break
    }
  }
  return { active, congested, ping }
}
