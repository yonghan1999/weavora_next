// The receiving peer confirms progress only after writing the data. Use that
// feedback, not the speed at which the browser accepts channel.send().
const MiB = 1024 * 1024
const direct = 8 * MiB
const protectedRate = MiB / 2
const relayed = MiB / 8
const sampleMs = 800

export class FilePacer {
  private target = MiB
  private ceiling = direct
  private sample?: { at: number; bytes: number }
  private lastBackoff = -Infinity

  constructor(private readonly windowSize: number) {}

  // A full disk window, SCTP queue or long pause is not evidence of capacity.
  // Do not repeatedly penalize the same stalled frame on each 20 ms poll.
  blocked(now: number, paused: boolean) {
    this.sample = undefined
    if (paused) this.target = Math.min(this.target, MiB)
    else if (now - this.lastBackoff >= 300) {
      this.target = Math.max(this.floor, this.target * 0.7)
      this.lastBackoff = now
    }
  }

  private get floor() {
    return Math.min(this.ceiling, MiB / 4) / 4
  }

  rate(now: number, written: number, outstanding: number, priority: boolean, turn: boolean) {
    const cap = turn ? relayed * (priority ? 0.5 : 1) : priority ? protectedRate : direct
    if (cap !== this.ceiling) {
      this.ceiling = cap
      this.target = Math.min(this.target, cap)
      this.sample = undefined
    }
    const sample = (this.sample ??= { at: now, bytes: written })
    const elapsed = now - sample.at
    // Slow links still need time for two four-frame acknowledgments.
    const span = Math.max(sampleMs, (500 * this.windowSize) / this.target)
    if (elapsed >= span) {
      const delivered = ((written - sample.bytes) * 1000) / elapsed
      // Never count a resume or a jump in offsets as a throughput sample.
      if (elapsed > span * 3 || delivered < 0) this.target = Math.min(this.target, MiB)
      else if (outstanding >= this.windowSize * 0.75 || delivered < this.target * 0.5) {
        this.target = Math.max(this.floor, this.target * 0.8)
      } else if (delivered >= this.target * 0.65 && outstanding <= this.windowSize * 0.5) {
        this.target = Math.min(cap, this.target * 1.5)
      }
      this.sample = { at: now, bytes: written }
    }
    return this.target
  }
}
