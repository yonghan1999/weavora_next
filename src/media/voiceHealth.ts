// One monitor per direction. All times are local monotonic milliseconds; ratios
// are fractions, not the percentages used in the room UI.
export type VoiceLevel = 1 | 2 | 3 | 4 | 5
export interface VoiceWindow {
  now: number
  active: boolean
  loss?: number
  concealmentRate?: number
  gapMs?: number
  queueMs?: number
  corroborated?: boolean
  failed?: boolean
  sharedCongestion?: boolean
  overloaded?: boolean
  backupReady?: boolean
}

export function voiceActions(level: VoiceLevel, backupReady = false) {
  return {
    level,
    voiceCap: level === 5 ? 32_000 : level === 4 ? 48_000 : level === 3 ? 64_000 : undefined,
    pauseBackground: level >= 3,
    reduceVideo: level >= 3,
    stopVideo: level === 5,
    allowNewRelay: level < 5,
    prepareBackup: (level === 3 || level === 4) && !backupReady,
    switchToBackup: level === 4 && backupReady,
    recovering: level >= 4 && !backupReady,
    redundancy: false as const,
    sampleMs: level === 1 ? 2000 : level === 2 ? 500 : 250,
  }
}
export type VoiceActions = ReturnType<typeof voiceActions>

const valid = (n?: number): n is number => n !== undefined && Number.isFinite(n) && n >= 0
const fraction = (n?: number): n is number => valid(n) && n <= 1

export class VoiceHealth {
  private current: VoiceLevel = 1
  private last = -Infinity
  private cleanSince?: number
  private light = 0
  private severe = 0
  private rising = 0
  private previousQueue?: number
  private riseMs = 0

  get level() {
    return this.current
  }

  private resetWindows() {
    this.cleanSince = this.previousQueue = undefined
    this.riseMs = this.rising = this.light = this.severe = 0
  }

  update(w: VoiceWindow): VoiceActions {
    const { now, active, loss, concealmentRate, queueMs, gapMs, backupReady } = w
    if (!valid(now) || now <= this.last) return voiceActions(this.current, backupReady)
    if (!active || now - this.last > 5000) this.resetWindows()
    this.last = now
    if (w.sharedCongestion || w.overloaded) {
      this.current = 5
      this.resetWindows()
    } else if (active && (w.failed || (w.corroborated && valid(gapMs) && gapMs >= 100))) {
      if (this.current < 5) this.current = 4
      this.resetWindows()
    } else if (active) {
      const rate = Math.max(fraction(loss) ? loss : -1, fraction(concealmentRate) ? concealmentRate : -1)
      const gap = valid(gapMs) ? gapMs : 0
      // A jitter buffer can settle on a new playout target. Count only the
      // current run of rises, never the distance from a lifetime minimum.
      const rise = valid(queueMs) && valid(this.previousQueue) ? queueMs - this.previousQueue : 0
      this.previousQueue = valid(queueMs) ? queueMs : undefined
      this.rising = rise >= 2 ? this.rising + 1 : 0
      this.riseMs = rise >= 2 ? this.riseMs + rise : 0
      const growing = this.riseMs >= 20 && this.rising >= 2
      // Missing reports and silent intervals are not evidence of recovery.
      if (rate >= 0 || gap >= 40 || growing) {
        this.severe = rate > 0.03 || gap >= 40 ? this.severe + 1 : 0
        this.light = rate >= 0.01 || gap >= 40 ? this.light + 1 : 0
        if (this.light || growing || gap > 0) {
          this.cleanSince = undefined
          if (this.current < 3 && (this.severe >= 2 || growing)) this.current = 3
          else if (this.current === 1 && this.light >= 2) this.current = 2
        } else {
          this.cleanSince ??= now
          if (this.current > 1 && now - this.cleanSince >= 5000) {
            this.current--
            this.cleanSince = now
          }
        }
      }
    }
    return voiceActions(this.current, backupReady)
  }
}

