import { endpointScope } from '../network/stun'

// Share text only. Both callers still parse and validate the decoded invite
// before using its exact endpoint. This is reversible, not encryption.
export const partyTag = 'WVI.'
export const roomTag = 'WVR.'
type Tag = typeof partyTag | typeof roomTag

export function needsInviteCode(server: string) {
  const scope = endpointScope(server)
  return scope === 'public' || (scope === 'domain' && !!new URL(server).port)
}

// Canonical URL.href and the invitation credentials contain only ASCII.
export function inviteCode(tag: Tag, value: string) {
  return tag + btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function readInviteCode(tag: Tag, text: string) {
  if (!text.startsWith(tag) || text.length > 64000) return
  const payload = text.slice(tag.length)
  if (!/^[\w-]+$/.test(payload)) return
  try {
    const value = atob(payload.replace(/-/g, '+').replace(/_/g, '/'))
    if (inviteCode(tag, value) === text) return value
  } catch {
    // Incomplete base64url data.
  }
}
