import { signalTicket } from '../rtc/signalTicket'
import {
  AccountClient,
  type ActivitySpec,
  type HallPage,
  type Membership,
  type RoomDetails,
  ServiceError,
} from '../account/account'
import type { Network, RoomEngine, RoomState } from '../contract'
import type { Assignment, BoundDevice } from '../rtc/rtcCoordinator'
import { permittedRoomNode } from '../network/directory'
import { t } from '../i18n'
import { deviceKey } from '../rtc/rtcIdentity'
import { parseSignalInvite } from '../invites/inviteLink'

// Only a center-confirmed assignment can drive follow(). Temporary room
// handoff, media, message and packet controls are outside this boundary.
type ApplyMembership = (members: Membership[], devices?: BoundDevice[]) => void
type LeaseRoom = Pick<RoomEngine, 'setRoom' | 'refreshEntry' | 'revoke'> & {
  readonly state: Readonly<Pick<RoomState, 'phase' | 'host' | 'code' | 'signalUrl' | 'max'>> & {
    readonly members: readonly { readonly id: string }[]
  }
  membershipSnapshot(): ApplyMembership
  occupiedDeviceKeys(): string[]
  chooseSuccessor(): Promise<{ successorId: string; deviceKey: string } | undefined>
  follow(assignment: Assignment): boolean
}

type Claim = { epoch: number; hostId: string; expiresAt: number } & (
  { hosting: true; lease: string } | { hosting: false; invite: string }
)
type Follow = Claim & { hostKey: string; members: BoundDevice[] }
type CurrentRoom = RoomDetails & { devices?: BoundDevice[] }
type Renewal = {
  epoch: number
  expiresAt: number
  members: Membership[]
  devices: BoundDevice[]
  rotateInvite: boolean
}
type Turn = { iceServers: RTCIceServer[]; expiresAt: number }
export type Replacement = { from: string; lease: RoomLease }

export type RoomEvents = {
  updated: () => void
  reconnect: () => void
  removed: (message: string) => void
}

function waitForEntry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = window.setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

// A route change can interrupt the first lookup before ICE even starts.
// Retry only short-lived failures of read-only lookups. Opening a room,
// claiming its lease and issuing proofs must never be replayed here.
async function readForEntry<T>(signal: AbortSignal, read: (cancel: AbortSignal) => Promise<T>) {
  signal.throwIfAborted()
  const start = performance.now()
  try {
    return await read(signal)
  } catch (error) {
    if (
      signal.aborted ||
      !(error instanceof ServiceError) ||
      !['unavailable', 'ip_test_unavailable'].includes(error.code) ||
      performance.now() - start > 1500
    )
      throw error
    await waitForEntry(180, signal)
    signal.throwIfAborted()
    const timeout = AbortSignal.timeout(2000)
    try {
      return await read(AbortSignal.any([signal, timeout]))
    } catch (retryError) {
      // Keep the localized connection error if only the retry timed out.
      throw timeout.aborted && !signal.aborted ? error : retryError
    }
  }
}

// The long-lived owner and administrators are separate from this short-lived
// role. The first online member coordinates WebRTC but gains no admin rights.
export class RoomLease {
  private timer?: number
  private countTimer?: number
  private countDelayed = false
  private reportedSeats = ''
  private joined?: LeaseRoom
  private events?: RoomEvents
  private done = false
  private lastEntry = ''
  private publication?: Promise<void>
  private publishFailures = 0
  private publishRetry?: number
  private waitForRenewal = false
  private grants = new AbortController()
  private renewing?: Promise<void>
  private refreshAgain = false
  private credentials?: Turn
  private unavailableUntil = 0
  private loading?: Promise<Turn>
  private lastRotate = ''
  private detachedAt = 0
  private retry?: number
  warning = ''
  constructor(
    private client: AccountClient,
    public details: RoomDetails,
    public claim: Claim,
  ) {}
  get center() {
    return this.client.center
  }
  get ipTest() {
    return this.client.ipTest
  }
  get roomId() {
    return this.details.room.id
  }
  get userId() {
    return this.client.user.id
  }
  get mine() {
    return this.details.members.find((m) => m.id === this.userId)
  }
  get host() {
    return this.claim.hosting
  }
  get invite() {
    return this.claim.hosting ? '' : this.claim.invite
  }
  get manager() {
    return this.mine?.role === 'admin' || this.mine?.role === 'owner'
  }

