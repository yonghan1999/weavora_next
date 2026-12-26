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

export function activeStatus(status: TransferStatus) {
  return ['queued', 'pending', 'choosing', 'transferring', 'paused', 'reconnecting'].includes(status)
}

// An authenticated resync may need a terminal reply if the last ack was lost.
// The channel checks its device and charges the request before this decision.
export function recoveryReply(direction: Direction, status: TransferStatus, type: 'ready' | 'resync') {
  if ((type === 'ready') !== (direction === 'send')) return
  if (status === 'complete' && direction === 'receive') return 'ack'
  if (status === 'cancelled' || status === 'failed') return 'cancel'
  if (status === 'transferring' || status === 'paused' || status === 'reconnecting')
    return direction === 'send' ? 'resync' : 'checkpoint'
}

// The direction is local. The owner still checks offsets, digests, pending
// writes and consent before a permitted command can change any resource.
export function transferAction(direction: Direction, status: TransferStatus, type: unknown) {
  if (!activeStatus(status)) return
  if (type === 'cancel' || type === 'fail') return type
  if (type === 'checkpoint' || type === 'resume') {
    // Recovery validates direction and fails explicitly on a mismatch.
    if (status === 'reconnecting') return type
    return
  }
  const moving = status === 'transferring' || status === 'paused'
  if (moving && (type === 'pause' || type === 'continue')) return type
  if (direction === 'receive') {
    if (type === 'end' && status !== 'reconnecting') return moving ? 'end' : 'invalid'
    return
  }
  if (type === 'ack') return type
  if (moving && type === 'progress') return type
  if (status === 'pending' && (type === 'accept' || type === 'reject' || type === 'busy')) return type
}

// Only the envelope is trusted here. A grant can carry a signed manifest.
// All payload fields remain unknown until the command's own checks run.
export type FileCommand = Readonly<{ id: string } & Record<string, unknown>>

export function readFileCommand(data: unknown): FileCommand | undefined {
  if (typeof data !== 'string' || data.length > 4096) return
  let packet
  try {
    packet = JSON.parse(data)
  } catch {
    return
  }
  if (typeof packet?.id !== 'string' || !/^[\w-]{22}$/.test(packet.id)) return
  if (data.length > 1024 && packet.type !== 'assistGrant') return
  return packet
}
