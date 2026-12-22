import type { Member } from '../contract'
import { nonce } from './rtcIdentity'

export type BoundDevice = { userId: string; deviceKey: string; muted: boolean }
export type Assignment = {
  hostId: string
  hostKey: string
  members: BoundDevice[]
  hosting: boolean
  invite: string
  localKey: string
}
type Candidate = { member: Member; key: string; turn: boolean; survey: (token: string) => boolean }
type Report = { physical: Set<string>; direct: Set<string> }

// The departing coordinator recommends one reachable successor to the
// center. Reciprocal observations matter more than one-sided reachability.
// No message on a data channel can grant the hosting lease.
export class CoordinatorSurvey {
  private token = nonce()
  private reports = new Map<string, Report>()
  constructor(private candidates: () => Candidate[]) {}
  receive(id: string, packet: Record<string, unknown>) {
    if (
      packet.token !== this.token ||
      !Array.isArray(packet.paths) ||
      packet.paths.length > 11 ||
      !Array.isArray(packet.direct) ||
      packet.direct.length > 11
    )
      return
    const physical = new Set<string>(packet.paths)
    this.reports.set(id, { physical, direct: new Set(packet.direct.filter((p) => physical.has(p))) })
  }
  async choose() {
    const candidates = this.candidates()
    const sent = candidates.filter((c) => c.survey(this.token))
    if (!sent.length) return
    if (sent.length > 1) await new Promise((resolve) => window.setTimeout(resolve, 650))
    const live = this.candidates().filter((c) =>
      sent.some((s) => s.member.id === c.member.id && s.key === c.key),
    )
    const score = ({ member, turn }: Candidate) => {
      const report = this.reports.get(member.id)
      const mutual = (key: keyof Report) =>
        live.filter(
          (c) =>
            c.member.id !== member.id &&
            report?.[key].has(c.member.id) &&
            this.reports.get(c.member.id)?.[key].has(member.id),
        ).length
      return (report ? 1000 : 0) + mutual('physical') * 64 + mutual('direct') * 4 + (turn ? 0 : 1)
    }
    const next = live.sort((a, b) => score(b) - score(a))[0]
    if (next?.member.accountId) return { successorId: next.member.accountId, deviceKey: next.key }
  }
}

// Validate the whole local snapshot before changing a single route. The
// old coordinator's roster is only a hint: every surviving association
// must match an authenticated account/device pair returned by the center.
export function continuation(
  a: Assignment,
  members: Member[],
  old: string,
  me: string,
  keys: Map<string, string>,
) {
  const current = members.filter((m) => m.id !== old)
  const retained: Member[] = []
  const seen = new Set<string>()
  for (const member of current) {
    const key = member.id === me ? a.localKey : keys.get(member.id)
    if (!key || seen.has(key)) return
    seen.add(key)
    const verified = a.members.find((m) => m.deviceKey === key && m.userId === member.accountId)
    if (!verified) continue
    retained.push({ ...member, silenced: verified.muted })
  }
  const next = retained.find(
    (m) => m.accountId === a.hostId && (m.id === me ? a.localKey : keys.get(m.id)) === a.hostKey,
  )
  if (!next || a.hosting !== (next.id === me) || !retained.some((m) => m.id === me)) return
  return [next, ...retained.filter((m) => m.id !== next.id)]
}
