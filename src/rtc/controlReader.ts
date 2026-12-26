const reserved = new Set<unknown>([
  'welcome',
  'roster',
  'refresh',
  'denied',
  'handoff',
  'survey',
  'hostBans',
  'byeAck',
])

// One budget per Link. Parsing and dispatch errors share the caller's
// role-specific failure path. Only an exhausted budget silently drops a frame.
export class ControlReader {
  private budget = 60
  private last: number

  constructor(private readonly now = () => Date.now()) {
    this.last = now()
  }

  read(data: unknown, host: boolean) {
    if (typeof data !== 'string' || data.length > 64000) throw Error()
    const packet: Record<string, unknown> = JSON.parse(data)
    // Chat floods must never consume capacity reserved for revocations.
    if (packet.type === 'bye' || (host && reserved.has(packet.type))) return packet
    const now = this.now()
    // A discarded packet still counts against future capacity.
    this.budget = Math.min(60, this.budget + (now - this.last) / 50) - 1
    this.last = now
    if (this.budget >= 0) return packet
  }
}
