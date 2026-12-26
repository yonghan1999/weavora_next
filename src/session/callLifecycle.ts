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

  get current() {
    return this.active
  }
  get leaving() {
    return this.departure
  }

  attach(call: Call) {
    this.active = call
  }

  abortStart(voice: Call['voice'] | undefined) {
    if (this.active?.voice === voice) this.active = null
  }

  leave(immediate: boolean, exit: Exit) {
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