// Per-track events connect Room/Link, the custom decoder and the single
// speaker output without retaining peers or publishing audio samples.
type PlaybackEvent = 'progress' | 'failed' | 'silenced' | 'enabled'
const events = new WeakMap<MediaStreamTrack, Set<(event: PlaybackEvent) => void>>()
export function watchVoice(track: MediaStreamTrack, listener: (event: PlaybackEvent) => void) {
  let set = events.get(track)
  if (!set) events.set(track, (set = new Set()))
  set.add(listener)
  return () => set.delete(listener)
}
export function notifyVoice(track: MediaStreamTrack, event: PlaybackEvent) {
  events.get(track)?.forEach((listener) => listener(event))
}
export function setVoiceSilenced(track: MediaStreamTrack, silenced: boolean) {
  track.enabled = !silenced
  notifyVoice(track, silenced ? 'silenced' : 'enabled')
}

const counters = [
  'packetsReceived',
  'packetsLost',
  'packetsDiscarded',
  'totalSamplesReceived',
  'concealedSamples',
  'silentConcealedSamples',
  'concealmentEvents',
  'jitterBufferDelay',
  'jitterBufferEmittedCount',
  'insertedSamplesForDeceleration',
  'removedSamplesForAcceleration',
] as const
type Counter = (typeof counters)[number]
type NativeRow = Partial<RTCInboundRtpStreamStats>
type Generation = number | string
export type NativeVoiceSample = Partial<Record<Counter, number>> & {
  timestamp: number
  loss?: number
  concealmentRate?: number
  jitterBufferMs?: number
  jitterMs?: number
  rttMs?: number
  progress: boolean
}

export class NativeVoiceStats {
  private previous?: NativeRow
  private generation?: Generation

  reset() {
    this.previous = undefined
  }

  sample(
    row: NativeRow,
    options: { generation?: Generation; rttMs?: number; track?: MediaStreamTrack; mid?: string | null } = {},
  ): NativeVoiceSample | undefined {
    const { generation, rttMs, track, mid } = options
    if (
      (row.kind && row.kind !== 'audio') ||
      (row.type && row.type !== 'inbound-rtp') ||
      (mid != null && row.mid !== mid) ||
      (track && row.trackIdentifier && row.trackIdentifier !== track.id)
    )
      return
    const prev = this.previous
    if (!valid(row.timestamp)) {
      this.reset()
      return
    }
    const same =
      prev &&
      generation === this.generation &&
      prev.mid === row.mid &&
      prev.ssrc === row.ssrc &&
      prev.id === row.id
    if (same && row.timestamp <= prev.timestamp!) return
    this.generation = generation
    this.previous = { ...row }
    if (!same) return
    const result: NativeVoiceSample = { timestamp: row.timestamp, progress: false }
    for (const key of counters) {
      const a = prev[key],
        b = row[key]
      if (!valid(a) || !valid(b)) continue
      if (b < a) return
      result[key] = b - a
    }
    const {
      packetsReceived,
      packetsLost,
      totalSamplesReceived,
      concealedSamples,
      jitterBufferDelay,
      jitterBufferEmittedCount,
    } = result
    if (valid(packetsReceived) && valid(packetsLost) && packetsReceived + packetsLost > 0)
      result.loss = packetsLost / (packetsReceived + packetsLost)
    if (totalSamplesReceived && valid(concealedSamples) && concealedSamples <= totalSamplesReceived)
      result.concealmentRate = concealedSamples / totalSamplesReceived
    if (jitterBufferEmittedCount && valid(jitterBufferDelay))
      result.jitterBufferMs = (1000 * jitterBufferDelay) / jitterBufferEmittedCount
    if (valid(row.jitter)) result.jitterMs = row.jitter * 1000
    if (valid(rttMs)) result.rttMs = rttMs
    result.progress =
      !!packetsReceived &&
      !!jitterBufferEmittedCount &&
      !!totalSamplesReceived &&
      valid(concealedSamples) &&
      totalSamplesReceived > concealedSamples
    if (track && result.progress && track.enabled && !track.muted) notifyVoice(track, 'progress')
    return result
  }
}
