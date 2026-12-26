export type Direction = 'send' | 'receive'
export type TransferStatus =
  | 'queued'
  | 'pending'
  | 'choosing'
  | 'transferring'
  | 'paused'
  | 'reconnecting'
  | 'complete'
  | 'rejected'
  | 'cancelled'
  | 'failed'

// Deliberately bounded experiment: one complete seed and one other recipient.
// The original sender retains the normal, ordered checkpoint/resume protocol.
export const blockSize = 256 * 1024
export const eligibleSize = (n: number) => Number.isSafeInteger(n) && n >= blockSize && n <= 16 * blockSize
export type AssistOffer = { group: string; other: string; seed: boolean }

export interface FileTransfer {
  id: string
  peer: string
  // Local display data captured from the admitted roster, never from an offer.
  participant?: { accountId: string; name: string; playerId?: string }
  direction: Direction
  name: string
  size: number
  bytes: number
  status: TransferStatus
  pausedHere?: boolean
  rate?: number
  error?: string
  blob?: Blob
  finishedAt?: number
  downloadRequestedAt?: number
  assist?: AssistOffer
  assisting?: boolean
  assistedBytes?: number
  budgetPaused?: boolean
}

// Operations available to a call participant. Transport binding, recovery
// and disk lifetime stay inside the engine.
export interface FileActions {
  canAssist(peer: string): boolean
  send(peer: string, file: File): void
  sendMany(peer: string, files: File[]): void
  sendGroup(recipients: string[], file: File): void
  accept(id: string, assist?: boolean): Promise<void>
  reject(id: string): void
  cancel(id: string): void
  pause(id: string): void
  resume(id: string): void
  revoke(id: string): void
  downloadRequested(id: string): void
  dismiss(id: string): void
}