  // Prepare only after the player confirms. Keep the existing call or game
  // while checking the new destination. No peer transport opens here.
  static async replacement(
    client: AccountClient,
    parent: string,
    spec: ActivitySpec,
    id: string | undefined,
    signal: AbortSignal,
  ) {
    if (id) {
      const hall = await readForEntry(signal, (cancel) =>
        client.call<HallPage>('rooms/hall', { roomId: parent }, cancel),
      )
      const target = hall.activities.find((item) => item.id === id && item.kind === spec.kind)
      if (!target?.ready) throw Error(t('目标房间已关闭或暂时不可用。'))
      if (target.count >= target.max) throw new ServiceError('room_full')
    }
    const lease = id
      ? await RoomLease.acquire(client, id, signal)
      : await RoomLease.open(client, parent, spec, signal)
    const room = lease.details.room
    if (
      signal.aborted ||
      room.parentId !== parent ||
      room.kind !== spec.kind ||
      (id && (room.id !== id || !room.online))
    ) {
      await lease.close()
      throw Error(t('目标房间已关闭或暂时不可用。'))
    }
    return lease
  }

  static async open(client: AccountClient, roomId: string, spec: ActivitySpec, signal: AbortSignal) {
    signal.throwIfAborted()
    const { id, claim } = await client.call<{ id: string; claim: Claim & { hosting: true } }>('rooms/open', {
      roomId,
      ...spec,
    })
    try {
      const details = await readForEntry(signal, (cancel) => client.details(id, cancel))
      if (
        signal.aborted ||
        details.room.id !== id ||
        details.room.parentId !== roomId ||
        details.room.kind !== spec.kind
      )
        throw new ServiceError('invalid_request')
      return new RoomLease(client, details, claim)
    } catch (error) {
      await client.call('rooms/release', { roomId: id, lease: claim.lease }).catch(() => {})
      throw error
    }
  }
  static async acquire(client: AccountClient, roomId: string, signal: AbortSignal) {
    const details = await readForEntry(signal, (cancel) => client.details(roomId, cancel))
    const until = Date.now() + 72000
    let delay = 120
    // If another player is opening the room, wait for publication under
    // that lease. Do not create an unrelated second copy of the room.
    while (!signal.aborted && Date.now() < until) {
      const claim = await client.call<Claim>('rooms/claim', { roomId })
      if (claim.hosting) {
        const lease = new RoomLease(client, details, claim)
        if (!signal.aborted) return lease
        await lease.close()
        break
      }
      if (signal.aborted) break
      if (claim.invite) {
        const target = parseSignalInvite(claim.invite)
        if (typeof target === 'string' || !permittedRoomNode(client.center, target.url, client.ipTest))
          throw new ServiceError('invalid_request')
        return new RoomLease(client, details, claim)
      }
      // Catch a newly published entrance quickly. Back off for long outages
      // so a full party sharing one IP stays within the center's budget.
      const remaining = until - Date.now()
      if (remaining <= 0) break
      await waitForEntry(Math.min(delay, remaining), signal)
      delay = Math.min(delay * 2, 1800)
    }
    if (!signal.aborted) throw new ServiceError('unavailable')
    throw new DOMException('Cancelled', 'AbortError')
  }

