import type { Member, RoomState } from './contract'

// A player ID is a display label. Session and moderation operations continue
// to target the account or device that was authenticated for this room.
export function namesakeTags(users: readonly { name: string; id: string; playerId?: string }[]) {
  const groups = new Map<string, Set<string>>()
  const numbers = new Map<string, string>()
  for (const { name, id, playerId } of users) {
    if (playerId) numbers.set(id, playerId)
    const key = name.normalize('NFKC').toLowerCase()
    const ids = groups.get(key)
    if (ids) ids.add(id)
    else groups.set(key, new Set([id]))
  }
  const tags = new Map<string, string>()
  for (const group of groups.values()) {
    if (group.size < 2) continue
    // A fresh participant may arrive before the updated directory. Never
    // display a slice of a private account ID as if it were a player ID.
    const unknown = [...group].filter((id) => !numbers.has(id)).sort()
    for (const id of group) tags.set(id, numbers.get(id) ?? String(unknown.indexOf(id) + 1))
  }
  return tags
}

type Caller = Pick<Member, 'name' | 'accountId' | 'playerId'>

export function callNames({ members, transfers }: Pick<RoomState, 'members' | 'transfers'>) {
  const accounts = members.flatMap((m) =>
    m.accountId ? [{ name: m.name, id: m.accountId, playerId: m.playerId }] : [],
  )
  // Keep both labels distinct while a file is still awaiting a save, even
  // if one of the senders has left the call.
  for (const { participant } of transfers ?? []) {
    if (participant)
      accounts.push({ name: participant.name, id: participant.accountId, playerId: participant.playerId })
  }
  const tags = namesakeTags(accounts)
  const tag = (m: Caller) => m.accountId && tags.get(m.accountId)
  const label = (m: Caller) => {
    const number = tag(m)
    return number ? m.name + ' #' + number : m.name
  }
  return { tag, label }
}
