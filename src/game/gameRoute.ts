import type { Member } from '../contract'

// A direct connection may be labelled as direct or NAT only after the
// first stats sample. That is not a migration.
export function gameRouteKey(member: Member) {
  const route =
    member.path === 'relay'
      ? `relay/${member.via ?? ''}/${member.viaSecond ?? ''}`
      : member.path === 'turn'
        ? 'turn'
        : 'direct'
  return route + ':' + (member.gameGeneration ?? 0)
}
