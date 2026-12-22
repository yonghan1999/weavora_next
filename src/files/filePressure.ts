import type { Member } from '../contract'
import type { Link } from '../rtc/rtcLink'

export interface FileAllowance {
  paused?: boolean
  maxBps?: number // Device share in bits/s; FilePacer converts to bytes/s.
  chunkBytes?: number // Maximum payload, excluding the wire header.
}

export interface FilePressure extends FileAllowance {
  active: boolean
  congested: boolean
  ping?: number
}

// A distant peer, a receive-side loss report or a failed path can warrant
// slowing a file. None of them alone proves that our uplink is saturated.
export function uplinkPressure(members: readonly Member[], links: Iterable<Link>) {
  let active = false
  let congested = false
  let queued = false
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
    if (link.pc.connectionState !== 'connected') congested = true
    if (
      link.game.bufferedAmount >= 16 * 1024 ||
      link.control.bufferedAmount >= 64 * 1024 ||
      link.relayQueue >= 0.25
    ) {
      queued = true
      break
    }
  }
  return { active, congested: congested || queued, queued }
}

// Every peer shares the sender's uplink. Keep the file recipient's RTT
// separate so a distant teammate cannot inflate the acknowledgement window.
export function filePressure(
  active: boolean,
  ping: number | undefined,
  members: readonly Member[],
  links: Iterable<Link>,
  budget?: { file: FileAllowance },
): FilePressure {
  const room = uplinkPressure(members, links)
  return { active: active || room.active, congested: room.congested, ping, ...budget?.file }
}