  private token() {
    return { roomId: this.roomId, epoch: this.claim.epoch }
  }
  // A host handoff keeps healthy transports, but a new allocation must
  // be authorized for the new lease. Discard even late network replies.
  private clearGrants() {
    this.grants.abort()
    this.loading = this.credentials = undefined
    this.unavailableUntil = 0
  }
  private async turn() {
    if (this.done || this.unavailableUntil > Date.now()) return []
    if (this.credentials && this.credentials.expiresAt > Date.now() + 60000)
      return this.credentials.iceServers
    const { signal } = this.grants
    const pending = (this.loading ??= this.client.call<Turn>('account/turn', this.token(), signal))
    try {
      const grant = await pending
      if (signal.aborted) return []
      if (!Array.isArray(grant.iceServers) || !grant.iceServers.length || !(grant.expiresAt > Date.now())) {
        this.unavailableUntil = Date.now() + 15000
        return []
      }
      this.credentials = grant
      return grant.iceServers
    } catch (error) {
      if (signal.aborted) return []
      // Mesh pairs share a single failed request and a short cooldown.
      this.unavailableUntil = Date.now() + 3000
      throw error
    } finally {
      if (this.loading === pending) this.loading = undefined
    }
  }
  network(): Pick<Network, 'admission' | 'turn' | 'signalTicket'> {
    const admission = {
      invite: this.invite,
      ipTestCenter: this.ipTest ? this.center : undefined,
      userId: this.userId,
      playerIdOf: (accountId: string) => this.details.members.find((m) => m.id === accountId)?.playerId,
      hostId: this.claim.hostId,
      muted: this.mine?.muted,
      proof: async () => {
        if (this.done) throw new ServiceError('lease_expired')
        const response = await this.client.call<{ proof: string }>('rooms/proof', {
          ...this.token(),
          deviceKey: await deviceKey(),
        })
        return response.proof
      },
      verify: async (key: string, proof: string) => {
        if (this.done || !this.host) throw new ServiceError('lease_expired')
        return this.client.call<{ userId: string; muted: boolean }>('rooms/verify', {
          ...this.token(),
          deviceKey: key,
          proof,
        })
      },
    }
    return { admission, turn: () => this.turn(), signalTicket: (url) => signalTicket(this.client, url) }
  }

