// The account origin can be self-hosted. Reject invalid values before a bad
// response can replace a good lobby or pass objects into a React text node.
type Row = Record<string, unknown>
const row = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const id = (value: unknown) => text(value) && /^[0-9a-f]{32}$/.test(value)
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const role = (value: unknown) => value === 'owner' || value === 'admin' || value === 'member'
const list = (value: unknown, valid: (item: Row) => boolean) =>
  Array.isArray(value) && value.every((item) => row(item) && valid(item))
const user = (value: unknown) => row(value) && id(value.id) && text(value.name)
const member = (value: Row) => user(value) && role(value.role) && typeof value.muted === 'boolean'
const deviceKey = (key: unknown) => text(key) && /^B[\w-]{86}$/.test(key)
const binding = (value: Row) =>
  id(value.userId) && deviceKey(value.deviceKey) && typeof value.muted === 'boolean'
const room = (r: Row) =>
  id(r.id) &&
  text(r.name) &&
  role(r.role) &&
  id(r.ownerId) &&
  count(r.max) &&
  typeof r.online === 'boolean' &&
  count(r.memberCount) &&
  count(r.updatedAt) &&
  (r.pendingCount === undefined || count(r.pendingCount)) &&
  (r.epoch === null || count(r.epoch)) &&
  (r.hostId === null || id(r.hostId))
export function validResponse(path: string, data: Row) {
  switch (path) {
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
    case 'rooms/list':
      return (
        list(data.rooms, room) &&
        list(
          data.pending,
          (r) =>
            id(r.id) && text(r.name) && count(r.requestedAt) && Number(r.requestedAt) <= 8640000000000000,
        )
      )
    case 'rooms/withdraw':
      return data.ok === true && (data.status === undefined || data.status === 'member')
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
        count(data.epoch) &&
        count(data.expiresAt) &&
        id(data.hostId) &&
        (data.hosting === true ? id(data.lease) : data.hosting === false && typeof data.invite === 'string')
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
      return list(data.messages, (m) => id(m.id) && id(m.from) && text(m.text) && count(m.time))
    default:
      return true
  }
}
