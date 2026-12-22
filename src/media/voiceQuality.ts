// Each direct teammate receives a separately encoded copy of our microphone.
export const voiceProfiles = {
  auto: { label: '自动', kbps: 256 },
  smooth: { label: '流畅', kbps: 64 },
  hd: { label: '高清', kbps: 128 },
  ultra: { label: '超清', kbps: 192 },
  max: { label: '极致', kbps: 256 },
}
export type VoiceQuality = keyof typeof voiceProfiles
export const defaultVoiceQuality: VoiceQuality = 'max'

export function voiceQuality(value: unknown = defaultVoiceQuality): VoiceQuality {
  return typeof value === 'string' && Object.hasOwn(voiceProfiles, value)
    ? (value as VoiceQuality)
    : defaultVoiceQuality
}

export function voiceLimit(quality: VoiceQuality = defaultVoiceQuality, peers = 1) {
  const limit = voiceProfiles[quality].kbps * 1000
  // Auto shares a 512 kbit/s audio payload budget across active direct links.
  // Relayed voice has a separate encoder and forwarding budget.
  return quality === 'auto' ? Math.min(limit, 512_000 / Math.max(peers, 1)) : limit
}
