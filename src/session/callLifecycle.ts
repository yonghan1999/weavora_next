import { t } from '../i18n'

type Admission = {
  details: { room: { kind?: string; parentId?: string } }
  close(): Promise<void>
}
type Entry<Lease extends Admission> = {
  parentId: string
  prepared?: Lease
  allowed(): boolean
  opening(): void
  acquire(signal: AbortSignal): Promise<Lease>
  admitted(lease: Lease): void
  failed(error: unknown): void
}
type Resources = {
  room: { leave(immediate?: boolean): Promise<void> }
  voice: { close(): void }
  lease?: { close(graceful?: boolean): Promise<void> }
}
type Exit = {
  detached(): void
  released(): void
  failed(error: unknown): void
}

// The departing host still needs its authenticated control channel while
// the center reserves a successor. Media must not wait for that reservation.
async function release(call: Resources, immediate: boolean, released: () => void) {
  try {
    if (call.lease) {
      if (immediate) void call.lease.close()
      else await call.lease.close(true)
    }
  } finally {
    await call.room.leave(immediate)
    if (!immediate && call.lease) released()
  }
}

export class CallLifecycle<Call extends Resources> {
  private active: Call | null = null
  private departure?: Promise<void>
  private pending?: AbortController

  get current() {
    return this.active
  }
  get leaving() {
    return this.departure
  }

  get opening() {
    return !!this.pending
  }

  async enter<Lease extends Admission>(entry: Entry<Lease>) {
    if (!entry.allowed() || this.active || this.pending) return entry.prepared?.close()
    const attempt = new AbortController()
    this.pending = attempt
    entry.opening()
    try {
      await this.departure
      if (attempt.signal.aborted) return entry.prepared?.close()
      const lease = entry.prepared ?? (await entry.acquire(attempt.signal))
      const room = lease.details.room
      if (room.kind !== 'voice' || room.parentId !== entry.parentId) {
        await lease.close()
        throw Error(t('邀请链接无效，请让房主重新发送'))
      }
      if (attempt.signal.aborted || !entry.allowed() || this.active) {
        await lease.close()
        return
      }
      entry.admitted(lease)
    } catch (error) {
      if (!attempt.signal.aborted) entry.failed(error)
    } finally {
      // A cancelled request can settle after its replacement has begun.
      if (this.pending === attempt) this.pending = undefined
    }
  }

  attach(call: Call) {
    this.active = call
  }

  abortStart(voice: Call['voice'] | undefined) {
    if (this.active?.voice === voice) this.active = null
  }

  leave(immediate: boolean, exit: Exit) {
    this.pending?.abort()
    this.pending = undefined
    const old = this.active
    this.active = null
    exit.detached()
    if (old) {
      this.departure = release(old, immediate, exit.released).catch(exit.failed)
      old.voice.close()
    }
    return this.departure
  }
}
