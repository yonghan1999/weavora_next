export interface Profile {
  name: string
  avatar: string
}
export interface Flags {
  muted: boolean
  deaf: boolean
  game: boolean
}
export interface Member extends Profile, Flags {
  id: string
  ip: string
  status: 'connecting' | 'connected' | 'reconnecting'
  ping?: number // ms
  loss?: number // percent
}
export interface Message extends Profile {
  id: string
  from: string // empty for system messages
  time: number
  text: string
}
export interface RoomState {
  phase: 'idle' | 'joining' | 'waiting' | 'connected' | 'reconnecting' | 'closed'
  name: string
  max: number
  locked: boolean
  me: string
  host: string
  members: Member[]
  messages: Message[]
  code: string // host WSS code, only once published
  lanCode: string // host LAN code to advertise
  invite: string // host manual offer
  publicCandidate: boolean // current manual offer, not a reachability guarantee
  answer: string // guest manual reply; phase waiting
  expires: number // manual invite expiry unix ms
  progress: string
  error: string
}
export interface Network {
  stun: string[]
  server: string // optional wss://…/ws
  lan: string // optional ws://127.0.0.1:port/ws on hosts
  track: MediaStreamTrack
}
export interface RoomEngine {
  state: RoomState
  create(name: string, max: number, password?: string): void
  join(invite: string, password?: string): Promise<void>
  offer(): Promise<string> // host; replaces unused manual invite
  accept(answer: string): Promise<void> // host
  revoke(): void // host; renew all codes and invalidate pending invites
  kick(id: string): void
  send(text: string): void
  flags(change: Partial<Flags>): void
  profile(profile: Profile): void
  game(id: string, packet: Uint8Array): void // target member ID
  leave(): void
}
