import type { FileTransfer, FileTransfers } from './fileTransfers'
import type { ScreenShare, ScreenState } from './screenShare'
import type { VoiceQuality } from './voiceQuality'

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
  ip: string
  status: 'connecting' | 'connected' | 'reconnecting'
  ping?: number // ms
  loss?: number // percent
  family?: IPFamily
  path?: 'direct' | 'nat' | 'relay'
  relayPing?: number // authenticated round trip through the current intermediary
  via?: string // member ID, only for an established relay path
}
export interface Message extends Profile {
  id: string
  from: string // empty for system messages
  time: number
  text: string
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
  allowLocal?: boolean // explicit local mode, never inferred from STUN failures
  stun: string[]
  server: string // optional WS or WSS signal endpoint
  center?: string // directory and room number service
  directory?: 'auto' | 'node' // public room service, only for hosts
  lan: string // optional ws://127.0.0.1:port/ws on hosts
  track: MediaStreamTrack
  voiceQuality?: VoiceQuality
}
export interface RoomEngine {
  state: RoomState
  readonly files: FileTransfers
  readonly screens: ScreenShare
  create(name: string, max: number, password?: string): void
  join(invite: string, password?: string, guestFirst?: boolean): Promise<void>
  setVoiceQuality(quality: VoiceQuality): void
  setStun(urls: string[]): void // changes future connections without interrupting active peers
  offer(): Promise<string> // host; replaces unused manual invite
  accept(input: string): Promise<void> // consume a manual reply, request or confirmation
  revoke(): void // host; renew all codes and invalidate pending invites
  kick(id: string): void
  send(text: string): void
  flags(change: Partial<Flags>): void
  profile(profile: Profile): void
  game(id: string, packet: Uint8Array): void // target member ID
  leave(immediate?: boolean): Promise<void>
}
