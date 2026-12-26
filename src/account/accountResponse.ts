import { chatFileLimit } from '../files/fileName'

// The account origin can be self-hosted. Reject invalid values before a bad
// response can replace a good lobby or pass objects into a React text node.
type Row = Record<string, unknown>
const row = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const id = (value: unknown) => text(value) && /^[0-9a-f]{32}$/.test(value)
export const validPlayerId = (value: unknown): value is string => text(value) && /^[1-9][0-9]{7}$/.test(value)
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
function message(p: Row) {
  const a = p.attachment
  return (
    typeof p.text === 'string' &&
    (a === undefined
      ? !!p.text
      : row(a) &&
        id(a.id) &&
        text(a.name) &&
        a.name.length <= 255 &&
        text(a.sha256) &&
        /^[a-f0-9]{64}$/.test(a.sha256) &&
        count(a.size) &&
        Number(a.size) > 0 &&
        Number(a.size) <= chatFileLimit &&
        (a.thumb === undefined || (text(a.thumb) && a.thumb.length <= 2423 && Number(a.size) <= 524288)))
  )
}
const role = (value: unknown) => value === 'owner' || value === 'admin' || value === 'member'
const list = (value: unknown, valid: (item: Row) => boolean) =>
  Array.isArray(value) && value.every((item) => row(item) && valid(item))
const user = (value: unknown) =>
  row(value) && id(value.id) && validPlayerId(value.playerId) && text(value.name)
const member = (value: Row) => user(value) && role(value.role) && typeof value.muted === 'boolean'
const deviceKey = (key: unknown) => text(key) && /^B[\w-]{86}$/.test(key)
const binding = (value: Row) =>
  id(value.userId) && deviceKey(value.deviceKey) && typeof value.muted === 'boolean'

export type RoomClaim = { epoch: number; hostId: string; expiresAt: number } & (
  { hosting: true; lease: string } | { hosting: false; invite: string }
)
function roomClaim(data: Row): data is RoomClaim {
  return (
    count(data.epoch) &&
    count(data.expiresAt) &&
    id(data.hostId) &&
    (data.hosting === true ? id(data.lease) : data.hosting === false && typeof data.invite === 'string')
  )
}

const badge = (v: unknown) =>
  v === undefined ||
  (text(v) &&
    (/^(?:[0-9]|[1-6][0-9]|7[01]):[0-5]$/.test(v) ||
      /^data:image\/webp;base64,[A-Za-z0-9+/=]{1,20000}$/.test(v)))
const room = (r: Row) =>
  id(r.id) &&
  badge(r.badge) &&
  (r.hallUnread === undefined || typeof r.hallUnread === 'boolean') &&
  (r.parentName === undefined || text(r.parentName)) &&
  ((r.parentId === undefined && r.kind === undefined) ||
    (id(r.parentId) && (r.kind === 'voice' || r.kind === 'game'))) &&
  text(r.name) &&
  role(r.role) &&
  id(r.ownerId) &&
  count(r.max) &&
  typeof r.online === 'boolean' &&
  count(r.memberCount) &&
  count(r.updatedAt) &&
  (r.notice === undefined || (typeof r.notice === 'string' && r.notice.length <= 100)) &&
  (r.unlocked === undefined || typeof r.unlocked === 'boolean') &&
  (r.theme === undefined ||
    r.theme === 'classic' ||
    (r.unlocked === true && (r.theme === 'aurora' || r.theme === 'sunset'))) &&
  (r.pendingCount === undefined || count(r.pendingCount)) &&
  (r.epoch === null || count(r.epoch)) &&
  (r.hostId === null || id(r.hostId))
