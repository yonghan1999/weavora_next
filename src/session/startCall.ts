import type { AccountClient } from '../account/account'
import type { Profile } from '../contract'
import { Voice, type AudioPrefs } from '../media/audio'
import type { VoiceQuality } from '../media/voiceQuality'
import { defaultStun, servers } from '../network/stun'
import { localIPv6, native } from '../platform'
import type { RoomLease } from '../rooms/roomLease'
import { Room } from '../rtc/rtc'
import { signalTicket } from '../rtc/signalTicket'
import type { CallLifecycle } from './callLifecycle'

export type Session = { room: Room; voice: Voice; broadcast: boolean; lease?: RoomLease }

type Preferences = Profile &
  AudioPrefs & {
    lanMode: boolean
    discoverIPv6: boolean
    stun: string
    voiceQuality: VoiceQuality
  }
type Start = {
  client: AccountClient
  prefs: Preferences
  lan: string
}
type Destination =
  | { lease: RoomLease; host: boolean; fallbackInvite: string }
  | { lease?: undefined; host: true; name: string; max: number; password: string; broadcast: boolean }
  | { lease?: undefined; host: false; invite: string; password: string; guestFirst: boolean; mute: boolean }

type Events = {
  notice(message: string): void
  failed(error: unknown): void
  clearFailure(): void
  updated(): void
  game(id: string, bytes: Uint8Array): void
  reconnect(lease: RoomLease): void
  removed(message: string): void
  joinMuted(mute: boolean): void
  started(): void
  close(): void
}

function network({ client, prefs, lan }: Start, lease: RoomLease | undefined, voice: Voice) {
  const online = !!lease || !prefs.lanMode
  return {
    stun: prefs.lanMode
      ? lease
        ? servers(client.profile.network?.stun ?? defaultStun)
        : []
      : servers(prefs.stun),
    localIPv6: native && prefs.discoverIPv6 && online ? localIPv6 : undefined,
    server: online ? client.center : '',
    center: client.center,
    signalTicket: online ? (url: string) => signalTicket(client, url) : undefined,
    lan: lease ? '' : lan,
    allowLocal: !online,
    ...lease?.network(),
    track: voice.track,
    voiceQuality: prefs.voiceQuality,
  }
}

export function startCall(
  calls: CallLifecycle<Session>,
  start: Start,
  destination: Destination,
  events: Events,
) {
  const { prefs } = start
  const { lease } = destination
  let voice: Voice | undefined
  try {
    // A saved room or automatic cross-network invitation always starts muted.
    const mute = !!destination.lease || (!destination.host && destination.mute)
    voice = new Voice(mute ? { ...prefs, muted: true } : prefs, events.notice, (muted) => {
      const active = calls.current
      if (active?.voice === voice) active?.room.flags({ muted })
    })
    events.clearFailure()
    const current = () => calls.current?.room === room
    const room: Room = new Room(
      prefs,
      network(start, lease, voice),
      () => {
        if (!current()) return
        lease?.changed()
        events.updated()
      },
      (id, track) => voice?.remote(id, track),
      (id, bytes) => {
        if (current()) events.game(id, bytes)
      },
    )
    calls.attach({
      room,
      voice,
      broadcast: !destination.lease && destination.host && destination.broadcast,
      lease,
    })
    lease?.attach(room, {
      updated: () => {
        if (current()) events.updated()
      },
      reconnect: () => {
        if (current()) events.reconnect(lease)
      },
      removed: (message) => {
        if (current()) events.removed(message)
      },
    })
    events.joinMuted(mute)
    room.flags({ muted: true, deaf: prefs.deaf })
    if (destination.host) {
      if (destination.lease)
        room.create(destination.lease.details.room.name, destination.lease.details.room.max)
      else room.create(destination.name, destination.max, destination.password)
    } else {
      const joining = destination.lease
        ? room.join(destination.lease.invite || destination.fallbackInvite, '', false)
        : room.join(destination.invite, destination.password, destination.guestFirst)
      void joining.catch((error) => {
        if (current()) events.failed(error)
      })
    }
    events.started()
    events.close()
  } catch (error) {
    void lease?.close()
    events.close()
    voice?.close()
    calls.abortStart(voice)
    events.failed(error)
  }
}
