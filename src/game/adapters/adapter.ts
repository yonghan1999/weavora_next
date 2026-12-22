export type Discovery = 'idle' | 'incompatible' | 'searching' | 'announcement'

// One instance belongs to one eligible remote player and address. The
// coordinator owns its lifetime. No UI or transport reference is needed.
export interface PeerAdapter {
  poll?(now: number): Uint8Array | undefined
  received?(packet: Uint8Array, now: number): void
  localActivity?(now: number): void
  routeChanged?(now: number): void
  discovery?(now: number): Discovery
  close?(): void
}

export interface GameAdapter {
  readonly id: string
  // Optional evidence from local Wintun traffic, independent of Windows'
  // endpoint activity signal. Packets are borrowed and must not be changed.
  identifyLocal?(packet: Uint8Array): 'active' | 'incompatible' | undefined
  connect(localIp: string, peer: { id: string; ip: string }, now: number): PeerAdapter | undefined
}