export function validResponse(path: string, data: Row) {
  switch (path) {
    case 'account/ticket':
      return typeof data.ticket === 'string' && /^[a-f0-9]{64}$/.test(data.ticket)
    case 'account/login':
    case 'account/register':
    case 'account/reset':
      return (
        row(data.user) &&
        user(data.user) &&
        text(data.user.email) &&
        typeof data.token === 'string' &&
        /^[a-f0-9]{64}$/.test(data.token) &&
        count(data.expiresAt)
      )
    case 'account/me':
    case 'account/profile':
    case 'account/email':
      return row(data.user) && user(data.user) && text(data.user.email)
    case 'account/sessions':
      return list(
        data.sessions,
        (d) =>
          id(d.id) &&
          text(d.device) &&
          count(d.createdAt) &&
          count(d.expiresAt) &&
          typeof d.current === 'boolean',
      )
    case 'rooms/prepare':
    case 'social/prepare':
      return id(data.id)
    case 'rooms/upload':
    case 'social/upload':
    case 'rooms/discard':
    case 'social/discard':
    case 'social/send':
      return data.ok === true
    case 'rooms/download':
    case 'social/download':
      return (
        text(data.data) &&
        data.data.length <= 30040 &&
        data.data.length % 4 === 0 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(data.data)
      )
    case 'rooms/preview':
      return text(data.name) && data.name.length <= 48 && badge(data.badge)
    case 'rooms/read':
      return data.ok === true
    case 'rooms/hall':
      return (
        id(data.instance) &&
        (data.pendingCount === undefined || count(data.pendingCount)) &&
        typeof data.reset === 'boolean' &&
        (data.first === null || count(data.first)) &&
        list(
          data.posts,
          (p) =>
            count(p.seq) &&
            id(p.from) &&
            validPlayerId(p.playerId) &&
            text(p.name) &&
            message(p) &&
            typeof p.text === 'string' &&
            p.text.length <= 500 &&
            count(p.time),
        ) &&
        list(
          data.activities,
          (a) =>
            id(a.id) &&
            id(a.hostId) &&
            text(a.host) &&
            text(a.name) &&
            count(a.time) &&
            count(a.count) &&
            count(a.max) &&
            Number(a.max) <= 8 &&
            Number(a.max) >= 2 &&
            (a.kind === 'voice' || a.kind === 'game') &&
            (a.canRetry === undefined || typeof a.canRetry === 'boolean') &&
            typeof a.ready === 'boolean',
        )
      )
    case 'rooms/open':
      return id(data.id) && row(data.claim) && data.claim.hosting === true && roomClaim(data.claim)
    case 'rooms/list':
      return (
        list(data.rooms, (r) => room(r.badge === null ? { ...r, badge: undefined } : r)) &&
        list(
          data.pending,
          (r) =>
            id(r.id) && text(r.name) && count(r.requestedAt) && Number(r.requestedAt) <= 8640000000000000,
        )
      )
    case 'rooms/withdraw':
      return data.ok === true && (data.status === undefined || data.status === 'member')
    case 'rooms/redeem':
      return data.ok === true
    case 'rooms/update':
    case 'rooms/create':
      return row(data.room) && room(data.room)
    case 'rooms/get':
      return (
        row(data.room) &&
        room(data.room) &&
        list(data.members, member) &&
        (data.devices === undefined || list(data.devices, binding)) &&
        list(data.pending, user) &&
        list(data.banned, user)
      )
    case 'rooms/join':
      return id(data.roomId) && (data.status === 'member' || data.status === 'pending')
    case 'rooms/invite':
      return id(data.invite) && count(data.expiresAt)
    case 'rooms/follow':
    case 'rooms/claim':
      return (
        (path !== 'rooms/follow' || (deviceKey(data.hostKey) && list(data.members, binding))) &&
        roomClaim(data)
      )
    case 'rooms/renew':
      return (
        count(data.epoch) &&
        count(data.expiresAt) &&
        list(data.members, member) &&
        list(data.devices, binding) &&
        typeof data.rotateInvite === 'boolean'
      )
    case 'social/search':
      return user(data.user)
    case 'social/list':
      return (
        list(data.incoming, user) &&
        list(data.outgoing, user) &&
        list(data.blocked, user) &&
        list(
          data.friends,
          (f) =>
            user(f) &&
            typeof f.online === 'boolean' &&
            text(f.status) &&
            ['busy', 'away', 'online', 'offline'].includes(f.status),
        )
      )
    case 'social/inbox':
      return list(data.messages, (m) => id(m.id) && id(m.from) && message(m) && count(m.time))
    default:
      return true
  }
}
