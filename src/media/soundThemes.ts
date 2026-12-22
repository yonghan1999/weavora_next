import { useEffect, useRef } from 'react'
import type { AudioPrefs } from './audio'

// Only bundled scores are playable. A room, profile or invite can never
// supply a URL, script, volume or audio buffer.
export const soundThemes = {
  glow: {
    title: '星光',
    description: '清亮钟声',
    login: [523.25, 784, 987.77, 1174.66],
    entry: [784, 1174.66],
    step: 0.099,
    tail: 0.34,
    overtone: 2.01,
  },
  arcade: {
    title: '街机',
    description: '复古电子音',
    login: [440, 659.25, 554.37, 880, 1108.73],
    entry: [659.25, 880, 1108.73],
    step: 0.073,
    tail: 0.13,
    overtone: 3,
  },
  mist: {
    title: '薄雾',
    description: '温暖木琴',
    login: [392, 493.88, 587.33],
    entry: [493.88, 587.33],
    step: 0.135,
    tail: 0.38,
    overtone: 4,
  },
}

export type SoundTheme = keyof typeof soundThemes
export type Cue = 'login' | 'entry'
export const soundDefaults = {
  soundTheme: 'glow' as SoundTheme,
  soundVolume: 35,
  loginSound: true,
  entrySound: true,
}
type SoundSettings = typeof soundDefaults & Pick<AudioPrefs, 'deaf' | 'volume' | 'output'>

// Synthesize less than a second of mono PCM. The short attack and smooth
// release keep the start and end quiet even on a headset.
export function score(theme: SoundTheme, cue: Cue, rate: number) {
  const preset = soundThemes[theme]
  const notes = preset[cue]
  const samples = new Float32Array(Math.ceil(((notes.length - 1) * preset.step + preset.tail) * rate))
  for (const [i, frequency] of notes.entries()) {
    const offset = Math.floor(i * preset.step * rate)
    for (let n = 0; n < preset.tail * rate; n++) {
      const time = n / rate
      const phase = 2 * Math.PI * frequency * time
      const envelope = Math.min(time / 0.008, 1) * (1 - time / preset.tail) ** 3
      const overtone = Math.sin(phase * preset.overtone) * envelope * 0.24
      samples[offset + n] += 0.13 * envelope * (Math.sin(phase) + overtone)
    }
  }
  return samples
}

export function quiet(p: SoundSettings) {
  return p.deaf || !p.volume || !p.soundVolume
}

// Share a single short-lived player across previews and automatic sounds.
// The destination never joins the outgoing voice stream. Fail closed if
// the selected headphones are unavailable or playback is blocked.
let stopCurrent: (() => void) | undefined
export function playCue(p: SoundSettings, cue: Cue, failed?: () => void) {
  stopCurrent?.()
  if (quiet(p) || document.hidden || !document.hasFocus()) return
  let context: AudioContext | undefined
  let timeout: number
  const stop = () => {
    if (stopCurrent !== stop) return
    stopCurrent = undefined
    window.clearTimeout(timeout)
    window.removeEventListener('blur', stop)
    document.removeEventListener('visibilitychange', stop)
    if (context) void context.close().catch(() => {})
  }
  const fail = () => {
    if (stopCurrent !== stop) return
    stop()
    failed?.()
  }
  stopCurrent = stop
  window.addEventListener('blur', stop)
  document.addEventListener('visibilitychange', stop)
  timeout = window.setTimeout(fail, 1000)
  const start = async () => {
    const audio = (context = new AudioContext())
    if (p.output) {
      const device = audio as AudioContext & { setSinkId: (id: string) => Promise<void> }
      await device.setSinkId(p.output)
    }
    if (stopCurrent !== stop) return
    if (audio.state === 'suspended') await audio.resume()
    if (stopCurrent !== stop) return
    if (audio.state !== 'running') return fail()
    const data = score(p.soundTheme, cue, audio.sampleRate)
    const buffer = audio.createBuffer(1, data.length, audio.sampleRate)
    buffer.copyToChannel(data, 0)
    const source = audio.createBufferSource()
    source.buffer = buffer
    const level = audio.createGain()
    level.gain.value = Math.min(1, (p.volume * p.soundVolume) / 10000)
    source.connect(level).connect(audio.destination)
    source.onended = stop
    window.clearTimeout(timeout)
    timeout = window.setTimeout(stop, 1500)
    source.start()
  }
  void start().catch(fail)
  return stop
}

export function useSoundThemes(client: object | undefined, room: object | undefined, p: SoundSettings) {
  const previous = useRef<{ client?: object; rooms: WeakSet<object>; last: number }>({
    rooms: new WeakSet(),
    last: -Infinity,
  })
  useEffect(() => {
    const seen = previous.current
    const signedIn = !!client && seen.client !== client
    const entered = !!room && !seen.rooms.has(room)
    seen.client = client
    if (room) seen.rooms.add(room)
    if (!client) return
    // Mark the event consumed even when silent. Unmuting, changing a
    // setting or reconnecting an existing room must not replay the cue.
    const cue = entered && p.entrySound ? 'entry' : signedIn && p.loginSound ? 'login' : undefined
    if (!cue || quiet(p) || performance.now() - seen.last < 1200) return
    const stop = playCue(p, cue)
    if (stop) seen.last = performance.now()
    return stop
  }, [client, room, p.output, p.volume, p.deaf, p.soundTheme, p.soundVolume, p.loginSound, p.entrySound])
}
