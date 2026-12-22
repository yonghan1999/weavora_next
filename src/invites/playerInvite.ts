import { parseRoomInvite, roomInvite } from '../account/account'
import { partyTag } from './inviteCode'
import { parseJoinLink, parseSignalInvite, signalInvite } from './inviteLink'

// Valid links and their invitation codes look the same in the player UI.
// Keep incomplete input editable and validate the original on submit.
export function playerInvite(input: string, allowLocal = false) {
  if (!input.includes('#') || input.length > 64000) return input
  const room = parseRoomInvite(input)
  if (room) return roomInvite(room.center, room.invite)
  const target = parseSignalInvite(input, allowLocal)
  return typeof target === 'string' ? input : signalInvite(target.url, target.code)
}

export function isPartyInvite(input: string) {
  return (
    !!parseJoinLink(input) ||
    (input.trim().startsWith(partyTag) && typeof parseSignalInvite(input) !== 'string')
  )
}
