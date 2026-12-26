// Video bitrate limits in bits/s, per recipient and across all invited peers.
export const screenQualities = {
  '480p15': { width: 854, height: 480, fps: 15, bitrate: 800_000, total: 2_000_000 },
  '720p15': { width: 1280, height: 720, fps: 15, bitrate: 1_500_000, total: 4_000_000 },
  '720p30': { width: 1280, height: 720, fps: 30, bitrate: 3_000_000, total: 8_000_000 },
  '1080p30': { width: 1920, height: 1080, fps: 30, bitrate: 6_000_000, total: 12_000_000 },
} as const
export type ScreenQuality = keyof typeof screenQualities
export const defaultScreenQuality: ScreenQuality = '720p15'

export interface ScreenState {
  picking: boolean
  quality: ScreenQuality
  adjusting: boolean
  local?: MediaStreamTrack
  localAudio: boolean
  audience: string[]
  viewers: string[]
  available: string[]
  watching?: { peer: string; track: MediaStreamTrack; audio: boolean; muted: boolean }
  error?: string
}

export interface ScreenActions {
  start(ids: string[], quality?: ScreenQuality, shareAudio?: boolean): Promise<void>
  setQuality(quality: ScreenQuality): Promise<void>
  stopSound(): void
  stop(): void
  watch(id: string): void
  muteSound(mute: boolean): void
  unwatch(): void
}