  attach(room: LeaseRoom, events: RoomEvents) {
    this.events = events
    this.joined = room
    this.timer = window.setInterval(this.backgroundRefresh, 12000)
    window.addEventListener('online', this.backgroundRefresh)
    this.changed()
  }
  private failed(e: unknown) {
    if (this.done) return
    if (e instanceof ServiceError) {
      if (['not_found', 'forbidden', 'unauthorized'].includes(e.code)) {
        this.events?.removed(t('房间已解散或你已不在成员列表中。'))
        return
      }
      if (e.code === 'lease_expired') {
        this.events?.reconnect()
        return
      }
    }
    // A central outage alone must not terminate an established peer call.
    this.warning = t('主站暂时不可用。已连接的队友可以继续玩。')
    this.events?.updated()
  }
  // Coalesce a burst of joins/leaves. A full activity must show its free
  // seat again without waiting for the regular 12-second heartbeat.
  private seats() {
    const state = this.joined?.state
    if (!state || !this.details.room.parentId) return ''
    // A substitute can take the last seat without changing the count.
    return state.members.length < state.max
      ? String(state.members.length)
      : state.members.map((m) => m.id).join('/')
  }
  private countChanged() {
    if (
      !this.details.room.parentId ||
      !this.joined ||
      this.done ||
      !this.host ||
      this.countTimer !== undefined ||
      this.countDelayed ||
      this.reportedSeats === this.seats()
    )
      return
    this.countTimer = window.setTimeout(() => {
      this.countTimer = undefined
      if (!this.countDelayed && this.joined && this.host && this.reportedSeats !== this.seats())
        this.backgroundRefresh()
    }, 600)
  }
  changed() {
    if (this.done || !this.joined) return
    const s = this.joined.state
    if (!this.host && s.phase === 'connected' && !s.host) {
      if (!this.detachedAt) {
        this.detachedAt = Date.now()
        this.backgroundRefresh()
      }
      return
    }
    this.detachedAt = 0
    clearTimeout(this.retry)
    if (!this.claim.hosting || !s.signalUrl || !s.code || this.publication || this.renewing) return
    if (!permittedRoomNode(this.center, s.signalUrl, this.ipTest)) return
    const invite = s.signalUrl + '#' + s.code
    if (invite === this.lastEntry) return this.countChanged()
    if (invite === this.lastRotate || this.publishRetry !== undefined || this.waitForRenewal) return
    const count = this.details.room.parentId ? s.members.length : undefined
    const seats = this.seats()
    const occupied = count !== undefined && count >= s.max ? this.joined.occupiedDeviceKeys() : undefined
    this.publication = this.client
      .call('rooms/publish', { roomId: this.roomId, lease: this.claim.lease, invite, count, occupied })
      .then(() => {
        if (this.done) return
        this.publishFailures = 0
        this.lastEntry = invite
        this.countDelayed = false
        this.reportedSeats = seats
        this.countChanged()
        this.warning = ''
        this.events?.updated()
      })
      .catch((e) => {
        this.failed(e)
        if (this.done) return
        // Stats, chat and roster updates all invoke changed(). They must
        // never turn a failed publication into a storm of HTTP requests.
        // After four quick retries require a successful regular renewal
        // before trying once more. A broken lease cannot recover by publishing.
        if (this.publishFailures >= 4) {
          this.waitForRenewal = true
          return
        }
        const delay = 1000 * 2 ** this.publishFailures++
        this.publishRetry = window.setTimeout(() => {
          this.publishRetry = undefined
          this.changed()
        }, delay)
      })
      .finally(() => {
        this.publication = undefined
        if (s.code !== this.joined?.state.code) this.changed()
      })
  }
  private sync(details: CurrentRoom, apply: ApplyMembership) {
    if (
      this.done ||
      details.room.id !== this.roomId ||
      details.room.epoch !== this.claim.epoch ||
      details.room.updatedAt < this.details.room.updatedAt
    )
      return
    this.details = details
    apply(details.members, details.devices)
    if (this.host) this.joined?.setRoom(details.room.name, details.room.max)
    this.events?.updated()
  }
  private async follow(latest: RoomDetails) {
    if (this.host || this.joined?.state.phase !== 'connected') return false
    const key = await deviceKey()
    if (this.done) return false
    let next: Follow
    try {
      next = await this.client.call<Follow>('rooms/follow', { ...this.token(), deviceKey: key })
    } catch (e) {
      // A failed continuation does not imply loss of room membership.
      if (e instanceof ServiceError && ['forbidden', 'lease_expired', 'invalid_request'].includes(e.code))
        return false
      throw e
    }
    let retained = false
    try {
      if (
        this.done ||
        !this.joined ||
        next.epoch !== this.claim.epoch + 1 ||
        (latest.room.epoch !== null &&
          (next.epoch !== latest.room.epoch || next.hostId !== latest.room.hostId)) ||
        !Array.isArray(next.members) ||
        next.members.some(
          (m) =>
            !m ||
            typeof m.muted !== 'boolean' ||
            typeof m.deviceKey !== 'string' ||
            !latest.members.some((u) => u.id === m.userId),
        )
      )
        return false
      if (
        !this.joined.follow({
          hostId: next.hostId,
          hostKey: next.hostKey,
          localKey: key,
          members: next.members,
          hosting: next.hosting,
          invite: next.hosting ? '' : next.invite,
        })
      )
        return false
      // On an unplanned exit the previous lease may have expired between
      // requests. Only the center can reserve and atomically assign a new
      // epoch to one of the authenticated devices. Other candidates follow.
      latest.room = {
        ...latest.room,
        epoch: next.epoch,
        hostId: next.hostId,
        online: !next.hosting && !!next.invite,
      }
      this.clearGrants()
      this.grants = new AbortController()
      this.claim = next
      this.lastEntry = ''
      this.lastRotate = ''
      retained = true
      return true
    } finally {
      // Do not strand a newly allocated lease if local validation failed
      // or the player left while the request was in flight.
      if (!retained && next.hosting) await this.release(next.lease)
    }
  }
  private backgroundRefresh = () => {
    // Slow network requests must not queue more timer-driven work.
    if (!this.renewing) void this.refresh()
  }
  refresh = () => {
    if (this.done || !this.joined) return Promise.resolve()
    if (this.renewing) {
      this.refreshAgain = true
      return this.renewing
    }
    return (this.renewing = this.refreshQueue())
  }
  private async refreshQueue() {
    try {
      do {
        this.refreshAgain = false
        await this.refreshOnce()
      } while (this.refreshAgain && !this.done)
    } finally {
      this.renewing = undefined
      this.schedule()
    }
  }
  private async refreshOnce() {
    if (this.done || !this.joined) return
    try {
      if (this.claim.hosting) {
        // Serialize publication and renewal so a delayed publish cannot
        // restore an entrance already hidden by a later renewal.
        await this.publication
        if (this.done) return
        const state = this.joined.state
        const available = !!state.code
        const seats = this.seats()
        const occupied =
          seats !== this.reportedSeats && state.members.length >= state.max && this.details.room.parentId
            ? this.joined.occupiedDeviceKeys()
            : undefined
        const apply = this.joined.membershipSnapshot()
        // A failed refresh must not start another quick refresh in the
        // finally block. Resume quick updates after a successful heartbeat.
        this.countDelayed = true
        const data = await this.client.call<Renewal>('rooms/renew', {
          roomId: this.roomId,
          lease: this.claim.lease,
          available,
          connected: state.members.length > 1,
          count: state.members.length,
          occupied,
        })
        if (this.done) return
        if (data.epoch !== this.claim.epoch) throw new ServiceError('lease_expired')
        this.countDelayed = false
        this.waitForRenewal = false
        this.reportedSeats = seats
        if (!this.refreshAgain) apply(data.members, data.devices)
        if (data.rotateInvite) {
          this.lastRotate = this.lastEntry || (state.code ? state.signalUrl + '#' + state.code : '')
          this.lastEntry = ''
          this.joined.revoke()
        } else if (!available) this.lastEntry = ''
      }
      // Lobby reads never expose device identities. Only a guest already
      // admitted to this epoch can ask for its active public-key bindings.
      const verified = !this.host && this.joined.state.phase === 'connected'
      const key = verified ? await deviceKey() : undefined
      if (this.done) return
      const apply = this.joined.membershipSnapshot()
      const latest = key
        ? await this.client.call<CurrentRoom>('rooms/get', { ...this.token(), deviceKey: key })
        : await this.client.details(this.roomId)
      if (this.done) return
      if (key && latest.room.epoch === this.claim.epoch && !('devices' in latest))
        throw new ServiceError('invalid_response')
      if (latest.room.epoch !== this.claim.epoch || latest.room.hostId !== this.claim.hostId) {
        if (!(await this.follow(latest))) {
          this.events?.reconnect()
          return
        }
      }
      // Enforce a confirmed revocation even when looking up a replacement
      // signaling entrance below is slow or fails.
      this.warning = ''
      if (!this.refreshAgain) this.sync(latest, apply)
      if (
        !this.done &&
        !this.host &&
        !this.joined.state.host &&
        this.joined.state.phase === 'connected' &&
        latest.room.online
      ) {
        // An epoch-bound read cannot accidentally allocate a new lease.
        const entry = await this.client.call<Claim>('rooms/claim', this.token()).catch((e) => {
          // If expiry raced the lookup, a fresh follow request may still
          // preserve the current links. Never claim a new room here.
          if (e instanceof ServiceError && e.code === 'lease_expired') return
          throw e
        })
        if (
          this.done ||
          !entry ||
          entry.hosting ||
          entry.epoch !== this.claim.epoch ||
          entry.hostId !== this.claim.hostId
        )
          return
        if (entry.invite) this.joined.refreshEntry(entry.invite)
      }
    } catch (e) {
      this.failed(e)
    }
  }
  private schedule() {
    if (this.host) this.changed()
    else if (!this.done && this.joined?.state.phase === 'connected' && !this.joined.state.host) {
      // A successor reservation is short. A heartbeat that raced the
      // previous coordinator's release should not cost another 12 s.
      clearTimeout(this.retry)
      this.retry = window.setTimeout(
        this.backgroundRefresh,
        Date.now() - this.detachedAt < 8000 ? 2000 : 6000,
      )
    }
  }
  private async release(lease: string, room?: LeaseRoom) {
    const token = { roomId: this.roomId, lease }
    if (room) {
      const successor = await room.chooseSuccessor().catch(() => undefined)
      if (successor) {
        try {
          await this.client.call('rooms/release', { ...token, ...successor })
          return
        } catch (e) {
          if (e instanceof ServiceError && e.code === 'lease_expired') return
        }
      }
    }
    await this.client.call('rooms/release', token).catch(() => {})
  }
  async close(graceful = false) {
    if (this.done) return
    this.done = true
    clearInterval(this.timer)
    clearTimeout(this.countTimer)
    clearTimeout(this.publishRetry)
    this.clearGrants()
    clearTimeout(this.retry)
    window.removeEventListener('online', this.backgroundRefresh)
    const joined = this.joined
    this.events = undefined
    this.joined = undefined
    if (this.claim.hosting) {
      let timer: number | undefined
      try {
        await Promise.race([
          this.release(this.claim.lease, graceful ? joined : undefined),
          new Promise<void>((resolve) => {
            timer = window.setTimeout(resolve, 3000)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
  }
}
