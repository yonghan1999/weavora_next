import type { FileTransfer, FileActions } from './files/fileContract'
import type { ScreenActions, ScreenState } from './media/screenContract'
import type { VoiceQuality } from './media/voiceQuality'

export interface Profile {
  name: string
  avatar: string
}
export interface Flags {
  muted: boolean
  deaf: boolean
  game: boolean
}
export type IPFamily = 'IPv4' | 'IPv6'
export interface Member extends Profile, Flags {
  id: string
  accountId?: string
  playerId?: string // Local account directory lookup only. Never taken from a peer.
  silenced?: boolean // host-enforced, independent of the member's own mute control
  ip: string
  status: 'connecting' | 'connected' | 'reconnecting'
  ping?: number // ms
  loss?: number // percent
  family?: IPFamily
  path?: 'direct' | 'nat' | 'relay' | 'turn'
  jitter?: number // ms
  relayPing?: number // authenticated round trip through the current intermediary
  via?: string // member ID, only for an established relay path
  viaSecond?: string
  gameGeneration?: number // Local only. Replacing a connection invalidates prior test results.
}
export interface Message extends Profile {
  id: string
  from: string // empty for system messages
  // Local UI event. Player text and names never become translation keys.
  notice?: { key: string; values?: Record<string, string> }
  time: number
  text: string
  image?: string
  recalled?: boolean
}
export type InviteStatus = 'off' | 'public' | 'private' | 'timeout' | 'unreachable' | 'no-mapping'
export interface ConnectionIssue {
  title: string
  candidates: string
  advice: string
}
export interface RoomState {
  phase: 'idle' | 'joining' | 'waiting' | 'connected' | 'closed'
  name: string
  max: number
  locked: boolean
  me: string
  host: string // empty when no host is online
  members: Member[]
  messages: Message[]
  transfers?: FileTransfer[]
  screen?: ScreenState
  relayPairs?: number // pairs currently using this device
  code: string // host signaling code, only once published
  publicSignals?: boolean // automatic invite mode for this room
  manualOnly?: boolean // a successor without an approved invitation service
  signalError?: string // keep directory failures visible across manual offers
  signalUrl?: string // selected for this room only
  number?: string
  numberError?: string
  requests?: { id: string; check: string }[]
  link?: boolean // WSS server also serves the HTTPS invitation page
  lanCode: string // host LAN code to advertise
  invite: string // host manual offer
  inviteFamilies?: IPFamily[]
  inviteStatus?: InviteStatus // ICE result for the current signed offer only
  answerStatus?: InviteStatus
  answerDeadline?: number // ends the initial manual check, separate from the invitation lifetime
  issue?: ConnectionIssue
  hostHasPublicCandidate?: boolean
  answer: string // guest manual reply; phase waiting
  guestRequest?: string // guest's offer to the original host
  hostResponse?: string // host's answer to the guest's offer, empty while gathering
  expires: number // manual invite expiry unix ms
  progress: string
  error: string
}
export interface Network {
  signalTicket?: (url: string) => Promise<string>
  // Isolated timing trials only; never supplied by an invitation or a peer.
  relayExperiment?: 'early' | 200 | 350 | 500
  localIPv6?: (signal: AbortSignal) => Promise<string | undefined>
  turn?: () => Promise<RTCIceServer[]> // fetch a short-lived credential only on fallback
  admission?: {
    userId: string
    playerIdOf?: (accountId: string) => string | undefined
    hostId: string
    invite: string // exact current entry from the center, empty on the session coordinator
    readonly ipTestCenter?: string // pinned by the signed-in client, never supplied by an invite
    muted?: boolean
    proof: () => Promise<string>
    verify: (deviceKey: string, proof: string) => Promise<{ userId: string; muted: boolean }>
  }
  allowLocal?: boolean // explicit local mode, never inferred from STUN failures
  stun: string[]
  server: string // optional WS or WSS signal endpoint
  center?: string // directory and room number service
  directory?: 'auto' | 'node' // public room service, only for hosts
  lan: string // optional ws://127.0.0.1:port/ws on hosts
  track: MediaStreamTrack
  uplinkMode?: 'shadow' | 'active'
  uplinkLimitBps?: number
  voiceQuality?: VoiceQuality
}
export interface RoomEngine {
  state: RoomState
  diagnosticReport(): string
  bridgeCount(
    id: string,
    event: 'bridgeSent' | 'bridgeRejected' | 'bridgeRead' | 'injectOK' | 'injectRejected',
    count?: number,
  ): void
  readonly files: FileActions
  readonly screens: ScreenActions
  create(name: string, max: number, password?: string): void
  setRoom(name: string, max: number): void
  canShare(id: string): boolean
  ensureSharing(id: string): Promise<void>
  refreshEntry(invite: string): void
  join(invite: string, password?: string, guestFirst?: boolean): Promise<void>
  setVoiceQuality(quality: VoiceQuality): void
  setStun(urls: string[]): void // changes future connections without interrupting active peers
  offer(): Promise<string> // host; replaces unused manual invite
  accept(input: string): Promise<void> // consume a manual reply, request or confirmation
  revoke(): void // host; renew all codes and invalidate pending invites
  kick(id: string): void
  moderate(accountId: string, action: 'mute' | 'unmute' | 'kick'): void
  send(text: string): void
  sendImage(file: File): Promise<void>
  recall(id: string): void
  flags(change: Partial<Flags>): void
  profile(profile: Profile): void
  game(id: string, packet: Uint8Array): void // target member ID
  leave(immediate?: boolean): Promise<void>
}

export type RoomData<Fields extends keyof RoomState> = { readonly state: Readonly<Pick<RoomState, Fields>> }
export type FileRoom = Pick<RoomEngine, 'files' | 'canShare' | 'ensureSharing'> &
  RoomData<'phase' | 'name' | 'me' | 'members' | 'transfers'>
export type ScreenRoom = Pick<RoomEngine, 'screens' | 'canShare' | 'ensureSharing'> &
  RoomData<'me' | 'members' | 'transfers' | 'screen'>
export type ChatRoom = FileRoom &
  ScreenRoom &
  Pick<RoomEngine, 'send' | 'sendImage' | 'recall'> &
  RoomData<'host' | 'messages' | 'number'>
export type DiagnosticRoom = Pick<RoomEngine, 'diagnosticReport'> &
  RoomData<'phase' | 'name' | 'me' | 'members' | 'relayPairs'>
export type GameRoom = Pick<RoomEngine, 'game' | 'bridgeCount'> & {
  readonly state: Readonly<Pick<RoomState, 'phase' | 'me'>> & { readonly members: readonly Member[] }
}
