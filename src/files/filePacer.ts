import type { FilePressure } from './filePressure'

// Only bytes confirmed by the receiver after disk writes count as delivery.
const MiB = 1024 ** 2
const idle = 32 * MiB
const realtime = 8 * MiB
const protectedRate = MiB / 2
const relayed = MiB / 8
export const header = 22 + 8 // ASCII wire nonce + big-endian uint64 byte offset
export const chunkSize = 16 * 1024 - header
export const ackSize = 2 * chunkSize

export class FilePacer {
  private target = MiB
  private ceiling = idle
  private sample?: { at: number; bytes: number }
  lastAckMs?: number
  private lastBackoff = -Infinity
  private minPing = Infinity
  private baselineAt = 0
  private holdUntil = 0
  private starting = true
  private pending = new Map<number, number>()
  private bestAck = Infinity
  private bestAt = 0
  private slowAck = false

  constructor(private readonly windowSize: number) {}

  blocked(now: number, paused: boolean) {
    this.sample = undefined
    if (paused) {
      this.pending.clear()
      this.slowAck = false
      this.bestAck = Infinity
      this.target = Math.min(this.target, MiB)
      this.minPing = Infinity
    } else if (now - this.lastBackoff >= 300) {
      this.target = Math.max(this.floor, this.target * 0.7)
      this.lastBackoff = now
      this.holdUntil = now + 800
    }
  }

  private get floor() {
    return Math.min(this.ceiling, MiB / 4) / 4
  }

  // Bound data awaiting disk acknowledgments by a bandwidth-delay estimate.
  // Allow one full group plus the estimated bytes in flight during a call.
  window({ active, ping }: FilePressure) {
    if (active && Number.isFinite(this.bestAck))
      return Math.min(this.windowSize, ackSize + (this.target * (this.bestAck + 8)) / 1000)
    const rtt = Math.min(250, ping ?? 60, this.minPing + 15)
    return Math.min(this.windowSize, 4 * ackSize + (this.target * (rtt + (active ? 20 : 50))) / 1000)
  }

  acknowledged(now: number, written: number) {
    const sent = this.pending.get(written)
    for (const end of this.pending.keys()) {
      if (end > written) break
      this.pending.delete(end)
    }
    if (sent === undefined) return
    const delay = now - sent
    this.lastAckMs = delay
    if (delay <= this.bestAck || now - this.bestAt >= 30000) {
      this.bestAck = delay
      this.bestAt = now
    }
    // A single delayed SCTP acknowledgement can add a timer tick on an idle link.
    const late = delay > this.bestAck + 25
    if (this.ceiling <= realtime && late && (this.slowAck || this.bestAck >= 90 || delay > this.bestAck + 45))
      this.blocked(now, false)
    this.slowAck = late
  }

  rate(now: number, written: number, outstanding: number, pressure: FilePressure, turn: boolean) {
    const { active, congested, ping } = pressure
    const end = written + outstanding
    if (outstanding && end % ackSize === 0) this.pending.set(end, now)
    if (ping !== undefined && ping > 0) {
      // Age the baseline after a route change. Do not chase a brief RTT spike.
      if (ping <= this.minPing || now - this.baselineAt >= 30000) {
        this.minPing = ping
        this.baselineAt = now
      }
    }
    const inflated = ping !== undefined && ping > this.minPing + Math.max(30, this.minPing * 0.5)
    const stressed = congested || inflated
    const cap = turn
      ? relayed * (active || stressed ? 0.5 : 1)
      : stressed
        ? protectedRate
        : active
          ? realtime
          : idle
    if (cap !== this.ceiling) {
      this.ceiling = cap
      this.target = Math.min(this.target, cap, active ? protectedRate : idle)
      this.sample = undefined
    }
    if (this.starting && active) this.target = Math.min(this.target, MiB / 8)
    this.starting = false
    if (stressed) this.holdUntil = now + 1200
    const sample = (this.sample ??= { at: now, bytes: written })
    const elapsed = now - sample.at
    const span = Math.max(active ? 650 : 400, (2000 * ackSize) / this.target)
    if (elapsed >= span) {
      const delivered = ((written - sample.bytes) * 1000) / elapsed
      if (elapsed > span * 3 || delivered < 0) this.target = Math.min(this.target, MiB)
      else if ((!active && outstanding >= this.window(pressure) * 0.9) || delivered < this.target * 0.6) {
        this.target = Math.max(this.floor, this.target * 0.75)
        this.holdUntil = now + 800
      } else if (now >= this.holdUntil && delivered >= this.target * 0.75) {
        let growth = 1.65
        if (active) {
          growth = 1.2
          if (this.bestAck < 70 && this.target < protectedRate) growth = 1.55
          if (Number.isFinite(this.bestAck) && this.bestAck >= 90) growth = 1.1
        }
        this.target = Math.min(cap, this.target * growth)
      }
      this.sample = { at: now, bytes: written }
    }
    return Math.min(this.target, (pressure.maxBps ?? Infinity) / 8)
  }
}
