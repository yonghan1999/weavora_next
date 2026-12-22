// One authenticated DTLS pair, one transaction. Each signed call names a
// fresh transport; the old call is the generation fence on both endpoints.
export type SwitchAction =
  'challenge' | 'echo' | 'ready' | 'commit' | 'ack' | 'confirm' | 'confirmed' | 'drain' | 'abort' | 'rollback'
export interface SwitchFrame {
  type: 'switch'
  call: string
  prior: string
  action: SwitchAction
  challenge?: string
  game?: boolean
}
interface Options {
  call: string
  prior: string
  coordinator: boolean
  nonce: () => string
  send: (frame: SwitchFrame, both: boolean) => void
  activate: (rtt: number) => void
  stop: (reason: 'abort' | 'rollback' | 'drain') => void
  now?: () => number
}
const validToken = (token: unknown): token is string => typeof token === 'string' && /^[\w-]{22}$/.test(token)

export class PathSwitch {
  private readonly now: () => number
  private until: number
  private challenge?: { token: string; at: number }
  private next = 0
  private nextSend = 0
  private samples: number[] = []
  private remoteReady = false
  private remoteAt = -Infinity
  private localReady = false
  private game = false
  private committing = false
  private activated = false
  private ended = false
  private confirmed = false
  private readyAt = 0
  private drainAt = 0
  constructor(private o: Options) {
    this.now = o.now ?? (() => performance.now())
    this.until = this.now() + 10_000
  }
  get receiving() {
    return !this.ended && ((this.localReady && this.remoteReady) || this.activated)
  }
  get committed() {
    return this.activated && !this.ended
  }
  private send(action: SwitchAction, challenge?: string) {
    const { call, prior, send } = this.o
    send(
      { type: 'switch', call, prior, action, challenge, game: this.game },
      action !== 'challenge' && action !== 'echo' && action !== 'ready',
    )
  }
  private activate() {
    if (this.activated) return
    this.activated = true
    this.until = this.now() + 4500
    // Readiness requires three authenticated echoes over the new route.
    // Pass its own most recent RTT across the handover, never the prior link's.
    this.o.activate(Math.round(this.samples[this.samples.length - 1]))
  }
  private finish(reason: 'abort' | 'rollback' | 'drain') {
    if (this.ended) return
    this.ended = true
    this.o.stop(reason)
  }
  cancel() {
    if (this.ended) return
    const reason = this.activated || this.committing ? 'rollback' : 'abort'
    this.send(reason)
    this.finish(reason)
  }
  // Retry the same commit, never advance a generation on a missing ACK.
  tick(game: boolean, gameReady: boolean, priorRtt?: number) {
    if (this.ended) return
    const now = this.now()
    if (this.confirmed && now >= this.drainAt) return this.finish('drain')
    if (now >= this.until) return this.cancel()
    if (this.activated || this.committing) {
      if (game !== this.game) return this.cancel()
      if (now >= this.nextSend) {
        this.nextSend = now + 300
        this.send(
          this.o.coordinator
            ? this.confirmed
              ? 'drain'
              : this.activated
                ? 'confirm'
                : 'commit'
            : this.confirmed
              ? 'confirmed'
              : 'ack',
        )
      }
      return
    }
    if (game !== this.game) {
      this.game = game
      this.localReady = this.remoteReady = false
    }
    if (now >= this.next) {
      this.next = now + 1000
      this.challenge = { at: now, token: this.o.nonce() }
      this.send('challenge', this.challenge.token)
    }
    const limit = priorRtt === undefined ? 300 : Math.min(300, Math.max(12, priorRtt + 5))
    this.localReady =
      this.samples.length === 3 &&
      this.samples.every((rtt) => rtt <= limit) &&
      now - this.readyAt <= 1600 &&
      (!game || gameReady)
    if (!this.localReady) return
    if (now >= this.nextSend) {
      this.nextSend = now + 400
      this.send('ready')
    }
    if (this.o.coordinator && this.remoteReady && now - this.remoteAt <= 1600) {
      this.committing = true
      this.until = now + 3000
      this.send('commit')
    }
  }
  receive(packet: Record<string, unknown>, viaNew: boolean) {
    if (
      this.ended ||
      packet.type !== 'switch' ||
      packet.prior !== this.o.prior ||
      packet.call !== this.o.call
    )
      return
    const now = this.now()
    if (now >= this.until) return this.cancel()
    switch (packet.action) {
      case 'challenge':
        if (viaNew && validToken(packet.challenge)) this.send('echo', packet.challenge)
        break
      case 'echo': {
        if (!viaNew || !this.challenge || packet.challenge !== this.challenge.token) return
        const rtt = now - this.challenge.at
        this.challenge = undefined
        if (now - this.readyAt > 1600) this.samples = []
        this.samples.push(rtt)
        if (this.samples.length > 3) this.samples.shift()
        this.readyAt = now
        break
      }
      case 'ready':
        if (viaNew && packet.game === this.game) {
          this.remoteReady = true
          this.remoteAt = now
        }
        break
      case 'commit':
        if (
          this.o.coordinator ||
          !this.localReady ||
          (!this.activated && now - this.readyAt > 1600) ||
          packet.game !== this.game
        )
          return
        this.remoteReady = true
        this.send('ack')
        this.activate()
        break
      case 'ack':
        if (!this.o.coordinator || !this.committing) return
        this.send(this.confirmed ? 'drain' : 'confirm')
        this.activate()
        break
      case 'confirm':
        if (!this.o.coordinator && this.activated) {
          if (!this.confirmed) {
            this.confirmed = true
            this.drainAt = Infinity
          }
          this.send('confirmed')
        }
        break
      case 'confirmed':
        if (this.o.coordinator && this.activated && !this.confirmed) {
          this.confirmed = true
          this.drainAt = now + 1500
          this.send('drain')
        }
        break
      case 'drain':
        if (!this.o.coordinator && this.confirmed && this.drainAt === Infinity) this.drainAt = now + 1600
        break
      case 'abort':
        if (!this.activated) this.finish('abort')
        break
      case 'rollback':
        this.finish(this.activated ? 'rollback' : 'abort')
        break
    }
  }
}
