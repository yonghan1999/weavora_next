import type { Member } from '../contract'
import type { Link } from '../rtc/rtcLink'
import { uplinkPressure, type FileAllowance } from '../files/filePressure'

// One sample per device, not per destination. All rates here are bits/s.
export interface UplinkSample {
  members: readonly Member[]
  links: Iterable<Link>
  voicePeers?: number // active microphone senders, not idle peer connections
  voiceLimitBps?: number // per-sender user/auto ceiling
  voiceLevel?: number // 1–5
  gamePressure?: number // 0–100
  gameBps?: number // recent aggregate game peak, including fan-out
  relayBps?: number // committed forwarding, excluding our own game and voice
  screen?: number // screens.demand(): total video + system audio before shaping
  fileActive?: boolean
  limitBps?: number // configured device limit
  capacityBps?: number // trusted device-wide estimate, never a sum of ICE estimates
}

export interface UplinkAction {
  level: number
  file: FileAllowance
  screenBps: number // total across live subscriptions; 0 suspends sending
  voiceBps: number // per sender; always intersect with the user/route ceiling
  allowHelpers: boolean // new admissions only
  imageBytes: number // per image after accounting for fan-out
  deficitBps: number
}

const unrestricted: UplinkAction = {
  level: 1,
  file: {},
  screenBps: Infinity,
  voiceBps: Infinity,
  allowHelpers: true,
  imageBytes: 34_000,
  deficitBps: 0,
}

export class UplinkBudget {
  private decision = unrestricted
  private stableAt = 0
  private peak = 0
  private peakUntil = 0

  constructor(private readonly mode: 'shadow' | 'active' = 'shadow') {}

  get current() {
    return this.mode === 'active' ? this.decision : unrestricted
  }

  get shadow() {
    return this.decision
  }

  reset() {
    this.decision = unrestricted
    this.stableAt = this.peak = this.peakUntil = 0
  }

  update(now: number, sample: UplinkSample): UplinkAction {
    const { queued, congested, active } = uplinkPressure(sample.members, sample.links)
    const limit = Math.min(
      ...[sample.limitBps, sample.capacityBps].filter(
        (n): n is number => n !== undefined && Number.isFinite(n) && n > 0,
      ),
    )
    const peers = Math.max(0, sample.voicePeers ?? 0),
      fanout = Math.max(1, sample.members.length - 1)
    const game = sample.gameBps ?? 0
    if (game >= this.peak || now >= this.peakUntil) {
      this.peak = game
      this.peakUntil = now + 3000
    }
    // Reserve control and protocol overhead first. A single ICE bandwidth
    // estimate is not an aggregate device capacity and is never summed here.
    const free = limit * 0.85 - 32_000 - 1.25 * this.peak - (sample.relayBps ?? 0) - 24_000 * peers
    const deficitBps = Math.max(0, 16_000 * peers - free)
    const pressure = sample.gamePressure ?? 0
    let level = Math.max(
      sample.voiceLevel ?? 1,
      deficitBps > 0 || pressure >= 95
        ? 5
        : queued || pressure >= 80
          ? 3
          : congested || pressure >= 40
            ? 2
            : 1,
    )
    if (level >= this.decision.level) this.stableAt = now
    else {
      if (now - this.stableAt < 4000) level = this.decision.level
      else {
        level = Math.max(level, this.decision.level - 1)
        this.stableAt = now
      }
    }
    const voiceBps = Math.max(
      16_000,
      Math.min(
        level === 5 ? 32_000 : level === 4 ? 48_000 : level === 3 ? 64_000 : Infinity,
        peers ? Math.floor(free / peers) : Infinity,
      ),
    )
    const remaining = Math.max(0, free - peers * Math.min(voiceBps, sample.voiceLimitBps ?? 256_000))
    const demand = sample.screen ?? 0
    const screenBps =
      level === 5
        ? 0
        : Math.min(
            remaining,
            level >= 3 ? Math.floor(demand * 0.4) : level === 2 ? Math.floor(demand * 0.75) : Infinity,
          )
    const background = Math.max(0, remaining - Math.min(demand, screenBps))
    const maxBps = Math.min(background, level >= 3 ? 0 : level === 2 ? 1_000_000 : Infinity)
    const paused = maxBps < 128_000
    this.decision = {
      level,
      voiceBps,
      screenBps,
      deficitBps,
      file: {
        paused,
        maxBps,
        chunkBytes: level >= 2 ? 2048 : active && Number.isFinite(limit) ? 4096 : undefined,
      },
      imageBytes: paused
        ? 0
        : Math.min(34_000, Math.floor(Math.min(background, level === 2 ? 500_000 : Infinity) / 8 / fanout)),
      allowHelpers: level < 5 && !queued && pressure < 80 && background >= 512_000,
    }
    return this.current
  }
}
